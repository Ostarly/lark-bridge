import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AccessStore } from '../src/access.js';
import { ApprovalManager } from '../src/approvals.js';
import { createBridge } from '../src/bridge.js';
import { openDatabase } from '../src/db/client.js';
import { DEFAULT_LIMITS, cardFits, inspectCard } from '../src/delivery/limits.js';
import { SessionStore } from '../src/sessions.js';

const SILENT_LOG = { info() {}, warn() {}, error() {}, debug() {} };

class RecordingChannel {
  constructor() {
    this.sent = [];
    this.attempts = [];
    this.cards = [];
    this.streams = [];
    this.handlers = {};
    this.cardSeq = 0;
    this.onSend = null;
    this.afterProducerError = null;
  }
  on(handlers) {
    Object.assign(this.handlers, handlers);
    return () => {};
  }
  async send(to, input, opts = {}) {
    const entry = { to, input, opts, messageId: `msg-${this.attempts.length + 1}` };
    this.attempts.push(entry);
    const error = this.onSend?.(entry, this.attempts.length);
    if (error) throw error;
    this.sent.push(entry);
    return { messageId: entry.messageId };
  }
  async stream(chatId, input, opts = {}) {
    const ctrl = {
      messageId: `card-${++this.cardSeq}`,
      update: async (card) => {
        if (this.updateError && !card.config?.streaming_mode) throw this.updateError;
        this.cards.push({ chatId, opts, id: ctrl.messageId, card });
      },
    };
    const promise = (async () => {
      await input.card.producer(ctrl);
      if (this.afterProducerError) throw this.afterProducerError;
      return { messageId: ctrl.messageId };
    })();
    this.streams.push(promise);
    return promise;
  }
  async updateCard() {}
  async getChatInfo(chatId) {
    return { name: `群-${chatId}` };
  }
  async getAppInfo() {
    return { ownerId: 'ou_owner' };
  }
  async waitForStreams(count = 1, timeoutMs = 3000) {
    const start = Date.now();
    while (this.streams.length < count) {
      if (Date.now() - start > timeoutMs) throw new Error('等待 stream 超时');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await Promise.all(this.streams.slice(0, count));
  }
}

function longReport() {
  const parts = ['# 完整技术方案'];
  for (let i = 1; i <= 9; i += 1) {
    parts.push([
      `## 第 ${i} 章 阶段-${i}`,
      '',
      '说明段落：' + '这是完整需求内容，不能丢失。'.repeat(14),
      '',
      '| 项目 | 规则 | 证据 |',
      '| --- | --- | --- |',
      `| 项-${i} | 值-${i} | [Ref-${i}](https://example.com/doc?item=${i}&x=1) |`,
      '',
      '```json',
      `{"chapter": ${i}, "items": "${'x'.repeat(60)}"}`,
      '```',
    ].join('\n'));
  }
  return parts.join('\n\n');
}

async function setup({ finalText = longReport(), onSend = null, pricing = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'lb-delivery-'));
  const channel = new RecordingChannel();
  channel.onSend = onSend;
  const store = new SessionStore(join(dir, 'sessions.json'));
  const access = new AccessStore(join(dir, 'access.json'), { defaultEnabled: true });
  const approvals = new ApprovalManager({ channel, getOwnerId: () => 'ou_owner', timeoutMs: 500 });
  const runTask = ({ onEvent }) => {
    const sid = 'sid-delivery';
    onEvent({ type: 'session', sessionId: sid });
    return {
      pid: null,
      cmdHint: 'fake',
      stop() {},
      done: Promise.resolve().then(() => {
        onEvent({ type: 'final', sessionId: sid, reason: { kind: 'completed' }, text: finalText });
        return { code: 0, signal: null, stderrTail: '' };
      }),
    };
  };
  const bridge = createBridge({
    config: {
      appId: 'cli_test',
      ownerOpenId: 'ou_owner',
      workspace: dir,
      permissionMode: 'workspace-write',
      guest: { approvalTimeoutMs: 500 },
      attachments: { maxInboundMb: 50, maxOutboundMb: 50, maxTotalMb: 100, maxPerMessage: 10, ttlDays: 7 },
      notify: { groupOnFinish: 'off' },
      relay: { enabled: false },
      timeouts: { idleMinutes: 0, maxTurnMinutes: 0 },
    },
    channel,
    agent: {
      type: 'fake', label: 'Fake', modelLabel: 'fake-model',
      ownerPermissionLabel: 'workspace-write', supportsModelSwitch: true,
      listModels: () => [{ model: 'fake-model', label: 'Fake' }],
      runTask,
    },
    store,
    access,
    approvals,
    guardUrl: 'http://127.0.0.1:1',
    pricing,
    timeouts: { idleMinutes: 0, maxTurnMinutes: 0 },
    profile: 'test',
    stateDir: dir,
    rootDir: dir,
    linear: null,
    log: SILENT_LOG,
  });
  await bridge.init();
  return {
    dir, channel, bridge,
    cleanup() {
      bridge.shutdown();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function pageTag(card) {
  return card.header?.text_tag_list?.map((tag) => tag.text.content).find((text) => /\d+ \/ \d+/.test(text));
}

test('Bridge 长回复：原主卡成为第 1 张，后续完整卡片按序发到原会话', async (t) => {
  const env = await setup();
  t.after(env.cleanup);
  const result = await env.bridge.runCronPrompt({
    chatId: 'oc_dm', chatType: 'p2p', prompt: '输出完整方案', jobId: 'long-1',
  });
  assert.equal(result.status, 'succeeded');
  assert.deepEqual(result.notificationErrors, []);
  const terminalCards = env.channel.cards.filter(({ card }) => !card.config.streaming_mode);
  assert.equal(terminalCards.length, 1);
  const first = terminalCards[0].card;
  const sentCards = env.channel.sent.filter((entry) => entry.input.card).map((entry) => entry.input.card);
  assert.ok(sentCards.length >= 2);
  const allCards = [first, ...sentCards];
  const total = allCards.length;
  assert.deepEqual(allCards.map(pageTag), allCards.map((_, i) => `${i + 1} / ${total}`));
  for (const card of allCards) {
    assert.ok(cardFits(card, DEFAULT_LIMITS));
    assert.equal(inspectCard(card).markdownTables <= DEFAULT_LIMITS.maxTablesPerCard, true);
  }
  assert.ok(env.channel.sent.every((entry) => entry.to === 'oc_dm'));
  const serialized = allCards.map((card) => JSON.stringify(card)).join('\n');
  for (let i = 1; i <= 9; i += 1) {
    assert.match(serialized, new RegExp(`阶段-${i}`));
    assert.match(serialized, new RegExp(`项-${i}`));
    assert.match(serialized, new RegExp(`Ref-${i}`));
  }
  assert.equal(serialized.includes('undefined'), false);
  const firstPageIndex = env.channel.sent.findIndex((entry) => entry.input.card && pageTag(entry.input.card) === '1 / ' + total);
  assert.equal(firstPageIndex, -1, '第 1 页不能重复发送');
  assert.ok(JSON.stringify(first).includes('下接第 2 部分'));
  assert.match(JSON.stringify(allCards.at(-1)), /本次.*费用/);
  assert.equal(JSON.stringify(allCards.at(-1)).includes('下接第'), false);
});

test('Bridge 短文多表格：未超过旧字符阈值仍触发自动分卡', async (t) => {
  const tableParts = ['# 规则'];
  for (let i = 1; i <= 8; i += 1) {
    tableParts.push(`## 第${i}节\n\n| 名称 | 内容 |\n| --- | --- |\n| 项-${i} | 值-${i} |`);
  }
  const text = tableParts.join('\n\n');
  assert.ok(text.length < 12000);
  const env = await setup({ finalText: text });
  t.after(env.cleanup);
  const result = await env.bridge.runCronPrompt({
    chatId: 'oc_dm', chatType: 'p2p', prompt: '规则', jobId: 'tables-1',
  });
  assert.equal(result.status, 'succeeded');
  const sentCards = env.channel.sent.filter((entry) => entry.input.card).map((entry) => entry.input.card);
  assert.ok(sentCards.length >= 1);
  const first = env.channel.cards.filter(({ card }) => !card.config.streaming_mode)[0].card;
  const all = [first, ...sentCards];
  assert.ok(all.length >= 2);
  for (const card of all) {
    assert.ok(cardFits(card, DEFAULT_LIMITS));
    assert.ok(inspectCard(card).markdownTables <= 4);
  }
  assert.match(JSON.stringify(all), /项-8/);
});

test('Bridge 后续卡片遇到 11310：前页不重发，只把当前及后续内容降级为纯文本', async (t) => {
  let failedCardPage = null;
  const env = await setup({
    onSend: (entry) => {
      const card = entry.input.card;
      if (card && pageTag(card)?.startsWith('3 / ')) {
        failedCardPage = pageTag(card);
        return { code: 230099, message: 'ErrCode: 11310; card table number over limit' };
      }
      return null;
    },
  });
  t.after(env.cleanup);
  const result = await env.bridge.runCronPrompt({
    chatId: 'oc_dm', chatType: 'p2p', prompt: '方案', jobId: 'fallback-1',
  });
  assert.equal(result.status, 'succeeded');
  assert.ok(failedCardPage, '应实际尝试发送第 3 页');
  assert.ok(result.notificationErrors.some((error) => error.includes('第 3 部分发送失败')));
  const successfulCards = env.channel.sent
    .filter((entry) => entry.input.card)
    .map((entry) => pageTag(entry.input.card));
  assert.equal(successfulCards.some((tag) => tag?.startsWith('3 / ')), false, '第 3 页卡片不能被确认成功');
  assert.equal(successfulCards.includes(successfulCards[0]), true);
  const attemptsCards = env.channel.attempts
    .filter((entry) => entry.input.card)
    .map((entry) => pageTag(entry.input.card));
  assert.ok(attemptsCards.some((tag) => tag?.startsWith('2 / ')), '第 2 页应已成功');
  const fallbackEntries = env.channel.sent.filter((entry) => typeof entry.input.text === 'string');
  assert.ok(fallbackEntries.length >= 1);
  const fallbackText = fallbackEntries.map((entry) => entry.input.text).join('\n');
  assert.match(fallbackText, /第 3 部分起为纯文本续接/);
  assert.match(fallbackText, /项-9/);
  assert.match(fallbackText, /Ref-9/);
  assert.doesNotMatch(fallbackText, /阶段-1/);
  assert.equal(fallbackText.includes('undefined'), false);
});

test('Bridge 主卡终态 flush 失败：完整内容在原话题以纯文本补发，不重复跑模型', async (t) => {
  let runs = 0;
  const env = await setup({ finalText: '最终完整结论' });
  env.channel.afterProducerError = new Error('flush down');
  t.after(env.cleanup);
  const result = await env.bridge.runCronPrompt({
    chatId: 'oc_dm', chatType: 'p2p', prompt: '结论', jobId: 'flush-fail-1',
  });
  runs += 1;
  assert.equal(result.status, 'succeeded');
  assert.equal(result.error, null);
  assert.equal(runs, 1);
  assert.ok(result.notificationErrors.some((e) => e.includes('flush down')));
  assert.equal(env.channel.sent.length, 1);
  assert.equal(env.channel.sent[0].input.text, '最终完整结论');
  assert.ok(env.channel.sent[0].opts);
});

test('数据库不可用不影响普通对话分卡与降级投递', async (t) => {
  const dbDir = mkdtempSync(join(tmpdir(), 'lb-db-down-'));
  t.after(() => rmSync(dbDir, { recursive: true, force: true }));
  const blocker = join(dbDir, 'blocker');
  writeFileSync(blocker, 'x');
  await assert.rejects(openDatabase({ dbPath: join(blocker, 'collab.db') }));

  const env = await setup();
  t.after(env.cleanup);
  const result = await env.bridge.runCronPrompt({
    chatId: 'oc_dm', chatType: 'p2p', prompt: '方案', jobId: 'no-db-1',
  });
  assert.equal(result.status, 'succeeded');
  assert.ok(env.channel.sent.filter((entry) => entry.input.card).length >= 1);
});

test('群聊话题：后续卡片沿用 replyTo 与 replyInThread，不另开公屏消息', async (t) => {
  const text = '# 群内长报告\n\n' + Array.from({ length: 12 }, (_, i) =>
    `## 第${i + 1}段\n\n${'群聊内容。'.repeat(70)}\n\n| A | B |\n| --- | --- |\n| x-${i} | y-${i} |`).join('\n\n');
  const env = await setup({ finalText: text });
  t.after(env.cleanup);
  const handlers = env.channel.handlers;
  handlers.message({
    messageId: 'om_root',
    chatId: 'oc_group',
    chatType: 'group',
    senderId: 'ou_owner',
    senderName: '本人',
    senderType: 'user',
    senderIsBot: false,
    content: '输出完整报告',
    resources: [],
    mentions: [],
    mentionedBot: true,
    threadId: 'omt_1',
    rootId: 'om_root',
  });
  await env.channel.waitForStreams(1);
  const deadline = Date.now() + 3000;
  while (env.channel.sent.filter((entry) => entry.input.card).length < 1) {
    if (Date.now() > deadline) throw new Error('等待后续卡片超时');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const cards = env.channel.sent.filter((entry) => entry.input.card);
  assert.ok(cards.length >= 1);
  for (const entry of cards) {
    assert.equal(entry.to, 'oc_group');
    assert.ok(entry.opts.replyTo === 'om_root' || entry.opts.replyTo?.startsWith('card-'));
    assert.equal(entry.opts.replyInThread, true);
  }
  const firstStage = env.channel.cards.filter(({ card }) => !card.config.streaming_mode);
  assert.ok(firstStage.length >= 1);
  assert.equal(firstStage.at(-1).opts.replyInThread, true);
});
