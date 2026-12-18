import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AccessStore } from '../src/access.js';
import { ApprovalManager } from '../src/approvals.js';
import { createBridge } from '../src/bridge.js';
import { startGuardServer } from '../src/guard-server.js';
import { makeRelayMessage, parseRelayMessage } from '../src/relay.js';
import { SessionStore } from '../src/sessions.js';

const SECRET = 'cd'.repeat(32);
const SILENT_LOG = { info() {}, warn() {}, error() {}, debug() {} };

const FAKE_DSH = `const fs = require('node:fs');
const task = fs.readFileSync(0, 'utf8');
const send = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
const sid = 'session-' + process.pid;
send({ type: 'session', sessionId: sid });
(async () => {
  let text;
  if (task.includes('COLLAB_REQUEST')) {
    const res = await fetch(process.env.LARK_BRIDGE_RUN_URL + '/relay/ask', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        token: process.env.LARK_BRIDGE_RUN_TOKEN,
        asks: [{ peer: 'bot2', message: '验证 X' }],
      }),
    });
    const data = await res.json();
    const result = Array.isArray(data.results) ? data.results[0] : null;
    text = result && result.ok ? '收到：' + result.answer : '失败：' + (data.error || (result && result.error) || '未知');
  } else {
    text = '答案：OK';
  }
  send({ type: 'text', text });
  send({ type: 'final', sessionId: sid, reason: { kind: 'completed' }, text });
})().catch((err) => {
  send({ type: 'error', message: String(err) });
  process.exitCode = 1;
});
`;

