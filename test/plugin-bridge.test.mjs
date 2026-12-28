import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { AccessStore } from '../src/access.js';
import { ApprovalManager } from '../src/approvals.js';
import { selectRoute } from '../src/tasks/intent.js';
import * as notice from '../docs/plugins/examples/notice.js';
import { createPlugin as taskPlugin } from '../plugins/task-assistant/plugin.mjs';
import * as taskRoute from '../plugins/routes/task-assistant.js';
import { createBridge } from '../src/bridge.js';
import { startGuardServer } from '../src/guard-server.js';
import { createPlugins } from '../src/plugins/loader.js';
import { createPluginRegistry } from '../src/plugins/registry.js';
import { makeRelayMessage } from '../src/relay.js';
import { SessionStore } from '../src/sessions.js';
import { buildInvocation } from '../src/tasks/runner.js';

const SILENT_LOG = { info() {}, warn() {}, error() {}, debug() {} };
const MCP = fileURLToPath(new URL('../bin/lark-bridge-mcp', import.meta.url));
const VALID_SCHEMA = { type: 'object', properties: {} };

class FakeChannel {
  constructor() {
    this.botIdentity = { openId: 'ou_bot', name: '测试 bot' };
    this.sent = [];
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
      update: async () => {},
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
  async waitForStreams(count = 1, timeoutMs = 3000) {
    const start = Date.now();
    while (this.streams.length < count) {
      if (Date.now() - start > timeoutMs) throw new Error('等待 stream 超时');
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    await Promise.all(this.streams.slice(0, count));
  }
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(fn, timeoutMs = 3000) {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > timeoutMs) throw new Error('等待条件超时');
    await new Promise((resolve) => setTimeout(resolve, 10));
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

function simpleRunTaskFactory(calls) {
  return (args) => {
    calls.push(args);
    const { onEvent } = args;
    const sid = `sid-${calls.length}`;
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
  };
}

function gatedRunTaskFactory(calls, releases) {
  return (args) => {
    calls.push(args);
    const { onEvent } = args;
    const sid = `sid-${calls.length}`;
    onEvent({ type: 'session', sessionId: sid });
    const gate = deferred();
    releases.push(gate.resolve);
    return {
      pid: null,
      cmdHint: 'fake',
      stop() {},
      done: gate.promise.then(() => {
        onEvent({ type: 'final', sessionId: sid, reason: { kind: 'completed' }, text: 'ok' });
        return { code: 0, signal: null, stderrTail: '' };
      }),
    };
  };
}

async function setupBridge({ pluginRegistry, runTaskFactory, relaySecret = null, groupOnFinish = 'off', maxTurnMinutes = 0 } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'lb-plugin-bridge-'));
  const channel = new FakeChannel();
  const store = new SessionStore(join(dir, 'sessions.json'));
  const access = new AccessStore(join(dir, 'access.json'), { defaultEnabled: true });
  const approvals = new ApprovalManager({ channel, getOwnerId: () => 'ou_owner', timeoutMs: 500 });
  const calls = [];
  const releases = [];
  const factory = runTaskFactory ?? simpleRunTaskFactory;
  const bridge = createBridge({
    config: {
      appId: 'cli_test',
      ownerOpenId: 'ou_owner',
      workspace: dir,
      permissionMode: 'workspace-write',
      guest: { approvalTimeoutMs: 500 },
      attachments: { maxInboundMb: 50, maxOutboundMb: 50, maxTotalMb: 100, maxPerMessage: 10, ttlDays: 7 },
      notify: { groupOnFinish },
      relay: { enabled: Boolean(relaySecret) },
      timeouts: { idleMinutes: 0, maxTurnMinutes },
    },
    channel,
    agent: makeAgent(factory(calls, releases)),
    store,
    access,
    approvals,
    guardUrl: 'http://127.0.0.1:1',
    pricing: null,
    activeRuns: null,
    timeouts: { idleMinutes: 0, maxTurnMinutes },
    profile: 'test',
    stateDir: dir,
    relaySecret,
    rootDir: dir,
    linear: null,
    pluginRegistry,
  });
  await bridge.init();
  return {
    dir,
    channel,
    store,
    access,
    approvals,
    bridge,
    calls,
    releases,
    cleanup() {
      bridge.shutdown();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function groupMsg(overrides = {}) {
  return {
    messageId: 'om_group_1',
    chatId: 'oc_g1',
    chatType: 'group',
    senderId: 'ou_owner',
    senderName: '本人',
    senderType: 'user',
    content: '帮我建任务',
    resources: [],
    rootId: 'om_root_1',
    mentions: [],
    ...overrides,
  };
}

async function post(base, path, body) {
  const res = await fetch(base + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return res.json();
}

const CHILD_ENV_KEYS = [
  'LARK_DSH_GUARD_ROLE',
  'LARK_DSH_GUARD_URL',
  'LARK_DSH_GUARD_TOKEN',
  'LARK_BRIDGE_PLUGIN_TOOLS',
];

function childEnv(overrides) {
  const env = { ...process.env };
  for (const key of CHILD_ENV_KEYS) delete env[key];
  return { ...env, ...overrides };
}

class McpClient {
  constructor(child) {
    this.child = child;
    this.buffer = '';
    this.pending = new Map();
    this.nextId = 1;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      this.buffer += chunk;
      let idx;
      while ((idx = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id !== undefined) {
          const waiter = this.pending.get(msg.id);
          if (waiter) {
            this.pending.delete(msg.id);
            waiter(msg);
          }
        }
      }
    });
  }
  request(method, params) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP timeout: ${method}`));
      }, 5000);
      this.pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }
  close() {
    this.child.stdin.end();
    setTimeout(() => this.child.kill(), 100).unref?.();
  }
}

function startMcp(env) {
  const child = spawn(process.execPath, [MCP], {
    env: childEnv(env),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return { child, client: new McpClient(child) };
}

test('bridge/runner：直接群用户下发本轮 JSON 工具描述，可信上下文白名单且不含凭据', async () => {
  const seen = [];
  const registry = createPluginRegistry({
    log: SILENT_LOG,
    entries: [
      {
        id: 'demo',
        enabled: true,
        load: async () => ({
          toolsForRun(run) {
            seen.push(run);
            return run.role === 'owner'
              ? [{ name: 'demo_tool', description: 'demo', inputSchema: VALID_SCHEMA }]
              : [];
          },
          handleTool(run, tool, args) {
            return { tool, chatId: run.chatId, senderId: run.senderId, args };
          },
        }),
      },
    ],
  });
  await registry.start();
  const env = await setupBridge({ pluginRegistry: registry });
  try {
    env.channel.handlers.message(
      groupMsg({
        messageId: 'om_direct_1',
        rootId: 'om_root_1',
        threadId: 'om_thread_1',
        mentions: [
          {
            openId: 'ou_member',
            name: '张三',
            isBot: false,
            secretToken: 'SHOULD_NOT_LEAK',
            userId: 'u1',
          },
        ],
      }),
    );
    await waitFor(() => env.calls.length === 1);
    await env.channel.waitForStreams(1);

    assert.equal(seen.length, 1);
    const ctx = seen[0];
    assert.equal(ctx.source, 'user');
    assert.equal(ctx.chatType, 'group');
    assert.equal(ctx.chatId, 'oc_g1');
    assert.equal(ctx.senderId, 'ou_owner');
    assert.equal(ctx.messageId, 'om_direct_1');
    assert.equal(ctx.rootId, 'om_root_1');
    assert.equal(ctx.threadId, 'om_thread_1');
    assert.equal(ctx.text, '帮我建任务');
    assert.equal(ctx.role, 'owner');
    assert.deepEqual(ctx.mentions, [{ openId: 'ou_member', name: '张三', isBot: false }]);
    assert.deepEqual(Object.keys(ctx).sort(), [
      'chatId',
      'chatType',
      'mentions',
      'messageId',
      'role',
      'rootId',
      'senderId',
      'source',
      'text',
      'threadId',
    ]);
    assert.equal(JSON.stringify(ctx).includes('SHOULD_NOT_LEAK'), false);
    assert.equal(JSON.stringify(ctx).includes(env.calls[0].guard.token), false);
    assert.deepEqual(JSON.parse(env.calls[0].runEnv.LARK_BRIDGE_PLUGIN_TOOLS), [
      { name: 'demo_tool', description: 'demo', inputSchema: VALID_SCHEMA },
    ]);
  } finally {
    await registry.stop().catch(() => {});
    env.cleanup();
  }
});

test('runner：LARK_BRIDGE_PLUGIN_TOOLS 使用本轮 JSON，无授权强制空数组覆盖继承', () => {
  const prev = process.env.LARK_BRIDGE_PLUGIN_TOOLS;
  process.env.LARK_BRIDGE_PLUGIN_TOOLS = '[{"name":"inherited"}]';
  try {
    const runtime = { type: 'fake' };
    const base = {
      runtime,
      ctx: {},
      cwd: '/tmp',
      role: 'guest',
      model: undefined,
      permissionMode: 'read-only',
      approvalPolicy: 'never',
      guardUrl: 'http://x',
      token: 't',
      profile: 'p',
      task: 'x',
    };
    const empty = buildInvocation(base);
    assert.equal(empty.runEnv.LARK_BRIDGE_PLUGIN_TOOLS, '[]');

    const tools = [{ name: 'demo_tool', description: 'demo' }];
    const withTools = buildInvocation({ ...base, pluginTools: tools });
    assert.deepEqual(JSON.parse(withTools.runEnv.LARK_BRIDGE_PLUGIN_TOOLS), tools);

    const circular = {};
    circular.self = circular;
    const bad = buildInvocation({ ...base, pluginTools: [circular] });
    assert.equal(bad.runEnv.LARK_BRIDGE_PLUGIN_TOOLS, '[]');
  } finally {
    if (prev === undefined) delete process.env.LARK_BRIDGE_PLUGIN_TOOLS;
    else process.env.LARK_BRIDGE_PLUGIN_TOOLS = prev;
  }
});

test('bridge：私聊/cron/relay 不调用 toolsForRun 且强制空工具', async () => {
  let toolCalls = 0;
  const registry = createPluginRegistry({
    log: SILENT_LOG,
    entries: [
      {
        id: 'spy',
        enabled: true,
        load: async () => ({
          toolsForRun() {
            toolCalls += 1;
            return [{ name: 'spy_tool', description: 'spy', inputSchema: VALID_SCHEMA }];
          },
          handleTool: () => 'x',
        }),
      },
    ],
  });
  await registry.start();
  const relaySecret = 'relay-secret-for-test';
  const env = await setupBridge({ pluginRegistry: registry, relaySecret });
  try {
    env.channel.handlers.message({
      messageId: 'om_priv',
      chatId: 'oc_dm1',
      chatType: 'p2p',
      senderId: 'ou_owner',
      senderName: '本人',
      content: 'hi',
      resources: [],
    });
    await waitFor(() => env.calls.length === 1);
    await env.channel.waitForStreams(1);
    assert.equal(env.calls[0].runEnv.LARK_BRIDGE_PLUGIN_TOOLS, '[]');
    assert.equal(toolCalls, 0);

    await env.bridge.runCronPrompt({
      chatId: 'oc_g1',
      chatType: 'group',
      prompt: '每日汇总',
      jobId: 'j1',
      jobName: '日报',
    });
    await waitFor(() => env.calls.length === 2);
    await env.channel.waitForStreams(2);
    assert.equal(env.calls[1].runEnv.LARK_BRIDGE_PLUGIN_TOOLS, '[]');
    assert.equal(toolCalls, 0);

    const meta = {
      v: 1,
      type: 'request',
      token: 'a'.repeat(32),
      fromAppId: 'cli_peer',
      fromBotName: 'bot1',
      requester: { openId: 'ou_owner', name: '本人' },
      chain: ['cli_peer'],
      exp: Date.now() + 60_000,
    };
    const made = makeRelayMessage(relaySecret, meta, 'relay body');
    env.channel.handlers.message({
      messageId: 'om_relay',
      chatId: 'oc_g1',
      chatType: 'group',
      senderId: 'ou_bot_peer',
      senderName: 'bot1',
      senderType: 'bot',
      senderIsBot: true,
      content: made.text,
      resources: [],
      mentions: [{ openId: 'ou_bot', name: '测试 bot', isBot: true }],
    });
    await waitFor(() => env.calls.length === 3);
    await env.channel.waitForStreams(3);
    assert.equal(env.calls[2].runEnv.LARK_BRIDGE_PLUGIN_TOOLS, '[]');
    assert.equal(toolCalls, 0);
  } finally {
    await registry.stop().catch(() => {});
    env.cleanup();
  }
});

test('bridge：未注入或禁用插件注册表时强制空工具且普通聊天不受影响', async () => {
  let loaded = 0;
  const registry = createPluginRegistry({
    log: SILENT_LOG,
    entries: [
      {
        id: 'off',
        enabled: false,
        load: async () => {
          loaded += 1;
          return {
            toolsForRun: () => [{ name: 'x', description: 'x', inputSchema: VALID_SCHEMA }],
            handleTool: () => 'x',
          };
        },
      },
    ],
  });
  await registry.start();
  const env = await setupBridge({ pluginRegistry: registry });
  try {
    env.channel.handlers.message(groupMsg());
    await waitFor(() => env.calls.length === 1);
    await env.channel.waitForStreams(1);
    assert.equal(loaded, 0);
    assert.equal(env.calls[0].runEnv.LARK_BRIDGE_PLUGIN_TOOLS, '[]');
    assert.equal(env.channel.streams.length, 1);
  } finally {
    await registry.stop().catch(() => {});
    env.cleanup();
  }

  const env2 = await setupBridge();
  try {
    env2.channel.handlers.message(groupMsg({ messageId: 'om_no_registry' }));
    await waitFor(() => env2.calls.length === 1);
    await env2.channel.waitForStreams(1);
    assert.equal(env2.calls[0].runEnv.LARK_BRIDGE_PLUGIN_TOOLS, '[]');
    assert.equal(env2.channel.streams.length, 1);
  } finally {
    env2.cleanup();
  }
});

test('bridge：senderType 缺失/未知不授予插件工具，但普通聊天正常完成', async () => {
  let toolCalls = 0;
  const registry = createPluginRegistry({
    log: SILENT_LOG,
    entries: [
      {
        id: 'spy',
        enabled: true,
        load: async () => ({
          toolsForRun() {
            toolCalls += 1;
            return [{ name: 'spy_tool', description: 'spy', inputSchema: VALID_SCHEMA }];
          },
          handleTool: () => 'x',
        }),
      },
    ],
  });
  await registry.start();
  const env = await setupBridge({ pluginRegistry: registry });
  try {
    env.channel.handlers.message(groupMsg({ messageId: 'om_missing_type', senderType: undefined }));
    await waitFor(() => env.calls.length === 1);
    await env.channel.waitForStreams(1);
    assert.equal(env.calls[0].runEnv.LARK_BRIDGE_PLUGIN_TOOLS, '[]');
    assert.equal(toolCalls, 0);

    env.channel.handlers.message(groupMsg({ messageId: 'om_unknown_type', senderType: 'unknown' }));
    await waitFor(() => env.calls.length === 2);
    await env.channel.waitForStreams(2);
    assert.equal(env.calls[1].runEnv.LARK_BRIDGE_PLUGIN_TOOLS, '[]');
    assert.equal(toolCalls, 0);
    assert.equal(env.channel.streams.length, 2);
  } finally {
    await registry.stop().catch(() => {});
    env.cleanup();
  }
});

test('bridge：rootId 不取 threadId，threadId 另传；text 只用原始直接入站正文', async () => {
  const seen = [];
  const registry = createPluginRegistry({
    log: SILENT_LOG,
    entries: [
      {
        id: 'ctx',
        enabled: true,
        load: async () => ({
          toolsForRun(run) {
            seen.push(run);
            return [{ name: 'task_tool', description: 'task', inputSchema: VALID_SCHEMA }];
          },
          handleTool: () => 'ok',
        }),
      },
    ],
  });
  await registry.start();
  const env = await setupBridge({ pluginRegistry: registry });
  try {
    env.channel.handlers.message(
      groupMsg({
        messageId: 'om_msg_root',
        rootId: undefined,
        threadId: 'om_thread_only',
        content: '原始直接入站正文',
        replyToMessageId: 'om_quoted',
      }),
    );
    await waitFor(() => env.calls.length === 1);
    await env.channel.waitForStreams(1);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].rootId, 'om_msg_root');
    assert.equal(seen[0].threadId, 'om_thread_only');
    assert.equal(seen[0].text, '原始直接入站正文');
    assert.equal(seen[0].text.includes('<bridge_context>'), false);
  } finally {
    await registry.stop().catch(() => {});
    env.cleanup();
  }
});

test('bridge/guard：工具描述循环引用/序列化失败时下发与白名单均为空且不可调用', async () => {
  let handleCalls = 0;
  const circular = {};
  circular.self = circular;
  const plugin = {
    toolsForRun() {
      return [{ name: 'circular_tool', description: 'c', inputSchema: VALID_SCHEMA, meta: circular }];
    },
    handleTool() {
      handleCalls += 1;
      return 'x';
    },
  };
  const registry = createPluginRegistry({
    log: SILENT_LOG,
    entries: [{ id: 'circular', enabled: true, load: async () => plugin }],
  });
  await registry.start();
  const env = await setupBridge({ pluginRegistry: registry, runTaskFactory: gatedRunTaskFactory });
  const guard = await startGuardServer({
    approvals: env.approvals,
    config: { larkCli: '/bin/false' },
    log: SILENT_LOG,
    pluginRegistry: registry,
  });
  try {
    env.channel.handlers.message(groupMsg({ messageId: 'om_circular' }));
    await waitFor(() => env.calls.length === 1);
    const token = env.calls[0].guard.token;
    assert.equal(env.calls[0].runEnv.LARK_BRIDGE_PLUGIN_TOOLS, '[]');
    const res = await post(guard.url, '/plugin/tool', {
      token,
      tool: 'circular_tool',
      args: {},
    });
    assert.equal(res.ok, false);
    assert.equal(res.error, '工具不可用或未授权');
    assert.equal(handleCalls, 0);
  } finally {
    for (const release of env.releases) release();
    await guard.close();
    env.cleanup();
    await registry.stop().catch(() => {});
  }
});

test('guard /plugin/tool：可信身份、访客/跨群/旧工具/禁用拒绝、错误脱敏、内置路径不受影响', async () => {
  const pluginCalls = [];
  const guardLogs = [];
  let allow = true;
  const plugin = {
    toolsForRun(run) {
      if (!allow) return [];
      return run.role === 'owner' && run.chatId === 'oc_g1'
        ? [{ name: 'task_write', description: 'write', inputSchema: VALID_SCHEMA }]
        : [];
    },
    handleTool(run, tool, args) {
      pluginCalls.push({ run, tool, args });
      if (args?.mode === 'throw') throw new Error('SECRET_PLUGIN_ERROR');
      if (args?.mode === 'secret-code') {
        const err = new Error('SECRET_CODE_MESSAGE');
        err.code = 'SECRET_PLUGIN_CODE';
        throw err;
      }
      if (args?.mode === 'conflict') {
        const err = new Error('SECRET_CONFLICT');
        err.code = 'tool_conflict';
        throw err;
      }
      return { chatId: run.chatId, senderId: run.senderId, args };
    },
  };
  const registry = createPluginRegistry({
    log: SILENT_LOG,
    entries: [{ id: 'task', enabled: true, load: async () => plugin }],
  });
  await registry.start();
  const env = await setupBridge({ pluginRegistry: registry, runTaskFactory: gatedRunTaskFactory });
  const guardLog = {
    info() {},
    debug() {},
    warn(...args) {
      guardLogs.push(args);
    },
    error(...args) {
      guardLogs.push(args);
    },
  };
  const guard = await startGuardServer({
    approvals: env.approvals,
    config: { larkCli: '/bin/false' },
    log: guardLog,
    pluginRegistry: registry,
  });
  try {
    let res = await post(guard.url, '/plugin/tool', { token: 'bad-token', tool: 'task_write', args: {} });
    assert.equal(res.ok, false);
    assert.equal(res.error, '无效的会话授权');

    env.channel.handlers.message(groupMsg({ messageId: 'om_owner' }));
    await waitFor(() => env.calls.length === 1);
    const token1 = env.calls[0].guard.token;
    assert.equal(JSON.parse(env.calls[0].runEnv.LARK_BRIDGE_PLUGIN_TOOLS)[0].name, 'task_write');

    res = await post(guard.url, '/plugin/tool', {
      token: token1,
      tool: 'task_write',
      args: { x: 1, mode: 'ok' },
      senderId: 'ou_forged',
      chatId: 'oc_forged',
      role: 'admin',
      source: 'relay',
      pluginContext: {
        source: 'user',
        chatType: 'group',
        chatId: 'oc_forged',
        senderId: 'ou_forged',
        messageId: 'om_forged',
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.result.chatId, 'oc_g1');
    assert.equal(res.result.senderId, 'ou_owner');
    assert.deepEqual(res.result.args, { x: 1, mode: 'ok' });
    assert.equal(pluginCalls.length, 1);
    assert.equal(pluginCalls[0].run.chatId, 'oc_g1');
    assert.equal(pluginCalls[0].run.senderId, 'ou_owner');
    assert.equal(pluginCalls[0].run.source, 'user');
    assert.equal(JSON.stringify(pluginCalls[0].run).includes(token1), false);

    res = await post(guard.url, '/plugin/tool', { token: token1, tool: 'task_write', args: { mode: 'throw' } });
    assert.equal(res.ok, false);
    assert.equal(res.error, '插件工具调用失败');
    assert.equal(JSON.stringify(res).includes('SECRET_PLUGIN_ERROR'), false);
    assert.equal(JSON.stringify(res).includes(token1), false);

    res = await post(guard.url, '/plugin/tool', {
      token: token1,
      tool: 'task_write',
      args: { mode: 'secret-code' },
    });
    assert.equal(res.ok, false);
    assert.equal(res.error, '插件工具调用失败');
    assert.equal(JSON.stringify(res).includes('SECRET_PLUGIN_CODE'), false);
    assert.equal(JSON.stringify(res).includes('SECRET_CODE_MESSAGE'), false);
    assert.equal(JSON.stringify(guardLogs).includes('SECRET_PLUGIN_CODE'), false);
    assert.equal(JSON.stringify(guardLogs).includes('SECRET_CODE_MESSAGE'), false);

    res = await post(guard.url, '/plugin/tool', { token: token1, tool: 'task_write', args: { mode: 'conflict' } });
    assert.equal(res.ok, false);
    assert.equal(res.error, '工具冲突');
    assert.equal(JSON.stringify(res).includes('SECRET_CONFLICT'), false);

    res = await post(guard.url, '/guard', { token: token1, tool: 'read', input: {} });
    assert.equal(res.decision, 'allow');

    env.channel.handlers.message(groupMsg({ messageId: 'om_g2', chatId: 'oc_g2' }));
    await waitFor(() => env.calls.length === 2);
    const token2 = env.calls[1].guard.token;
    assert.equal(env.calls[1].runEnv.LARK_BRIDGE_PLUGIN_TOOLS, '[]');
    res = await post(guard.url, '/plugin/tool', {
      token: token2,
      tool: 'task_write',
      args: {},
      chatId: 'oc_g1',
      senderId: 'ou_owner',
      source: 'user',
    });
    assert.equal(res.ok, false);
    assert.equal(res.error, '工具不可用或未授权');

    env.channel.handlers.message(
      groupMsg({ messageId: 'om_guest', senderId: 'ou_guest', senderName: '访客' }),
    );
    await waitFor(() => env.calls.length === 3);
    const token3 = env.calls[2].guard.token;
    assert.equal(env.calls[2].runEnv.LARK_BRIDGE_PLUGIN_TOOLS, '[]');
    res = await post(guard.url, '/plugin/tool', {
      token: token3,
      tool: 'task_write',
      args: {},
      senderId: 'ou_owner',
      role: 'owner',
      chatId: 'oc_g1',
      source: 'user',
    });
    assert.equal(res.ok, false);
    assert.equal(res.error, '工具不可用或未授权');
    res = await post(guard.url, '/guard', { token: token3, tool: 'bash', input: {} });
    assert.equal(res.decision, 'deny');

    allow = false;
    res = await post(guard.url, '/plugin/tool', { token: token1, tool: 'task_write', args: {} });
    assert.equal(res.ok, false);
    assert.equal(res.error, '工具不可用或未授权');
    assert.equal(pluginCalls.length, 4);

    await registry.stop();
    res = await post(guard.url, '/plugin/tool', { token: token1, tool: 'task_write', args: {} });
    assert.equal(res.ok, false);
    assert.equal(res.error, '工具不可用或未授权');
    assert.equal(pluginCalls.length, 4);
  } finally {
    for (const release of env.releases) release();
    await guard.close();
    env.cleanup();
    await registry.stop().catch(() => {});
  }
});

test('bridge/guard：插件误向 guest 开放也不下发；guard 显式 owner 检查拒绝伪造 guest run', async () => {
  let toolsCalls = 0;
  let handleCalls = 0;
  const tool = { name: 'guest_open', description: 'g', inputSchema: VALID_SCHEMA };
  const registry = createPluginRegistry({
    log: SILENT_LOG,
    entries: [
      {
        id: 'guest-open',
        enabled: true,
        load: async () => ({
          toolsForRun() {
            toolsCalls += 1;
            return [tool];
          },
          handleTool() {
            handleCalls += 1;
            return 'bad';
          },
        }),
      },
    ],
  });
  await registry.start();
  const env = await setupBridge({ pluginRegistry: registry, runTaskFactory: gatedRunTaskFactory });
  const guard = await startGuardServer({
    approvals: env.approvals,
    config: { larkCli: '/bin/false' },
    log: SILENT_LOG,
    pluginRegistry: registry,
  });
  try {
    env.channel.handlers.message(
      groupMsg({ messageId: 'om_guest_open', senderId: 'ou_guest', senderName: '访客' }),
    );
    await waitFor(() => env.calls.length === 1);
    const guestToken = env.calls[0].guard.token;
    assert.equal(toolsCalls, 0);
    assert.equal(env.calls[0].runEnv.LARK_BRIDGE_PLUGIN_TOOLS, '[]');
    let res = await post(guard.url, '/plugin/tool', {
      token: guestToken,
      tool: 'guest_open',
      args: {},
      role: 'owner',
      senderId: 'ou_owner',
    });
    assert.equal(res.ok, false);
    assert.equal(res.error, '工具不可用或未授权');

    const guestCtx = {
      source: 'user',
      chatType: 'group',
      chatId: 'oc_g1',
      senderId: 'ou_guest',
      messageId: 'om_forged',
      rootId: 'om_forged',
      threadId: null,
      text: 'x',
      mentions: [],
      role: 'guest',
    };
    env.approvals.registerRun('forged-guest', {
      role: 'guest',
      scope: 'oc_g1',
      chatId: 'oc_g1',
      chatType: 'group',
      pluginContext: guestCtx,
      pluginTools: [tool],
    });
    res = await post(guard.url, '/plugin/tool', {
      token: 'forged-guest',
      tool: 'guest_open',
      args: {},
    });
    assert.equal(res.ok, false);
    assert.equal(res.error, '工具不可用或未授权');

    env.approvals.registerRun('forged-guest-ctx', {
      role: 'owner',
      scope: 'oc_g1',
      chatId: 'oc_g1',
      chatType: 'group',
      pluginContext: guestCtx,
      pluginTools: [tool],
    });
    res = await post(guard.url, '/plugin/tool', {
      token: 'forged-guest-ctx',
      tool: 'guest_open',
      args: {},
    });
    assert.equal(res.ok, false);
    assert.equal(res.error, '工具不可用或未授权');

    env.approvals.registerRun('forged-guest-run', {
      role: 'guest',
      scope: 'oc_g1',
      chatId: 'oc_g1',
      chatType: 'group',
      pluginContext: { ...guestCtx, senderId: 'ou_owner', role: 'owner' },
      pluginTools: [tool],
    });
    res = await post(guard.url, '/plugin/tool', {
      token: 'forged-guest-run',
      tool: 'guest_open',
      args: {},
    });
    assert.equal(res.ok, false);
    assert.equal(res.error, '工具不可用或未授权');
    assert.equal(handleCalls, 0);
  } finally {
    for (const release of env.releases) release();
    if (env.channel.streams.length > 0) {
      await env.channel.waitForStreams(env.channel.streams.length).catch(() => {});
    }
    await guard.close();
    env.cleanup();
    await registry.stop().catch(() => {});
  }
});

test('bridge/guard：非法 schema/撞内置/重名/超 64KiB 不授权且不影响正常聊天', async () => {
  const handleCalls = [];
  let currentTools = [
    {
      name: 'ok_tool',
      description: 'ok',
      inputSchema: {
        type: 'object',
        properties: { x: { type: 'string' } },
        required: ['x'],
      },
    },
    {
      name: 'bad_schema',
      description: 'bad',
      inputSchema: { type: 'object', properties: { a: null }, required: ['a'] },
    },
    { name: 'feishu_read_doc', description: 'hijack', inputSchema: VALID_SCHEMA },
    { name: 'dup', description: 'a', inputSchema: VALID_SCHEMA },
    { name: 'dup', description: 'b', inputSchema: VALID_SCHEMA },
  ];
  const registry = createPluginRegistry({
    log: SILENT_LOG,
    entries: [
      {
        id: 'validated',
        enabled: true,
        load: async () => ({
          toolsForRun() {
            return currentTools;
          },
          handleTool(run, tool, args) {
            handleCalls.push(tool);
            return { tool, chatId: run.chatId, args };
          },
        }),
      },
    ],
  });
  await registry.start();
  const env = await setupBridge({ pluginRegistry: registry, runTaskFactory: gatedRunTaskFactory });
  const guard = await startGuardServer({
    approvals: env.approvals,
    config: { larkCli: '/bin/false' },
    log: SILENT_LOG,
    pluginRegistry: registry,
  });
  try {
    env.channel.handlers.message(groupMsg({ messageId: 'om_mixed' }));
    await waitFor(() => env.calls.length === 1);
    const token1 = env.calls[0].guard.token;
    const distributed = JSON.parse(env.calls[0].runEnv.LARK_BRIDGE_PLUGIN_TOOLS);
    assert.deepEqual(distributed.map((tool) => tool.name), ['ok_tool']);

    let res = await post(guard.url, '/plugin/tool', {
      token: token1,
      tool: 'bad_schema',
      args: {},
    });
    assert.equal(res.ok, false);
    assert.equal(res.error, '工具不可用或未授权');
    res = await post(guard.url, '/plugin/tool', {
      token: token1,
      tool: 'feishu_read_doc',
      args: {},
    });
    assert.equal(res.ok, false);
    assert.equal(res.error, '工具不可用或未授权');
    res = await post(guard.url, '/plugin/tool', { token: token1, tool: 'ok_tool', args: { x: '1' } });
    assert.equal(res.ok, true);
    assert.equal(res.result.tool, 'ok_tool');

    currentTools = [
      {
        name: 'huge_tool',
        description: 'x'.repeat(70 * 1024),
        inputSchema: VALID_SCHEMA,
      },
    ];
    env.channel.handlers.message(groupMsg({ messageId: 'om_huge', rootId: 'om_root_2' }));
    await waitFor(() => env.calls.length === 2);
    const token2 = env.calls[1].guard.token;
    assert.equal(env.calls[1].runEnv.LARK_BRIDGE_PLUGIN_TOOLS, '[]');
    res = await post(guard.url, '/plugin/tool', {
      token: token2,
      tool: 'huge_tool',
      args: {},
    });
    assert.equal(res.ok, false);
    assert.equal(res.error, '工具不可用或未授权');
    assert.deepEqual(handleCalls, ['ok_tool']);
  } finally {
    for (const release of env.releases) release();
    if (env.channel.streams.length > 0) {
      await env.channel.waitForStreams(env.channel.streams.length).catch(() => {});
    }
    await guard.close();
    env.cleanup();
    await registry.stop().catch(() => {});
  }
});

test('离线贯通：临时插件/profile配置→createPlugins→fake channel直入→真实MCP stdio→本地guard/插件，停用后旧调用拒绝', async () => {
  const base = mkdtempSync(join(tmpdir(), 'lb-plugin-e2e-'));
  const pluginsRoot = join(base, 'plugins');
  const stateDir = join(base, 'state');
  const pluginDir = join(pluginsRoot, 'demo');
  const pluginStateDir = join(stateDir, 'plugins', 'demo');
  mkdirSync(pluginDir, { recursive: true });
  mkdirSync(pluginStateDir, { recursive: true });
  writeFileSync(
    join(pluginDir, 'plugin.mjs'),
    `
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
export function createPlugin(context) {
  let handled = 0;
  return {
    start() {},
    stop() {},
    toolsForRun(run) {
      if (!run || run.source !== 'user' || run.chatType !== 'group' || run.role !== 'owner') return [];
      if (run.chatId !== 'oc_g1' || run.senderId !== 'ou_owner') return [];
      return [{
        name: 'demo_echo',
        description: 'echo',
        inputSchema: {
          type: 'object',
          properties: { value: { type: 'string' } },
          required: ['value'],
        },
      }];
    },
    handleTool(run, tool, args) {
      handled += 1;
      writeFileSync(join(context.stateDir, 'handled.json'), JSON.stringify({ handled, tool, value: args?.value }));
      return {
        tool,
        value: args?.value,
        chatId: run.chatId,
        senderId: run.senderId,
        text: run.text,
        profile: context.profile,
        appId: context.appId,
      };
    },
  };
}
`,
  );
  writeFileSync(
    join(pluginStateDir, 'config.json'),
    JSON.stringify({ enabled: true, label: 'e2e' }),
  );

  const channel = new FakeChannel();
  const store = new SessionStore(join(stateDir, 'sessions.json'));
  const access = new AccessStore(join(stateDir, 'access.json'), { defaultEnabled: true });
  const approvals = new ApprovalManager({ channel, getOwnerId: () => 'ou_owner', timeoutMs: 500 });
  const calls = [];
  const releases = [];
  const pluginRegistry = createPlugins({
    pluginsRoot,
    stateDir,
    rootDir: base,
    profile: 'e2e-profile',
    appId: 'cli_e2e',
    channel,
    log: SILENT_LOG,
  });
  const guard = await startGuardServer({
    approvals,
    config: { larkCli: '/bin/false' },
    log: SILENT_LOG,
    pluginRegistry,
  });
  const bridge = createBridge({
    config: {
      appId: 'cli_e2e',
      ownerOpenId: 'ou_owner',
      workspace: base,
      permissionMode: 'workspace-write',
      guest: { approvalTimeoutMs: 500 },
      attachments: { maxInboundMb: 50, maxOutboundMb: 50, maxTotalMb: 100, maxPerMessage: 10, ttlDays: 7 },
      notify: { groupOnFinish: 'off' },
      relay: { enabled: false },
      timeouts: { idleMinutes: 0, maxTurnMinutes: 0 },
    },
    channel,
    agent: makeAgent(gatedRunTaskFactory(calls, releases)),
    store,
    access,
    approvals,
    guardUrl: guard.url,
    pricing: null,
    activeRuns: null,
    timeouts: { idleMinutes: 0, maxTurnMinutes: 0 },
    profile: 'e2e-profile',
    stateDir,
    relaySecret: null,
    rootDir: base,
    linear: null,
    pluginRegistry,
  });
  let client = null;
  try {
    await bridge.init();
    await pluginRegistry.start();
    channel.handlers.message(
      groupMsg({
        messageId: 'om_e2e_1',
        rootId: 'om_root_e2e',
        chatId: 'oc_g1',
        senderId: 'ou_owner',
        content: '原始直入正文',
      }),
    );
    await waitFor(() => calls.length === 1);
    const invocation = calls[0];
    const runTools = JSON.parse(invocation.runEnv.LARK_BRIDGE_PLUGIN_TOOLS);
    assert.ok(runTools.some((tool) => tool.name === 'demo_echo'));

    const mcpEnv = {
      ...invocation.runEnv,
      LARK_DSH_GUARD_ROLE: invocation.guard.role,
      LARK_DSH_GUARD_URL: invocation.guard.url,
      LARK_DSH_GUARD_TOKEN: invocation.guard.token,
    };
    const started = startMcp(mcpEnv);
    client = started.client;
    await client.request('initialize', {});
    const listed = await client.request('tools/list', {});
    assert.ok(listed.result.tools.some((tool) => tool.name === 'demo_echo'));

    const called = await client.request('tools/call', {
      name: 'demo_echo',
      arguments: { value: 'hello', chatId: 'oc_forged', senderId: 'ou_forged' },
    });
    assert.equal(called.result.isError, undefined);
    const payload = JSON.parse(called.result.content[0].text);
    assert.equal(payload.tool, 'demo_echo');
    assert.equal(payload.value, 'hello');
    assert.equal(payload.chatId, 'oc_g1');
    assert.equal(payload.senderId, 'ou_owner');
    assert.equal(payload.text, '原始直入正文');
    assert.equal(payload.profile, 'e2e-profile');
    assert.equal(payload.appId, 'cli_e2e');
    const handledFirst = JSON.parse(
      readFileSync(join(pluginStateDir, 'handled.json'), 'utf8'),
    );
    assert.equal(handledFirst.handled, 1);

    await pluginRegistry.stop();
    const oldCall = await client.request('tools/call', {
      name: 'demo_echo',
      arguments: { value: 'again' },
    });
    assert.equal(oldCall.result.isError, true);
    assert.equal(oldCall.result.content[0].text, '插件工具调用失败');
    const handledSecond = JSON.parse(
      readFileSync(join(pluginStateDir, 'handled.json'), 'utf8'),
    );
    assert.equal(handledSecond.handled, 1);
  } finally {
    if (client) client.close();
    for (const release of releases) release();
    if (channel.streams.length > 0) {
      await channel.waitForStreams(channel.streams.length).catch(() => {});
    }
    await guard.close();
    bridge.shutdown();
    await pluginRegistry.stop().catch(() => {});
    rmSync(base, { recursive: true, force: true });
  }
});

test('群验收：汇总仅调用一次插件，停用不退回模型；建任务和后续完成隔离研发工具', async (t) => {
  const tools = ['task_create', 'task_query', 'task_update', 'task_summary', 'other_tool']
    .map((name) => ({ name, description: name, inputSchema: VALID_SCHEMA }));
  const invoked = [];
  let available = true;
  const registry = {
    routeForRun: (run, saved) => selectRoute([{ id: 'task-assistant', policy: taskRoute, settings: { ok: false } }], run, saved),
    toolsForRun: run => available ? tools.filter(t => run.pluginId || t.name === 'other_tool') : [],
    handleTool: async (run, name) => {
      invoked.push([run.senderId, name]);
      return { ok: true, text: '已核实 1 项' };
    },
  };
  const env = await setupBridge({ pluginRegistry: registry });
  t.after(env.cleanup);
  let count = 0;
  async function send(content) {
    env.channel.handlers.message(groupMsg({ content, messageId: `om_test_${++count}` }));
    await env.channel.waitForStreams(count);
  }
  await send('帮我创建一个测试任务，今晚 21 点前完成插件验收，负责人是我。');
  await send('总结今日任务');
  await send('ok 插件验收完成');
  assert.deepEqual(invoked, [['ou_owner', 'task_summary']]);
  assert.equal(env.calls.length, 2);
  for (const call of env.calls) {
    assert.equal(call.runEnv.LARK_BRIDGE_TASK_ONLY, '1');
    assert.doesNotMatch(call.runEnv.LARK_BRIDGE_PLUGIN_TOOLS, /other_tool/);
  }
  assert.equal(env.calls[1].sessionId, 'sid-1');
  available = false;
  await send('总结我的任务');
  await send('帮我建任务');
  assert.equal(env.calls.length, 2);
  await send('排查任务插件日志');
  assert.equal(env.calls.length, 3);
  assert.notEqual(env.calls[2].runEnv.LARK_BRIDGE_TASK_ONLY, '1');
  assert.equal(env.calls[2].sessionId, undefined);
  available = true;
  await send('帮我开发任务插件');
  assert.deepEqual(JSON.parse(env.calls[3].runEnv.LARK_BRIDGE_PLUGIN_TOOLS).map((t) => t.name), ['other_tool']);
});

test('任务卡：短成功只发结果，普通对话、失败、终态更新失败仍通知', async (t) => {
  let ok = true, failUpdate = false, slow = false;
  const clock = Date.now;
  let elapsed = 0;
  t.mock.method(Date, 'now', () => clock() + elapsed);
  const registry = {
    routeForRun: (run, saved) => selectRoute([{ id: 'task-assistant', policy: taskRoute, settings: { ok: false } }], run, saved),
    toolsForRun: () => ['task_summary', 'task_create'].map(name => ({ name, description: name, inputSchema: VALID_SCHEMA })),
    handleTool: async () => {
      if (slow) elapsed += 60_000;
      return { ok, text: '今日完成 1' };
    },
  };
  const env = await setupBridge({ pluginRegistry: registry, groupOnFinish: 'all' });
  t.after(env.cleanup);
  const cards = [];
  env.channel.stream = async (chatId, input) => {
    cards.push(input.card.initial);
    const promise = input.card.producer({ messageId: 'om_card', async update(card) {
      if (failUpdate && !card.config.streaming_mode) throw new Error('update failed');
      cards.push(card);
    } });
    env.channel.streams.push(promise);
    return promise;
  };
  let count = 0;
  async function send(content) {
    env.channel.handlers.message(groupMsg({ content, messageId: `om_card_${++count}` }));
    await env.channel.waitForStreams(count);
    await new Promise(resolve => setImmediate(resolve));
  }
  await send('总结今日任务');
  await send('创建一个测试任务');
  assert.equal(env.channel.sent.length, 0);
  assert.match(JSON.stringify(cards), /今日完成 1/);
  assert.ok(cards.every(card => card.header.title.content.startsWith('任务助手')));
  assert.doesNotMatch(JSON.stringify(cards), /预估费用|本次费用|本轮执行/);
  await send('排查任务插件日志');
  assert.match(env.channel.sent[0].input.text, /跑完了/);
  ok = false;
  await send('总结今日任务');
  assert.match(env.channel.sent[1].input.text, /出错了/);
  ok = true;
  failUpdate = true;
  await send('总结今日任务');
  assert.equal(env.channel.sent[2].input.text, '今日完成 1');
  assert.match(env.channel.sent[3].input.text, /跑完了/);
  failUpdate = false;
  slow = true;
  await send('总结今日任务');
  assert.match(env.channel.sent[4].input.text, /跑完了/);
});

function pluginProfile(t, ids) {
  const rootDir = mkdtempSync(join(tmpdir(), 'lb-plugins-'));
  t.after(() => rmSync(rootDir, { recursive: true, force: true }));
  const stateDir = join(rootDir, 'state');
  const pluginsRoot = join(rootDir, 'plugins');
  const identity = { profile: 'test', appId: 'cli_test' };
  const bindingDir = join(rootDir, 'task-assistant', 'bindings');
  mkdirSync(bindingDir, { recursive: true });
  writeFileSync(join(bindingDir, 'groups.json'), JSON.stringify({ oc_g1: identity }));
  for (const id of ids) {
    const dir = join(stateDir, 'plugins', id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'config.json'), JSON.stringify({
      enabled: true, groups: { oc_g1: { enabled: true, text: '周五下午例会' } },
    }));
    if (id === 'missing') continue;
    const path = id === 'notice' ? '../docs/plugins/examples/notice' : `../plugins/${id}`;
    mkdirSync(join(pluginsRoot, id), { recursive: true });
    const url = new URL(`${path}/plugin.mjs`, import.meta.url).href;
    writeFileSync(join(pluginsRoot, id, 'plugin.mjs'), `export * from ${JSON.stringify(url)};`);
  }
  return { ...identity, rootDir, stateDir, pluginsRoot, log: SILENT_LOG };
}

for (const mode of ['停止本轮', 'HTTP 断线', '模型已退出', '整轮超时']) {
  test(`本机 Guard → 任务助手：${mode}后只记首笔结果，重放只补未发项`, async t => {
    const opts = pluginProfile(t, ['task-assistant']);
    const gate = deferred();
    const sent = [];
    const channel = { rawClient: { async request({ method, data }) {
      assert.equal(method, 'POST');
      sent.push(data.summary);
      await gate.promise;
      return { code: 0, data: { task: { guid: data.summary } } };
    } } };
    const registry = createPlugins({ ...opts, channel });
    await registry.start();
    let signal;
    const handle = registry.handleTool;
    registry.handleTool = (run, ...args) => {
      signal = run.signal;
      return handle(run, ...args);
    };
    const env = await setupBridge({
      pluginRegistry: registry, runTaskFactory: gatedRunTaskFactory,
      maxTurnMinutes: mode === '整轮超时' ? 0.01 : 0,
    });
    const guard = await startGuardServer({ approvals: env.approvals, config: { larkCli: '/bin/false' },
      log: SILENT_LOG, pluginRegistry: registry });
    try {
      env.channel.handlers.message(groupMsg());
      await waitFor(() => env.calls.length === 1);
      const token = env.calls[0].guard.token;
      const run = env.approvals.getRun(token);
      const args = { items: ['first', 'second'].map(summary => ({
        summary, assignee: '我', due: '2027-02-01T12:00:00+08:00',
      })) };
      const client = new AbortController();
      const pending = fetch(guard.url + '/plugin/tool', {
        method: 'POST', signal: client.signal, headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ token, tool: 'task_create', args }),
      }).then(res => res.json(), err => err.name);
      await waitFor(() => sent.length === 1);
      if (mode === 'HTTP 断线') client.abort();
      else if (mode === '停止本轮') run.requestStop();
      else if (mode === '模型已退出') env.releases[0]();
      await waitFor(() => signal.aborted);
      assert.equal(run.pluginSignal.aborted, mode !== 'HTTP 断线');
      gate.resolve();
      const response = await pending;
      if (mode === 'HTTP 断线') assert.equal(response, 'AbortError');
      else assert.equal(response.result.items[1].status, 'ready');
      const plan = () => JSON.parse(readFileSync(join(opts.stateDir, 'plugins/task-assistant/state.json')))
        .chats.oc_g1.plans.om_group_1.items;
      await waitFor(() => plan()[0].status === 'succeeded');
      assert.deepEqual(plan().map(item => item.status), ['succeeded', 'ready']);
      assert.deepEqual(sent, ['first']);
      assert.equal((await handle(run.pluginContext, 'task_create', args)).ok, true);
      assert.deepEqual(sent, ['first', 'second']);
    } finally {
      gate.resolve();
      for (const release of env.releases) release();
      await guard.close();
      await registry.stop();
      env.cleanup();
    }
  });
}

test('示例插件与任务助手共存，直调不进入模型，切换业务、冲突和撤权均隔离', async t => {
  const opts = pluginProfile(t, ['task-assistant', 'notice']);
  const registry = createPlugins({ ...opts, policies: { 'task-assistant': taskRoute, notice } });
  await registry.start();
  t.after(() => registry.stop());
  assert.deepEqual(registry.healthIssues('ou_owner'), []);
  const env = await setupBridge({ pluginRegistry: registry });
  t.after(env.cleanup);
  const results = [];
  const handle = registry.handleTool;
  registry.handleTool = async (...args) => {
    const result = await handle(...args);
    results.push(result.text);
    return result;
  };
  let count = 0;
  async function send(content, senderId = 'ou_owner') {
    env.channel.handlers.message(groupMsg({ content, senderId, messageId: `om_route_${++count}` }));
    await env.channel.waitForStreams(count);
  }
  await send('帮我建任务');
  await send('解读群公告');
  await send('再简短些');
  await send('查看群公告');
  await send('解读群公告里的任务');
  await send('查看群公告', 'ou_guest');
  assert.deepEqual(results, ['周五下午例会']);
  assert.equal(env.calls.length, 3);
  assert.equal(env.calls[1].sessionId, undefined);
  assert.equal(env.calls[2].sessionId, 'sid-2');
  assert.deepEqual(JSON.parse(env.calls[1].runEnv.LARK_BRIDGE_PLUGIN_TOOLS).map(t => t.name), ['notice_read']);
  await send('普通消息');
  assert.equal(env.calls[3].sessionId, undefined);
  assert.equal(env.calls[3].runEnv.LARK_BRIDGE_PLUGIN_TOOLS, '[]');
  await registry.stop();
  await send('解读群公告');
  assert.equal(env.calls.length, 4);
});

test('受限策略在入口缺失、加载失败或配置损坏时仍阻止普通模型接管', async t => {
  const opts = pluginProfile(t, ['missing', 'broken', 'invalid']);
  writeFileSync(join(opts.stateDir, 'plugins/invalid/config.json'), '{');
  const policies = Object.fromEntries(['missing', 'broken', 'invalid'].map(id =>
    [id, { ...notice, match: run => run.text === id ? { tools: ['notice_read'] } : null }]));
  const pluginRegistry = createPlugins({ ...opts, policies });
  await pluginRegistry.start();
  t.after(() => pluginRegistry.stop());
  const issues = pluginRegistry.healthIssues('ou_owner');
  assert.ok(issues.some(issue => issue.includes('missing 缺少入口')));
  assert.ok(issues.some(issue => issue.includes('broken 启动失败')));
  assert.ok(issues.some(issue => issue.includes('invalid 配置异常')));
  const env = await setupBridge({ pluginRegistry });
  t.after(env.cleanup);
  let count = 0;
  for (const content of ['missing', 'broken', 'invalid', '普通消息']) {
    env.channel.handlers.message(groupMsg({ content, messageId: `om_fail_${++count}` }));
    await env.channel.waitForStreams(count);
  }
  assert.equal(env.calls.length, 1);
  assert.notEqual(env.calls[0].runEnv.LARK_BRIDGE_TASK_ONLY, '1');
});

test('旧版任务追问保留工具限制，缺失插件标识时新建模型会话', async t => {
  const opts = pluginProfile(t, ['task-assistant']);
  const pluginRegistry = createPlugins(opts);
  await pluginRegistry.start();
  t.after(() => pluginRegistry.stop());
  const env = await setupBridge({ pluginRegistry });
  t.after(env.cleanup);
  env.store.patch('oc_g1:om_root_1', { taskOnly: true, sessionId: 'legacy', agentType: 'dsh' });
  env.channel.handlers.message(groupMsg({ content: '第一条已完成' }));
  await env.channel.waitForStreams();
  assert.equal(env.calls[0].runEnv.LARK_BRIDGE_TASK_ONLY, '1');
  assert.equal(env.calls[0].sessionId, undefined);
  assert.equal(env.store.get('oc_g1:om_root_1').pluginId, 'task-assistant');
});

test('受限策略异常、返回非法工具范围或绑定失效时拒绝执行并可自检', async t => {
  const opts = pluginProfile(t, ['notice', 'task-assistant']);
  writeFileSync(join(opts.rootDir, 'task-assistant/bindings/groups.json'), '{}');
  const invalid = { ...notice, match(run) {
    if (run.text === taskRoute.probe.text) return null;
    if (run.text === 'bad') return { tools: 'notice_read' };
    throw new Error('PRIVATE_EXAMPLE');
  } };
  const registry = createPlugins({ ...opts, policies: { notice: invalid, 'task-assistant': taskRoute } });
  await registry.start();
  t.after(() => registry.stop());
  for (const text of ['bad', 'throw']) {
    const route = registry.routeForRun({ chatId: 'oc_g1', text });
    assert.deepEqual(route.tools, []);
    assert.equal(route.id, '');
  }
  const issues = registry.healthIssues('ou_owner');
  assert.ok(issues.some(issue => issue.includes('任务助手')));
  assert.ok(issues.some(issue => issue.includes('群公告')));
  assert.doesNotMatch(JSON.stringify(issues), /PRIVATE_EXAMPLE/);
});

test('普通轮创建回执在插件重启后可从新话题查到，访客、错群和未核验任务不可见', async t => {
  const opts = pluginProfile(t, ['task-assistant']);
  const identity = { profile: opts.profile, appId: opts.appId };
  writeFileSync(join(opts.rootDir, 'task-assistant/bindings/groups.json'), JSON.stringify({ oc_g1: identity, oc_g2: identity }));
  const context = { ...opts, stateDir: join(opts.stateDir, 'plugins/task-assistant'), channel: {},
    config: { groups: { oc_g1: { enabled: true, memberAccess: true }, oc_g2: { enabled: true } } } };
  const guid = '12345678-1111-2222-3333-000000000001';
  const other = guid.slice(0, -1) + '2';
  const link = id => `[报表](https://applink.feishu.cn/client/todo/detail?guid=${id})`;
  let now, title = '报表', denied = false;
  const calls = [];
  const cli = async (_, args) => {
    calls.push(args[0]);
    if (denied) return { code: 1 };
    const id = JSON.parse(args[args.indexOf('--params') + 1]).task_guid;
    const data = id ? { task: { guid: id, summary: title, created_at: String(id === guid ? now : 1),
      creator: { type: 'user', id: 'ou_cli' }, members: [{ type: 'user', role: 'assignee', id: 'ou_cli' }],
      status: 'todo', completed_at: '0', due: { timestamp: String(now + 3600000) } } } : {
      items: [{ message_id: 'om_group_1', chat_id: 'oc_g1', root_id: 'om_root_1', sender: { sender_type: 'user', id: 'ou_cli' } }] };
    return { code: 0, json: { ok: true, data } };
  };
  const indexed = deferred();
  const registry = createPluginRegistry({ entries: [{ id: 'task-assistant', enabled: true, load: () => taskPlugin(context, cli) },
    { id: 'broken', enabled: true, load: () => ({ onOwnerReply() { throw new Error('isolated'); } }) }],
    restricted: new Set(['task-assistant']) });
  await registry.start();
  t.after(() => registry.stop());
  const observe = registry.onOwnerReply;
  registry.onOwnerReply = (...args) => observe(...args).finally(indexed.resolve);
  const env = await setupBridge({ pluginRegistry: registry, runTaskFactory: () => ({ onEvent }) => ({
    stop() {}, done: Promise.resolve().then(() => {
      now = Date.now();
      onEvent({ type: 'final', reason: { kind: 'completed' }, text: `已创建 ${link(guid)} ${link(other)}` });
      return { code: 0 };
    }),
  }) });
  t.after(env.cleanup);
  env.channel.handlers.message(groupMsg({ content: '安排一下' }));
  await env.channel.waitForStreams();
  await indexed.promise;
  await registry.stop();
  assert.deepEqual(calls, ['api', 'task', 'task']);
  title = '改名后的报表';
  const plugin = taskPlugin(context, cli);
  t.after(() => plugin.stop());
  const run = { source: 'user', role: 'owner', chatType: 'group', pluginId: 'task-assistant', chatId: 'oc_g1',
    messageId: 'om_new', rootId: 'om_new', senderId: 'ou_owner', text: '查刚才建的任务' };
  const query = (patch = {}) => plugin.handleTool({ ...run, ...patch }, 'task_query', {});
  calls.length = 0;
  assert.deepEqual((await query()).tasks.map(task => task.summary), [title]);
  assert.deepEqual(calls, ['task']);
  assert.match((await plugin.handleTool({ ...run, text: '总结我的任务' }, 'task_summary', {})).text, /改名后的报表/);
  calls.length = 0;
  assert.deepEqual((await query({ chatId: 'oc_g2' })).tasks, []);
  assert.deepEqual((await query({ senderId: 'ou_different' })).tasks, []);
  for (const changed of [{ ...identity, profile: 'profile-b' }, { ...identity, appId: 'cli_b' }]) {
    writeFileSync(join(opts.rootDir, 'task-assistant/bindings/groups.json'), JSON.stringify({ oc_g1: changed }));
    const rebound = taskPlugin({ ...context, ...changed }, cli);
    assert.deepEqual((await rebound.handleTool(run, 'task_query', {})).tasks, []);
    await rebound.stop();
    assert.equal((await query()).code, 'disabled');
  }
  writeFileSync(join(opts.rootDir, 'task-assistant/bindings/groups.json'), JSON.stringify({ oc_g1: identity }));
  const guest = { ...run, role: 'guest', guestAccessCheck: () => true };
  assert.deepEqual((await plugin.handleTool(guest, 'task_assigned_query', {})).tasks, []);
  assert.deepEqual(calls, []);
  denied = true;
  assert.equal((await query()).ok, false);
  const summary = await plugin.handleTool({ ...run, text: '总结我的任务' }, 'task_summary', {});
  assert.equal(summary.partial, true);
  assert.doesNotMatch(summary.text, /今日新增 0/);
});
