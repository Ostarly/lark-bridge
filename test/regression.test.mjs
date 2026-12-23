import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AccessStore } from '../src/access.js';
import { ApprovalManager } from '../src/approvals.js';
import { createBridge } from '../src/bridge.js';
import { createCronScheduler } from '../src/cron.js';
import { SessionStore } from '../src/sessions.js';

const SILENT_LOG = { info() {}, warn() {}, error() {}, debug() {} };

class FakeChannel {
  constructor() {
    this.botIdentity = { openId: 'ou_bot', name: '测试 bot' };
    this.sent = [];
    this.cards = [];
    this.streams = [];
    this.handlers = {};
    this.cardSeq = 0;
  }
  on(handlers) {
    Object.assign(this.handlers, handlers);
    return () => {};
  }
  async send(to, input, opts = {}) {
    const entry = { to, input, opts, messageId: `msg-${this.sent.length + 1}` };
    this.sent.push(entry);
    return { messageId: entry.messageId };
  }
  async stream(chatId, input, opts = {}) {
    const ctrl = {
      messageId: `card-${++this.cardSeq}`,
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
  async getChatInfo(chatId) {
    return { name: `群-${chatId}` };
  }
  async getAppInfo() {
    return { ownerId: 'ou_owner' };
  }
  async waitForSends(count, timeoutMs = 3000) {
    const start = Date.now();
    while (this.sent.length < count) {
      if (Date.now() - start > timeoutMs) throw new Error('等待 send 超时');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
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

function makeAgent(runTask) {
  return {
    type: 'fake',
    label: 'Fake',
    modelLabel: 'fake-model',
    ownerPermissionLabel: 'workspace-write',
    supportsModelSwitch: true,
    listModels: () => [{ model: 'fake-model', label: 'Fake' }],
    runTask,
  };
}

function simpleRunTask(args) {
  const { onEvent } = args;
  const sid = `sid-${Math.random().toString(16).slice(2)}`;
  onEvent({ type: 'session', sessionId: sid });
  return {
    pid: null,
    cmdHint: 'fake',
    stop() {},
    done: Promise.resolve().then(() => {
      onEvent({ type: 'text', text: 'ok' });
      onEvent({ type: 'final', sessionId: sid, reason: { kind: 'completed' }, text: 'ok' });
      return { code: 0, signal: null, stderrTail: '' };
    }),
  };
}

async function setup({ runTask = simpleRunTask, config = {}, accessDefault = true, activeRuns = null } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'lb-reg-'));
  const channel = new FakeChannel();
  const store = new SessionStore(join(dir, 'sessions.json'));
  const access = new AccessStore(join(dir, 'access.json'), { defaultEnabled: accessDefault });
  const approvals = new ApprovalManager({ channel, getOwnerId: () => 'ou_owner', timeoutMs: 500 });
  const bridge = createBridge({
    config: {
      appId: 'cli_test',
      ownerOpenId: 'ou_owner',
      workspace: dir,
      permissionMode: 'workspace-write',
      guest: { approvalTimeoutMs: 500 },
      attachments: { maxInboundMb: 50, maxOutboundMb: 50, maxTotalMb: 100, maxPerMessage: 10, ttlDays: 7 },
      notify: { groupOnFinish: 'all' },
      relay: { enabled: false },
      timeouts: { idleMinutes: 0, maxTurnMinutes: 0 },
      ...config,
    },
    channel,
    agent: makeAgent(runTask),
    store,
    access,
    approvals,
    guardUrl: 'http://127.0.0.1:1',
    pricing: null,
    activeRuns,
    timeouts: { idleMinutes: 0, maxTurnMinutes: 0 },
    profile: 'test',
    stateDir: dir,
    relaySecret: null,
    rootDir: dir,
    linear: null,
  });
  await bridge.init();
  return {
    dir,
    channel,
    store,
    access,
    bridge,
    cleanup() {
      bridge.shutdown();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function dm(chatId, senderId, content, messageId = `om-${Math.random().toString(16).slice(2)}`) {
  return {
    messageId,
    chatId,
    chatType: 'p2p',
    senderId,
    senderName: senderId === 'ou_owner' ? '本人' : '访客',
    content,
    resources: [],
  };
}

test('回归：同会话消息按顺序执行，不同会话可以并行', async () => {
  const gates = [];
  const order = [];
  let active = 0;
  let maxActive = 0;
  const env = await setup({
    runTask({ onEvent }) {
      let release;
      const gate = new Promise((resolve) => {
        release = resolve;
      });
      const sid = 'sid-order';
      onEvent({ type: 'session', sessionId: sid });
      active += 1;
      maxActive = Math.max(maxActive, active);
      gates.push(release);
      return {
        pid: null,
        cmdHint: 'fake',
        stop() {},
        done: gate.then(() => {
          active -= 1;
          onEvent({ type: 'text', text: 'ok' });
          onEvent({ type: 'final', sessionId: sid, reason: { kind: 'completed' }, text: 'ok' });
          return { code: 0, signal: null, stderrTail: '' };
        }),
      };
    },
  });
  try {
    env.channel.handlers.message(dm('oc_dm1', 'ou_owner', '第一条', 'm1'));
    env.channel.handlers.message(dm('oc_dm1', 'ou_owner', '第二条', 'm2'));
    env.channel.handlers.message(dm('oc_dm2', 'ou_owner', '别的会话', 'm3'));
    // 不同会话并行：dm2 可以和 dm1 的第一个任务同时运行。
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(env.channel.streams.length, 2);
    assert.equal(active, 2);
    // 同会话第二条必须等待第一条结束。
    assert.equal(env.channel.streams.length, 2);
    gates[0]();
    await new Promise((resolve) => setTimeout(resolve, 80));
    assert.equal(env.channel.streams.length, 3);
    gates[1]();
    gates[2]();
    await env.channel.waitForStreams(3);
    assert.equal(maxActive, 2);
  } finally {
    env.cleanup();
  }
});

test('回归：访客不能执行仅本人命令，也不会触发 agent', async () => {
  let runs = 0;
  const env = await setup({
    runTask(args) {
      runs += 1;
      return simpleRunTask(args);
    },
  });
  try {
    for (const cmd of ['/cron list', '/cd /tmp', '/allow group', '/model']) {
      env.channel.handlers.message({
        messageId: 'om-guest',
        chatId: 'oc_group',
        chatType: 'group',
        senderId: 'ou_guest',
        senderName: '访客',
        content: cmd,
        resources: [],
        mentionedBot: true,
      });
    }
    await env.channel.waitForSends(4);
    assert.equal(runs, 0);
    assert.ok(env.channel.sent.every((item) => String(item.input.markdown).includes('仅本人可用')));
  } finally {
    env.cleanup();
  }
});

test('回归：本人命令 /help /status /new 正常返回且不触发 agent', async () => {
  let runs = 0;
  const env = await setup({
    runTask(args) {
      runs += 1;
      return simpleRunTask(args);
    },
  });
  try {
    env.channel.handlers.message(dm('oc_dm', 'ou_owner', '/help', 'm-help'));
    env.channel.handlers.message(dm('oc_dm', 'ou_owner', '/status', 'm-status'));
    env.channel.handlers.message(dm('oc_dm', 'ou_owner', '/new', 'm-new'));
    await env.channel.waitForSends(3);
    const texts = env.channel.sent.map((item) => item.input.markdown);
    assert.ok(texts[0].includes('**飞书 ↔ Fake 命令**'));
    assert.ok(texts[1].includes('**状态**'));
    assert.ok(texts[1].includes('Fake'));
    assert.ok(texts[2].includes('已重置会话'));
    assert.equal(runs, 0);
  } finally {
    env.cleanup();
  }
});

test('回归：连续两条消息复用同一 session，重置后从新 session 开始', async () => {
  const sessions = [];
  const env = await setup({
    runTask(args) {
      sessions.push(args.sessionId);
      return simpleRunTask(args);
    },
  });
  try {
    env.channel.handlers.message(dm('oc_dm', 'ou_owner', '一', 'm1'));
    await env.channel.waitForStreams(1);
    const firstSession = env.store.get('oc_dm').sessionId;
    assert.ok(firstSession);
    env.channel.handlers.message(dm('oc_dm', 'ou_owner', '二', 'm2'));
    await env.channel.waitForStreams(2);
    assert.equal(sessions[0], undefined);
    assert.equal(sessions[1], firstSession);
    env.channel.handlers.message(dm('oc_dm', 'ou_owner', '/new', 'm3'));
    await env.channel.waitForSends(1);
    assert.equal(env.store.get('oc_dm').sessionId, undefined);
  } finally {
    env.cleanup();
  }
});

test('回归：/stop 停止运行并清空同会话排队消息', async () => {
  let dismiss;
  let stopped = false;
  const gate = new Promise((resolve) => {
    dismiss = resolve;
  });
  const env = await setup({
    runTask({ onEvent }) {
      const sid = 'sid-stop';
      onEvent({ type: 'session', sessionId: sid });
      return {
        pid: null,
        cmdHint: 'fake',
        stop() {
          stopped = true;
          dismiss();
        },
        done: gate.then(() => {
          onEvent({ type: 'text', text: 'stopped' });
          return { code: 0, signal: null, stderrTail: '' };
        }),
      };
    },
  });
  try {
    env.channel.handlers.message(dm('oc_dm', 'ou_owner', '跑一个', 'm1'));
    env.channel.handlers.message(dm('oc_dm', 'ou_owner', '再跑一个', 'm2'));
    const started = Date.now();
    while (env.channel.streams.length < 1) {
      if (Date.now() - started > 3000) throw new Error('等待任务开始超时');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    env.channel.handlers.message(dm('oc_dm', 'ou_owner', '/stop', 'm3'));
    await env.channel.waitForSends(1);
    await env.channel.waitForStreams(1);
    assert.equal(stopped, true);
    assert.equal(env.channel.streams.length, 1);
    assert.ok(env.channel.sent[0].input.markdown.includes('正在停止'));
  } finally {
    env.cleanup();
  }
});

test('回归：prompt 任务真实失败会传给 cron；卡片更新失败不影响任务成功状态', async () => {
  let failNext = true;
  const env = await setup({
    runTask({ onEvent }) {
      const sid = 'sid-cron';
      onEvent({ type: 'session', sessionId: sid });
      return {
        pid: null,
        cmdHint: 'fake',
        stop() {},
        done: Promise.resolve().then(() => {
          if (failNext) return { code: 1, signal: null, stderrTail: 'simulated failure' };
          onEvent({ type: 'text', text: 'ok' });
          onEvent({ type: 'final', sessionId: sid, reason: { kind: 'completed' }, text: 'ok' });
          return { code: 0, signal: null, stderrTail: '' };
        }),
      };
    },
  });
  try {
    writeFileSync(
      join(env.dir, 'cron-jobs.json'),
      JSON.stringify({
        version: 1,
        jobs: [
          { id: 'fail', schedule: '0 10 * * *', action: 'prompt', chatId: 'oc_dm', prompt: 'x' },
          { id: 'card-down', schedule: '0 10 * * *', action: 'prompt', chatId: 'oc_dm', prompt: 'y' },
        ],
      }),
    );
    const cron = createCronScheduler({
      stateDir: env.dir,
      profile: 'test',
      log: SILENT_LOG,
      runPrompt: (job) =>
        env.bridge.runCronPrompt({
          chatId: job.chatId,
          chatType: job.chatType,
          prompt: job.prompt,
          jobId: job.id,
          jobName: job.name,
          timeoutMinutes: job.timeoutMinutes,
        }),
      sendText: async () => {},
    });
    await cron.runNow('fail');
    const failedState = cron.getJobState('fail');
    assert.equal(failedState.lastStatus, 'error');
    assert.ok(failedState.lastError.includes('退出码 1'));

    failNext = false;
    env.channel.stream = async (_chatId, input) => {
      await input.card.producer({
        messageId: 'card-broken',
        update: async () => {
          throw new Error('card down');
        },
      });
      return { messageId: 'card-broken' };
    };
    await cron.runNow('card-down');
    assert.equal(cron.getJobState('card-down').lastStatus, 'ok');
  } finally {
    env.cleanup();
  }
});

const cronInput = { jobId: 'review', chatId: 'oc_dm', prompt: 'x' };

for (const code of [0, 1]) {
  test(`桥接：final 后退出码 ${code}，终态只提交一次`, async (t) => {
    const env = await setup({ runTask(args) {
      const run = simpleRunTask(args);
      return { ...run, done: run.done.then(() => ({ code })) };
    } });
    t.after(env.cleanup);
    const result = await env.bridge.runCronPrompt(cronInput);
    const terminal = env.channel.cards.filter(({ card }) => !card.config.streaming_mode);
    assert.equal(result.status, code ? 'failed' : 'succeeded');
    assert.deepEqual(terminal.map(({ card }) => card.header.template), [code ? 'red' : 'green']);
  });
}

test('桥接：final 后进程挂起仍会超时，且释放队列', async (t) => {
  let stops = 0;
  let first = true;
  const env = await setup({ runTask(args) {
    if (!first) return simpleRunTask(args);
    first = false;
    args.onEvent({ type: 'final', text: 'not finished', reason: { kind: 'completed' } });
    let finish;
    const done = new Promise((resolve) => { finish = resolve; });
    const fallback = setTimeout(() => finish({ code: 0 }), 2400);
    return { done, stop() { stops++; clearTimeout(fallback); finish({ code: null, signal: 'SIGTERM' }); } };
  } });
  t.after(env.cleanup);
  const result = await env.bridge.runCronPrompt({ ...cronInput, timeoutMinutes: 0.005 });
  assert.equal(stops, 1);
  assert.equal(result.status, 'timed_out');
  assert.equal(result.timeoutKind, 'maxTurn');
  assert.deepEqual(env.channel.cards.filter(({ card }) => !card.config.streaming_mode)
    .map(({ card }) => card.header.template), ['orange']);
  assert.equal((await env.bridge.runCronPrompt(cronInput)).status, 'succeeded');
});

for (const stage of ['sync', 'async', 'flush']) {
  test(`桥接：${stage} 卡片错误只计入通知`, async (t) => {
    const env = await setup();
    t.after(env.cleanup);
    env.channel.stream = async (_, input) => {
      await input.card.producer({ messageId: 'card-test', update() {
        if (stage === 'sync') throw new Error('sync down');
        if (stage === 'async') return Promise.reject(new Error('async down'));
      } });
      if (stage === 'flush') throw new Error('flush down');
    };
    const result = await env.bridge.runCronPrompt(cronInput);
    assert.equal(result.status, 'succeeded');
    assert.equal(result.error, null);
    assert.ok(result.notificationErrors.some((e) => e.includes(`${stage} down`)));
    assert.equal(env.channel.sent.length, 1);
    assert.equal(env.channel.sent[0].input.text, 'ok');
  });
}

test('群名加载期间 /stop 不启动进程', async (t) => {
  let starts = 0;
  const env = await setup({ runTask(args) { starts++; return simpleRunTask(args); } });
  t.after(env.cleanup);
  let release;
  env.channel.getChatInfo = () => new Promise((resolve) => { release = resolve; });
  const message = { ...dm('oc_group', 'ou_owner', 'hi', 'root'), chatType: 'group' };
  env.channel.handlers.message(message);
  await new Promise((resolve) => setImmediate(resolve));
  env.channel.handlers.message({ ...message, messageId: 'stop', rootId: 'root', content: '/stop' });
  await env.channel.waitForSends(1);
  release({ name: 'test' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(starts, 0);
  assert.match(env.channel.sent[0].input.markdown, /正在停止/);
});

test('进程启动后 PID 保存失败仍停止并等待退出', async (t) => {
  let stopped = false;
  let exited = false;
  const env = await setup({
    activeRuns: { add() {}, remove() {}, update(_, patch) { if (patch.pid) throw Error('save failed'); } },
    runTask() {
      let release;
      const done = new Promise((resolve) => { release = resolve; });
      return { pid: 123, done, stop() {
        stopped = true;
        setImmediate(() => { exited = true; release({ code: null, signal: 'SIGTERM' }); });
      } };
    },
  });
  t.after(env.cleanup);
  const result = await env.bridge.runCronPrompt(cronInput);
  assert.equal(result.status, 'failed');
  assert.match(result.error, /save failed/);
  assert.ok(stopped && exited);
});