class FakeChannel {
  constructor({ openId, name, bots }) {
    this.botIdentity = { openId, name };
    this.bots = bots;
    this.sent = [];
    this.cards = [];
    this.streams = [];
    this.handlers = {};
    this.cardSeq = 0;
    this.onOutbound = null;
  }
  on(handlers) {
    Object.assign(this.handlers, handlers);
    return () => {};
  }
  get rawClient() {
    return {
      request: async () => ({ data: { items: this.bots } }),
    };
  }
  async send(to, input, opts = {}) {
    const entry = { to, input, opts, messageId: `msg-${this.sent.length + 1}` };
    this.sent.push(entry);
    if (this.onOutbound) await this.onOutbound(entry);
    return { messageId: entry.messageId };
  }
  async stream(chatId, input, opts = {}) {
    const ctrl = {
      messageId: `card-${++this.cardSeq}`,
      current: {},
      update: async (card) => {
        this.cards.push({ id: ctrl.messageId, card });
      },
    };
    const promise = (async () => {
      await input.card.producer(ctrl);
      return { messageId: ctrl.messageId };
    })();
    this.streams.push(promise);
    return promise;
  }
  async updateCard() {}
  async getChatInfo() {
    return { name: '测试群' };
  }
  async getAppInfo() {
    return { ownerId: 'ou_owner' };
  }
  async waitForStreams(count = 1, timeoutMs = 10_000) {
    const start = Date.now();
    while (this.streams.length < count) {
      if (Date.now() - start > timeoutMs) throw new Error('等待 stream 超时');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await Promise.all(this.streams.slice(0, count));
  }
  async waitForSends(count, timeoutMs = 5_000) {
    const start = Date.now();
    while (this.sent.length < count) {
      if (Date.now() - start > timeoutMs) throw new Error('等待 send 超时');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
}

function makeFakeDsh(dir) {
  const installDir = join(dir, 'fake-dsh');
  mkdirSync(join(installDir, 'lib'), { recursive: true });
  writeFileSync(join(installDir, 'lib', 'bin.js'), FAKE_DSH);
  return {
    executable: process.execPath,
    installDir,
    home: join(dir, 'dsh-home'),
    provider: 'test',
    model: 'test',
  };
}

function makeFakeLinear(issueRef) {
  const handles = [];
  const createdIssues = [];
  return {
    handles,
    createdIssues,
    service: {
      enabled: true,
      project: { name: '测试项目' },
      async createIssue(details) {
        createdIssues.push(details);
        const n = createdIssues.length;
        return { id: `issue_manual_${n}`, identifier: `AI-M${n}`, url: `https://linear.app/issue/issue_manual_${n}` };
      },
      createRunHandle(details) {
        const handle = {
          details,
          startedCount: 0,
          finishedState: null,
          cancelReason: null,
          children: [],
          issueRef: () => issueRef,
          addChildIssue(ref) {
            this.children.push(ref);
          },
          started() {
            this.startedCount += 1;
          },
          finished(state) {
            this.finishedState = state;
          },
          cancel(reason) {
            this.cancelReason = reason;
          },
        };
        handles.push(handle);
        return handle;
      },
    },
  };
}

function baseConfig(appId, peers) {
  return {
    appId,
    ownerOpenId: 'ou_owner',
    workspace: '/tmp',
    permissionMode: 'workspace-write',
    guest: { approvalTimeoutMs: 500 },
    attachments: { maxInboundMb: 50, maxOutboundMb: 50, maxTotalMb: 100, maxPerMessage: 10, ttlDays: 7 },
    notify: { groupOnFinish: 'all' },
    relay: { enabled: true, peers, timeoutMs: 5000, maxDepth: 2, maxResponseChars: 12000, maxTaskChars: 1500 },
    timeouts: { idleMinutes: 0, maxTurnMinutes: 0 },
    larkCli: '/bin/true',
  };
}

test('bot1 发起协作：真实 Guard API → 请求消息 → 收到 bot2 回复 → 卡片继续完成', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-relay-int-'));
  const channel = new FakeChannel({
    openId: 'ou_b1',
    name: 'bot1',
    bots: [
      { bot_id: 'ou_b1', bot_name: 'bot1' },
      { bot_id: 'ou_b2', bot_name: 'bot2' },
      { bot_id: 'ou_other', bot_name: '小多助手' },
    ],
  });
  const config = baseConfig('cli_bot1', ['bot2']);
  const approvals = new ApprovalManager({ channel, getOwnerId: () => 'ou_owner', timeoutMs: 500 });
  const guard = await startGuardServer({ approvals, config, channel, log: SILENT_LOG });
  const store = new SessionStore(join(dir, 'sessions.json'));
  const access = new AccessStore(join(dir, 'access.json'));
  const fakeLinear = makeFakeLinear({ id: 'issue_parent', identifier: 'AI-1', url: 'https://linear.app/issue/issue_parent' });
  const bridge = createBridge({
    config,
    channel,
    dsh: makeFakeDsh(dir),
    store,
    access,
    approvals,
    guardUrl: guard.url,
    relaySecret: SECRET,
    rootDir: dir,
    stateDir: dir,
    timeouts: config.timeouts,
    profile: 'bot1',
    linear: fakeLinear.service,
  });
  try {
    channel.onOutbound = async ({ input, opts }) => {
      const text = input?.text;
      if (typeof text !== 'string') return;
      if (!opts?.mentions?.some((item) => item.openId === 'ou_b2')) return;
      const parsed = parseRelayMessage(SECRET, text);
      if (!parsed || parsed.meta.type !== 'request') return;
      const reply = makeRelayMessage(
        SECRET,
        {
          v: 1,
          type: 'reply',
          token: parsed.meta.token,
          fromAppId: 'cli_bot2',
          fromBotName: 'bot2',
          seq: 1,
          total: 1,
          end: true,
          status: 'done',
          childIssue: { id: 'issue_child', identifier: 'AI-2', url: 'https://linear.app/issue/issue_child' },
        },
        '验证通过',
      );
      queueMicrotask(() => {
        channel.handlers.message?.({
          messageId: 'om_reply',
          chatId: 'oc_group',
          chatType: 'group',
          senderId: 'ou_b2',
          senderName: 'bot2',
          senderType: 'bot',
          senderIsBot: true,
          content: reply.text,
          resources: [],
          mentions: [{ openId: 'ou_b1', name: 'bot1' }],
          mentionedBot: true,
          threadId: 'omt_1',
          rootId: 'om_user',
        });
      });
    };
    await bridge.init();
    channel.handlers.message({
      messageId: 'om_user',
      chatId: 'oc_group',
      chatType: 'group',
      senderId: 'ou_owner',
      senderName: '本人',
      senderType: 'user',
      senderIsBot: false,
      content: 'COLLAB_REQUEST：让 bot2 验证 X',
      resources: [],
      mentions: [],
      mentionedBot: true,
      threadId: 'omt_1',
      rootId: 'om_user',
    });
    await channel.waitForStreams(1);
    await channel.waitForSends(2);

    const requestSend = channel.sent.find(
      (item) => parseRelayMessage(SECRET, item.input?.text ?? '')?.meta.type === 'request',
    );
    assert.ok(requestSend);
    assert.deepEqual(requestSend.opts.mentions, [{ openId: 'ou_b2', name: 'bot2' }]);
    const parsed = parseRelayMessage(SECRET, requestSend.input.text);
    assert.equal(parsed.meta.type, 'request');
    assert.equal(parsed.meta.fromAppId, 'cli_bot1');
    assert.deepEqual(parsed.meta.chain, ['cli_bot1']);
    assert.equal(parsed.meta.requester.openId, 'ou_owner');
    assert.equal(parsed.meta.parentIssue.identifier, 'AI-1');
    assert.ok(parsed.body.includes('验证 X'));
    assert.equal(fakeLinear.handles.length, 1);
    assert.ok(fakeLinear.handles[0].details.title.includes('COLLAB_REQUEST'));
    assert.equal(fakeLinear.handles[0].startedCount, 1);
    assert.equal(fakeLinear.handles[0].finishedState.terminal, 'done');
    assert.equal(fakeLinear.handles[0].children[0].identifier, 'AI-2');
    assert.ok(
      channel.sent.some(
        (item) =>
          item.input?.text === '✅ 这轮跑完了' &&
          item.opts.mentions?.some((m) => m.openId === 'ou_owner'),
      ),
    );
    assert.ok(channel.cards.some((item) => JSON.stringify(item.card).includes('收到：验证通过')));
  } finally {
    bridge.shutdown();
    await guard.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('/linear：本人命令在当前 Project 创建 Todo 任务，不启动 agent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-linear-command-'));
  const channel = new FakeChannel({
    openId: 'ou_b1',
    name: 'bot1',
    bots: [{ bot_id: 'ou_b1', bot_name: 'bot1' }],
  });
  const config = baseConfig('cli_bot1', []);
  const approvals = new ApprovalManager({ channel, getOwnerId: () => 'ou_owner', timeoutMs: 500 });
  const guard = await startGuardServer({ approvals, config, channel, log: SILENT_LOG });
  const store = new SessionStore(join(dir, 'sessions.json'));
  const access = new AccessStore(join(dir, 'access.json'));
  const fakeLinear = makeFakeLinear(null);
  const bridge = createBridge({
    config,
    channel,
    dsh: makeFakeDsh(dir),
    store,
    access,
    approvals,
    guardUrl: guard.url,
    rootDir: dir,
    stateDir: dir,
    timeouts: config.timeouts,
    profile: 'bot1',
    linear: fakeLinear.service,
  });
  try {
    await bridge.init();
    channel.handlers.message({
      messageId: 'om_linear_1',
      chatId: 'oc_dm',
      chatType: 'p2p',
      senderId: 'ou_owner',
      senderName: '本人',
      senderType: 'user',
      senderIsBot: false,
      content: '/linear "验证发布计划" owner/访客/授权/会话/费用',
      resources: [],
      mentions: [],
      mentionedBot: false,
    });
    await channel.waitForSends(1);
    assert.equal(fakeLinear.createdIssues.length, 1);
    assert.equal(fakeLinear.createdIssues[0].title, '验证发布计划');
    assert.match(fakeLinear.createdIssues[0].description, /owner\/访客\/授权\/会话\/费用/);
    assert.match(fakeLinear.createdIssues[0].description, /\/linear 手动添加/);
    assert.match(channel.sent[0].input.markdown, /已创建 Linear 任务/);
    assert.equal(channel.cards.length, 0);

    channel.handlers.message({
      messageId: 'om_linear_2',
      chatId: 'oc_dm',
      chatType: 'p2p',
      senderId: 'ou_owner',
      senderName: '本人',
      senderType: 'user',
      senderIsBot: false,
      content: '/linear 标题 | 内容',
      resources: [],
      mentions: [],
      mentionedBot: false,
    });
    await channel.waitForSends(2);
    assert.equal(fakeLinear.createdIssues.length, 2);
    assert.equal(fakeLinear.createdIssues[1].title, '标题');
    assert.match(fakeLinear.createdIssues[1].description, /\*\*任务内容\*\*\n内容/);

    channel.handlers.message({
      messageId: 'om_linear_3',
      chatId: 'oc_dm',
      chatType: 'p2p',
      senderId: 'ou_owner',
      senderName: '本人',
      senderType: 'user',
      senderIsBot: false,
      content: '/linear 验证发布计划 | owner / 访客 / 授权 / 会话 / 费用',
      resources: [],
      mentions: [],
      mentionedBot: false,
    });
    await channel.waitForSends(3);
    assert.equal(fakeLinear.createdIssues.length, 8);
    assert.equal(fakeLinear.createdIssues[2].title, '验证发布计划');
    assert.deepEqual(
      fakeLinear.createdIssues.slice(3).map((item) => item.title),
      ['owner', '访客', '授权', '会话', '费用'],
    );
    assert.ok(fakeLinear.createdIssues.slice(3).every((item) => item.parentIssue?.id === 'issue_manual_3'));
    assert.match(channel.sent[2].input.markdown, /子任务：AI-M4、AI-M5、AI-M6、AI-M7、AI-M8/);
  } finally {
    bridge.shutdown();
    await guard.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bot2 处理协作请求：独立会话、协作卡片、@ 回请求方 bot 且不 @ 人类', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-relay-int-'));
  const channel = new FakeChannel({
    openId: 'ou_b2',
    name: 'bot2',
    bots: [
      { bot_id: 'ou_b2', bot_name: 'bot2' },
      { bot_id: 'ou_b1', bot_name: 'bot1' },
    ],
  });
  const config = baseConfig('cli_bot2', ['bot1']);
  const approvals = new ApprovalManager({ channel, getOwnerId: () => 'ou_owner', timeoutMs: 500 });
  const store = new SessionStore(join(dir, 'sessions.json'));
  const access = new AccessStore(join(dir, 'access.json'));
  access.enableGroup('oc_group', 'ou_owner');
  const fakeLinear = makeFakeLinear({ id: 'issue_child', identifier: 'AI-2', url: 'https://linear.app/issue/issue_child' });
  const bridge = createBridge({
    config,
    channel,
    dsh: makeFakeDsh(dir),
    store,
    access,
    approvals,
    guardUrl: 'http://127.0.0.1:1',
    relaySecret: SECRET,
    rootDir: dir,
    stateDir: dir,
    timeouts: config.timeouts,
    profile: 'bot2',
    linear: fakeLinear.service,
  });
  try {
    await bridge.init();
    const request = makeRelayMessage(
      SECRET,
      {
        v: 1,
        type: 'request',
        token: 't'.repeat(32),
        fromAppId: 'cli_bot1',
        fromBotName: 'bot1',
        requester: { openId: 'ou_owner', name: '本人' },
        chain: ['cli_bot1'],
        exp: Date.now() + 60_000,
        parentIssue: { id: 'issue_parent', identifier: 'AI-1', url: 'https://linear.app/issue/issue_parent' },
      },
      '验证 X',
    );
    channel.handlers.message({
      messageId: 'om_peer',
      chatId: 'oc_group',
      chatType: 'group',
      senderId: 'ou_b1',
      senderName: 'bot1',
      senderType: 'bot',
      senderIsBot: true,
      content: request.text,
      resources: [],
      mentions: [{ openId: 'ou_b2', name: 'bot2' }],
      mentionedBot: true,
      threadId: 'omt_1',
      rootId: 'om_parent',
    });
    await channel.waitForStreams(1);
    await channel.waitForSends(1);
    // 等 sendRelayReply 在 stream 结束后发出。
    await new Promise((resolve) => setTimeout(resolve, 50));
    const replySend = channel.sent.find(
      (item) => parseRelayMessage(SECRET, item.input?.text ?? '')?.meta.type === 'reply',
    );
    assert.ok(replySend, '应发出协作回复');
    assert.equal(replySend.opts.replyTo, 'om_peer');
    assert.equal(replySend.opts.replyInThread, true);
    assert.deepEqual(replySend.opts.mentions, [{ openId: 'ou_b1', name: 'bot1' }]);
    const parsed = parseRelayMessage(SECRET, replySend.input.text);
    assert.equal(parsed.meta.type, 'reply');
    assert.equal(parsed.meta.token, 't'.repeat(32));
    assert.equal(parsed.meta.status, 'done');
    assert.equal(parsed.meta.childIssue.identifier, 'AI-2');
    assert.match(parsed.body, /答案：OK/);
    assert.equal(fakeLinear.handles.length, 1);
    assert.ok(fakeLinear.handles[0].details.title.startsWith('协作：'));
    assert.equal(fakeLinear.handles[0].details.parentIssue.identifier, 'AI-1');
    assert.equal(fakeLinear.handles[0].startedCount, 1);
    assert.equal(fakeLinear.handles[0].finishedState.terminal, 'done');
    // 协作任务不给人 @ 完成通知
    assert.equal(
      channel.sent.some((item) => item.opts.mentions?.some((m) => m.openId === 'ou_owner')),
      false,
    );
    assert.ok(channel.cards.some((item) => item.card.header.title.content.includes('DSH')));
    assert.ok(!channel.sent.some((item) => item.input?.text?.includes('这轮跑完了')));
    // 独立会话 scope（peer）
    assert.ok(store.get('oc_group:om_parent:peer:ou_b1'));
  } finally {
    bridge.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const stop of [false, true]) {
  test(`附件准备期间：${stop ? '停止并取消准备中的任务' : '同会话保序，其他会话并行'}`, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lb-order-'));
    const channel = new FakeChannel({ openId: 'ou_b1', name: 'bot1', bots: [] });
    const linear = makeFakeLinear(null);
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    channel.downloadResourceToFile = async (_, key, type, path) => {
      await gate;
      writeFileSync(path, 'a');
      return { bytesWritten: 1 };
    };
    const bridge = createBridge({ config: baseConfig('cli_bot1', []), channel,
      dsh: makeFakeDsh(dir), store: new SessionStore(join(dir, 'sessions.json')),
      approvals: new ApprovalManager({ channel, getOwnerId: () => 'ou_owner' }),
      stateDir: dir, rootDir: dir, linear: linear.service });
    try {
      await bridge.init();
      const send = (content, chatId = 'oc_a', resources = []) => channel.handlers.message({
        messageId: `om_${content}`, chatId, chatType: 'p2p', senderId: 'ou_owner',
        senderType: 'user', content, resources, mentions: [],
      });
      send('first', 'oc_a', [{ type: 'file', fileKey: 'k', fileName: 'a.txt' }]);
      send('second');
      send('other', 'oc_b');
      await channel.waitForStreams(1);
      if (stop) {
        send('/stop');
        await channel.waitForSends(1);
      }
      release();
      send('last');
      await channel.waitForStreams(stop ? 2 : 4);
      const ran = linear.handles.filter(h => h.startedCount).map(h => h.details.title);
      assert.deepEqual(ran.sort(), stop ? ['last', 'other'] : ['first', 'last', 'other', 'second']);
      assert.deepEqual(channel.streams.length, stop ? 2 : 4);
      assert.equal(linear.handles.filter(h => h.cancelReason).length, 0);
      assert.equal(linear.handles.length, stop ? 2 : 4);
    } finally {
      release();
      bridge.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('bridge + agent runtime：Claude 标签/费用、guest 沙盒目录与角色透传', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-agent-bridge-'));
  const work = join(dir, 'work');
  const guestCwd = join(dir, 'guest-cwd');
  mkdirSync(work, { recursive: true });
  mkdirSync(guestCwd, { recursive: true });
  const channel = new FakeChannel({
    openId: 'ou_b1',
    name: 'bot1',
    bots: [{ bot_id: 'ou_b1', bot_name: 'bot1' }],
  });
  const config = baseConfig('cli_agent', []);
  config.workspace = work;
  config.relay.enabled = false;
  const approvals = new ApprovalManager({ channel, getOwnerId: () => 'ou_owner', timeoutMs: 500 });
  const store = new SessionStore(join(dir, 'sessions.json'));
  const access = new AccessStore(join(dir, 'access.json'));
  access.enableGroup('oc_group', 'ou_owner');
  const calls = [];
  const fakeAgent = {
    type: 'claude',
    label: 'Claude',
    provider: 'claude',
    modelLabel: 'fake-model',
    ownerPermissionLabel: 'bypassPermissions（本人全量）',
    guestCwd,
    cmdHint: '/fake/claude',
    runTask(opts) {
      calls.push(opts);
      opts.onEvent({ type: 'session', sessionId: `sess-${calls.length}` });
      opts.onEvent({ type: 'status', phase: 'turn_start' });
      opts.onEvent({ type: 'text', text: 'hello' });
      opts.onEvent({ type: 'status', phase: 'step_end', usage: { inputTokens: 1000, outputTokens: 500 } });
      opts.onEvent({
        type: 'final',
        sessionId: `sess-${calls.length}`,
        text: 'hello',
        reason: { kind: 'completed' },
      });
      return { pid: null, done: Promise.resolve({ code: 0, signal: null, stderrTail: '' }), stop() {} };
    },
  };
  const bridge = createBridge({
    config,
    channel,
    agent: fakeAgent,
    store,
    access,
    approvals,
    guardUrl: 'http://127.0.0.1:1',
    pricing: { currency: 'USD', prompt: 1e-6, completion: 2e-6, cacheRead: 0, cacheWrite: 1e-6 },
    rootDir: dir,
    stateDir: dir,
    timeouts: config.timeouts,
    profile: 'claude',
  });
  try {
    await bridge.init();
    channel.handlers.message({
      messageId: 'om_owner',
      chatId: 'oc_dm',
      chatType: 'p2p',
      senderId: 'ou_owner',
      senderName: '本人',
      senderType: 'user',
      senderIsBot: false,
      content: 'hello',
      resources: [],
      mentions: [],
      mentionedBot: false,
    });
    await channel.waitForStreams(1);
    await channel.waitForSends(0);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].role, 'owner');
    assert.equal(calls[0].cwd, work);
    assert.equal(calls[0].runEnv.LARK_BRIDGE_AGENT, 'claude');
    assert.equal(calls[0].guard.role, 'owner');
    const ownerCard = JSON.stringify(channel.cards.at(-1).card);
    assert.ok(ownerCard.includes('Claude · 已完成'));
    assert.ok(ownerCard.includes('$0.002000'));

    channel.handlers.message({
      messageId: 'om_guest',
      chatId: 'oc_group',
      chatType: 'group',
      senderId: 'ou_guest',
      senderName: '访客',
      senderType: 'user',
      senderIsBot: false,
      content: 'read for me',
      resources: [],
      mentions: [],
      mentionedBot: true,
      threadId: 'omt_guest',
      rootId: 'om_root',
    });
    await channel.waitForStreams(2);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(calls.length, 2);
    assert.equal(calls[1].role, 'guest');
    assert.equal(calls[1].cwd, guestCwd);
    assert.equal(calls[1].runEnv.LARK_BRIDGE_CWD, work);
    assert.equal(calls[1].guard.role, 'guest');
    assert.ok(calls[1].task.includes(guestCwd));
    assert.ok(calls[1].task.includes('访客只读'));
    const guestCard = JSON.stringify(channel.cards.at(-1).card);
    assert.ok(guestCard.includes('Claude · 已完成'));
    assert.ok(guestCard.includes('访客只读'));
  } finally {
    bridge.shutdown();
    rmSync(dir, { recursive: true, force: true });
  }
});
