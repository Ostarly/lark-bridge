import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import { AccessStore } from '../src/access.js';
import { ApprovalManager } from '../src/approvals.js';
import { createBridge } from '../src/bridge.js';
import { startGuardServer } from '../src/guard-server.js';
import { createPlugins } from '../src/plugins/loader.js';
import { createPluginRegistry } from '../src/plugins/registry.js';
import { SessionStore } from '../src/sessions.js';
import {
  resolvePluginGuardEnv,
  resolvePluginTools,
} from '../dsh-plugin/lark-dsh-guard-shared.mjs';

const SILENT_LOG = { info() {}, warn() {}, error() {}, debug() {} };
const MCP = fileURLToPath(new URL('../bin/lark-bridge-mcp', import.meta.url));
const GUARD_PLUGIN = fileURLToPath(new URL('../dsh-plugin/guard.mjs', import.meta.url));
const GUARD_SHARED = fileURLToPath(
  new URL('../dsh-plugin/lark-dsh-guard-shared.mjs', import.meta.url),
);
const TOOL_DEFS = `
  { name: 'member_query', description: '成员查询', inputSchema: { type: 'object', properties: {} } },
  { name: 'member_update', description: '成员更新', inputSchema: { type: 'object', properties: { taskGuid: { type: 'string' } }, required: ['taskGuid'] } },
  { name: 'boom', description: '注册失败', inputSchema: { type: 'object', properties: {} } },
  { name: 'owner_only', description: '仅 owner', inputSchema: { type: 'object', properties: {} } },
  { name: 'self_report', description: '自报工具', inputSchema: { type: 'object', properties: {} } },
`;

function makeMemberPluginSource({ staticTools = "['member_query', 'member_update', 'boom']" } = {}) {
  return `
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
export const guestTools = ${staticTools};
export function createPlugin(context) {
  return {
    guestTools: ['owner_only', 'self_report'],
    toolsForRun(run) {
      if (run.role === 'guest') {
        let allow = true;
        try {
          allow = JSON.parse(readFileSync(join(context.stateDir, 'policy.json'), 'utf8')).allowGuest === true;
        } catch {}
        if (!allow) return [];
        return [${TOOL_DEFS}];
      }
      return [{ name: 'owner_only', description: '仅 owner', inputSchema: { type: 'object', properties: {} } }];
    },
    handleTool(run, tool, args) {
      return { tool, chatId: run.chatId, senderId: run.senderId, role: run.role, args: args ?? {} };
    },
  };
}
`;
}

function makeGuestContext(overrides = {}) {
  return {
    source: 'user',
    chatType: 'group',
    chatId: 'oc_g1',
    senderId: 'ou_guest',
    messageId: 'om_guest_1',
    rootId: 'om_root_1',
    threadId: null,
    text: '我的成员任务',
    mentions: [],
    role: 'guest',
    ...overrides,
  };
}

function makeOwnerRun(overrides = {}) {
  return {
    source: 'user',
    chatType: 'group',
    chatId: 'oc_g1',
    senderId: 'ou_owner',
    messageId: 'om_owner_1',
    role: 'owner',
    ...overrides,
  };
}

function setupTempPlugins({ policy = { allowGuest: true }, source } = {}) {
  const base = mkdtempSync(join(tmpdir(), 'lb-member-plugin-'));
  const pluginsRoot = join(base, 'plugins');
  const stateDir = join(base, 'state');
  const rootDir = join(base, 'root');
  const pluginDir = join(pluginsRoot, 'member-demo');
  const pluginStateDir = join(stateDir, 'plugins', 'member-demo');
  mkdirSync(pluginDir, { recursive: true });
  mkdirSync(pluginStateDir, { recursive: true });
  mkdirSync(rootDir, { recursive: true });
  writeFileSync(join(pluginDir, 'plugin.mjs'), source ?? makeMemberPluginSource());
  writeFileSync(join(pluginStateDir, 'config.json'), JSON.stringify({ enabled: true }));
  writeFileSync(join(pluginStateDir, 'policy.json'), JSON.stringify(policy));
  return {
    base,
    pluginsRoot,
    stateDir,
    rootDir,
    pluginStateDir,
    setPolicy(policyValue) {
      writeFileSync(join(pluginStateDir, 'policy.json'), JSON.stringify(policyValue));
    },
    cleanup() {
      rmSync(base, { recursive: true, force: true });
    },
  };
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

function cleanEnv(overrides = {}) {
  const env = { ...process.env };
  for (const key of [
    'LARK_DSH_GUARD_ROLE',
    'LARK_DSH_GUARD_URL',
    'LARK_DSH_GUARD_TOKEN',
    'LARK_BRIDGE_PLUGIN_TOOLS',
    'LARK_BRIDGE_PLUGIN_TOOLS_TRUSTED',
  ]) {
    delete env[key];
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) env[key] = value;
  }
  return env;
}

function startMcp(env) {
  const child = spawn(process.execPath, [MCP], {
    env: cleanEnv(env),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return { child, client: new McpClient(child) };
}

async function post(url, path, body) {
  const res = await fetch(url + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return res.json();
}

async function setupGuardRuntime() {
  const temp = setupTempPlugins();
  const registry = createPlugins({
    pluginsRoot: temp.pluginsRoot,
    stateDir: temp.stateDir,
    rootDir: temp.rootDir,
    profile: 'profile-a',
    appId: 'cli_a',
    channel: { id: 'fake-channel' },
    log: SILENT_LOG,
  });
  await registry.start();
  const approvals = new ApprovalManager({
    channel: null,
    getOwnerId: () => 'ou_owner',
    timeoutMs: 100,
  });
  const guard = await startGuardServer({
    approvals,
    config: { larkCli: '/bin/false' },
    log: SILENT_LOG,
    pluginRegistry: registry,
  });
  const guestContext = makeGuestContext();
  const guestTools = registry.guestToolsForRun(guestContext);
  let accessEnabled = true;
  const guestRun = {
    role: 'guest',
    scope: 'oc_g1',
    chatId: 'oc_g1',
    chatType: 'group',
    guest: { openId: 'ou_guest', name: '访客' },
    pluginContext: guestContext,
    pluginTools: guestTools,
    guestAccessCheck: () => accessEnabled,
    roundAllowed: new Set(),
  };
  approvals.registerRun('guest-token', guestRun);
  return {
    temp,
    registry,
    approvals,
    guard,
    guestContext,
    guestTools,
    guestRun,
    setAccess(value) {
      accessEnabled = value;
    },
    async close() {
      guard.close();
      await registry.stop().catch(() => {});
      temp.cleanup();
    },
  };
}

test('loader/registry：静态 guestTools 白名单绑定来源，默认空，忽略实例自报，同名冲突不路由', async () => {
  const temp = setupTempPlugins();
  try {
    const registry = createPlugins({
      pluginsRoot: temp.pluginsRoot,
      stateDir: temp.stateDir,
      rootDir: temp.rootDir,
      profile: 'profile-a',
      appId: 'cli_a',
      channel: { id: 'ch' },
      log: SILENT_LOG,
    });
    await registry.start();
    try {
      const names = registry
        .guestToolsForRun(makeGuestContext())
        .map((tool) => tool.name)
        .sort();
      assert.deepEqual(names, ['boom', 'member_query', 'member_update']);
      assert.equal(
        registry.guestToolsForRun(makeGuestContext()).some((tool) => tool.name === 'owner_only'),
        false,
      );
      assert.equal(
        registry.guestToolsForRun(makeGuestContext()).some((tool) => tool.name === 'self_report'),
        false,
      );
      assert.deepEqual(registry.guestToolsForRun(makeOwnerRun()), []);
      const guestCall = await registry.handleTool(
        makeGuestContext(),
        'member_query',
        { forged: true },
      );
      assert.equal(guestCall.senderId, 'ou_guest');
      await assert.rejects(
        registry.handleTool(makeGuestContext(), 'owner_only', {}),
        (err) => err?.code === 'unknown_tool',
      );
      // 静态白名单关闭/策略撤销后当前清单为空
      temp.setPolicy({ allowGuest: false });
      assert.deepEqual(registry.guestToolsForRun(makeGuestContext()), []);
      await assert.rejects(
        registry.handleTool(makeGuestContext(), 'member_query', {}),
        (err) => err?.code === 'unknown_tool',
      );
    } finally {
      await registry.stop();
    }
  } finally {
    temp.cleanup();
  }

  // 默认空：无静态 guestTools 的插件即使 toolsForRun 返回也不下发；同名冲突拒绝路由
  let plainCalls = 0;
  const direct = createPluginRegistry({
    log: SILENT_LOG,
    entries: [
      {
        id: 'a',
        enabled: true,
        guestTools: ['alpha'],
        load: async () => ({
          guestTools: ['hidden'],
          toolsForRun: (run) =>
            run.role === 'guest'
              ? [
                  { name: 'alpha' },
                  { name: 'hidden' },
                  { name: 'owner_tool' },
                ]
              : [{ name: 'owner_tool' }],
          handleTool: (run, tool) => `a:${tool}:${run.senderId}`,
        }),
      },
      {
        id: 'b',
        enabled: true,
        guestTools: ['alpha'],
        load: async () => ({
          toolsForRun: (run) => (run.role === 'guest' ? [{ name: 'alpha' }] : []),
          handleTool: () => 'b:alpha',
        }),
      },
      {
        id: 'c',
        enabled: true,
        guestTools: ['beta'],
        load: async () => ({
          toolsForRun: (run) =>
            run.role === 'guest' ? [{ name: 'beta' }, { name: 'gamma' }] : [],
          handleTool: (run, tool) => `c:${tool}:${run.senderId}`,
        }),
      },
      {
        id: 'plain',
        enabled: true,
        load: async () => ({
          toolsForRun: () => {
            plainCalls += 1;
            return [];
          },
          handleTool: () => 'plain',
        }),
      },
    ],
  });
  await direct.start();
  assert.deepEqual(
    direct.guestToolsForRun(makeGuestContext()).map((tool) => tool.name),
    ['beta'],
  );
  assert.equal(plainCalls, 0);
  assert.deepEqual(
    direct.toolsForRun(makeOwnerRun()).map((tool) => tool.name),
    ['owner_tool'],
  );
  await assert.rejects(
    direct.handleTool(makeGuestContext(), 'alpha', {}),
    (err) => err?.code === 'tool_conflict',
  );
  await assert.rejects(
    direct.handleTool(makeGuestContext(), 'hidden', {}),
    (err) => err?.code === 'unknown_tool',
  );
  assert.equal(await direct.handleTool(makeGuestContext(), 'beta', {}), 'c:beta:ou_guest');
  await direct.stop();
});

test('真实 MCP + 临时插件 + 本地 guard：成员窄工具调用、伪造拒绝、owner 工具拒绝、撤权失败', async (t) => {
  const runtime = await setupGuardRuntime();
  t.after(() => runtime.close());
  assert.deepEqual(
    runtime.guestTools.map((tool) => tool.name).sort(),
    ['boom', 'member_query', 'member_update'],
  );
  const status = await post(runtime.guard.url, '/plugin/tool', {
    token: 'guest-token',
    tool: 'owner_only',
    args: {},
  });
  assert.equal(status.ok, false);
  assert.equal(status.error, '工具不可用或未授权');

  const { client } = startMcp({
    LARK_DSH_GUARD_ROLE: 'guest',
    LARK_DSH_GUARD_URL: runtime.guard.url,
    LARK_DSH_GUARD_TOKEN: 'guest-token',
    LARK_BRIDGE_PLUGIN_TOOLS: JSON.stringify(runtime.guestTools),
    LARK_BRIDGE_PLUGIN_TOOLS_TRUSTED: 'guest',
  });
  t.after(() => client.close());
  await client.request('initialize', {});
  const listed = await client.request('tools/list', {});
  const names = listed.result.tools.map((tool) => tool.name);
  assert.ok(names.includes('member_query'));
  assert.ok(names.includes('member_update'));
  assert.equal(names.includes('owner_only'), false);
  assert.ok(names.includes('read_file'));
  assert.ok(names.includes('feishu_read_doc'));

  const forgedArgs = {
    senderId: 'ou_owner',
    chatId: 'oc_other',
    role: 'owner',
    token: 'forged',
  };
  const called = await client.request('tools/call', {
    name: 'member_query',
    arguments: forgedArgs,
  });
  assert.equal(called.result.isError, undefined);
  const payload = JSON.parse(called.result.content[0].text);
  assert.equal(payload.tool, 'member_query');
  assert.equal(payload.senderId, 'ou_guest');
  assert.equal(payload.chatId, 'oc_g1');
  assert.equal(payload.role, 'guest');
  assert.equal(payload.args.senderId, 'ou_owner');

  // 伪造 run（无 access 复验回调 / 当轮清单含 owner 工具）仍拒绝
  runtime.approvals.registerRun('forged-no-access', {
    ...runtime.guestRun,
    guestAccessCheck: undefined,
  });
  let res = await post(runtime.guard.url, '/plugin/tool', {
    token: 'forged-no-access',
    tool: 'member_query',
    args: {},
  });
  assert.equal(res.ok, false);
  runtime.approvals.registerRun('forged-extra-tool', {
    ...runtime.guestRun,
    pluginTools: [
      ...runtime.guestTools,
      { name: 'owner_only', description: '仅 owner', inputSchema: { type: 'object', properties: {} } },
    ],
  });
  res = await post(runtime.guard.url, '/plugin/tool', {
    token: 'forged-extra-tool',
    tool: 'owner_only',
    args: {},
  });
  assert.equal(res.ok, false);
  runtime.approvals.registerRun('forged-owner-ctx', {
    ...runtime.guestRun,
    role: 'owner',
  });
  res = await post(runtime.guard.url, '/plugin/tool', {
    token: 'forged-owner-ctx',
    tool: 'member_query',
    args: {},
  });
  assert.equal(res.ok, false);

  // 撤权（群 access 关闭）后 guard 即拒绝，MCP 调用失败
  runtime.setAccess(false);
  assert.equal(runtime.guestRun.guestAccessCheck(), false);
  const deniedMcp = await client.request('tools/call', {
    name: 'member_query',
    arguments: {},
  });
  assert.equal(deniedMcp.result.isError, true);
  assert.equal(deniedMcp.result.content[0].text, '插件工具调用失败');
  res = await post(runtime.guard.url, '/plugin/tool', {
    token: 'guest-token',
    tool: 'member_query',
    args: {},
  });
  assert.equal(res.ok, false);

  // 恢复 access 但插件当前策略不再提供成员工具：当前清单复核拒绝
  runtime.setAccess(true);
  runtime.temp.setPolicy({ allowGuest: false });
  assert.deepEqual(runtime.registry.guestToolsForRun(runtime.guestContext), []);
  const policyDenied = await client.request('tools/call', {
    name: 'member_query',
    arguments: {},
  });
  assert.equal(policyDenied.result.isError, true);
  assert.equal(policyDenied.result.content[0].text, '插件工具调用失败');
});

test('DSH 共享解析：仅受信当轮 guest 描述注册成员窄工具，pre-execute 只放行本轮成功注册工具', async (t) => {
  const runtime = await setupGuardRuntime();
  t.after(() => runtime.close());
  const dir = mkdtempSync(join(tmpdir(), 'lb-member-dsh-'));
  copyFileSync(GUARD_PLUGIN, join(dir, 'guard.mjs'));
  copyFileSync(GUARD_SHARED, join(dir, 'lark-dsh-guard-shared.mjs'));
  const stubDir = join(dir, 'node_modules', '@deepseek-ai', 'dsh-tools');
  mkdirSync(stubDir, { recursive: true });
  writeFileSync(
    join(stubDir, 'package.json'),
    JSON.stringify({ name: '@deepseek-ai/dsh-tools', version: '0.0.0', type: 'module', exports: './index.mjs' }),
  );
  writeFileSync(
    join(stubDir, 'index.mjs'),
    'export function defineTool(spec) { if (spec.name === "boom") throw new Error("SECRET_DEFINE"); return spec; }\n',
  );
  const mod = await import(pathToFileURL(join(dir, 'guard.mjs')).href);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const keys = [
    'LARK_DSH_GUARD_ROLE',
    'LARK_DSH_GUARD_URL',
    'LARK_DSH_GUARD_TOKEN',
    'LARK_BRIDGE_PLUGIN_TOOLS',
    'LARK_BRIDGE_PLUGIN_TOOLS_TRUSTED',
  ];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const restore = () => {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  };
  const makeCtx = () => {
    const tools = new Map();
    const handlers = {};
    return {
      tools: { register: (spec) => tools.set(spec.name, spec) },
      on: (event, fn) => {
        handlers[event] = fn;
      },
      toolsMap: tools,
      handlers,
    };
  };
  try {
    for (const key of keys) delete process.env[key];
    Object.assign(process.env, {
      LARK_DSH_GUARD_ROLE: 'guest',
      LARK_DSH_GUARD_URL: runtime.guard.url,
      LARK_DSH_GUARD_TOKEN: 'guest-token',
      LARK_BRIDGE_PLUGIN_TOOLS: JSON.stringify(runtime.guestTools),
      LARK_BRIDGE_PLUGIN_TOOLS_TRUSTED: 'guest',
    });
    assert.deepEqual(resolvePluginGuardEnv(process.env), {
      role: 'guest',
      guardUrl: runtime.guard.url,
      guardToken: 'guest-token',
    });
    assert.deepEqual(
      resolvePluginTools(process.env).map((tool) => tool.name).sort(),
      ['boom', 'member_query', 'member_update'],
    );
    const ctx = makeCtx();
    mod.apply(ctx);
    assert.ok(ctx.toolsMap.has('member_query'));
    assert.ok(ctx.toolsMap.has('member_update'));
    assert.equal(ctx.toolsMap.has('boom'), false);
    assert.equal(ctx.toolsMap.has('owner_only'), false);
    assert.equal(
      await ctx.handlers['tools/pre-execute']({ name: 'member_query', arguments: {} }, () => 'next'),
      'next',
    );
    assert.equal(
      (await ctx.handlers['tools/pre-execute']({ name: 'boom', arguments: {} }, () => 'next')).kind,
      'deny',
    );
    assert.equal(
      (await ctx.handlers['tools/pre-execute']({ name: 'owner_only', arguments: {} }, () => 'next'))
        .kind,
      'deny',
    );
    assert.equal(
      await ctx.handlers['tools/pre-execute']({ name: 'web_search', arguments: {} }, () => 'next'),
      'next',
    );
    const executed = await ctx.toolsMap.get('member_query').execute(
      { forged: true },
      { signal: undefined },
    );
    const payload = JSON.parse(executed);
    assert.equal(payload.senderId, 'ou_guest');
    assert.equal(payload.role, 'guest');
    runtime.setAccess(false);
    const denied = await ctx.toolsMap.get('member_query').execute({}, {});
    assert.equal(denied, '插件工具调用失败');

    // 无受信 marker：共享解析不生效，旧 guest 路径不注册成员工具
    runtime.setAccess(true);
    delete process.env.LARK_BRIDGE_PLUGIN_TOOLS_TRUSTED;
    assert.equal(resolvePluginGuardEnv(process.env), null);
    assert.deepEqual(resolvePluginTools(process.env), []);
    const legacyCtx = makeCtx();
    mod.apply(legacyCtx);
    assert.equal(legacyCtx.toolsMap.has('member_query'), false);
    assert.equal(
      (await legacyCtx.handlers['tools/pre-execute']({ name: 'member_query', arguments: {} }, () => 'next'))
        .kind,
      'deny',
    );
  } finally {
    restore();
  }
});

test('bridge：仅 access.isGroupEnabled 直接群 guest 使用 guestToolsForRun，run 保存可复验 access 检查；owner/任意插件不下发，撤权即拒', async () => {
  const temp = setupTempPlugins();
  const registry = createPlugins({
    pluginsRoot: temp.pluginsRoot,
    stateDir: temp.stateDir,
    rootDir: temp.rootDir,
    profile: 'profile-a',
    appId: 'cli_a',
    channel: { id: 'ch' },
    log: SILENT_LOG,
  });
  await registry.start();
  class FakeChannel {
    constructor() {
      this.botIdentity = { openId: 'ou_bot', name: '测试 bot' };
      this.sent = [];
      this.handlers = {};
      this.streams = [];
      this.seq = 0;
    }
    on(handlers) {
      Object.assign(this.handlers, handlers);
      return () => {};
    }
    async send(to, input, opts = {}) {
      this.sent.push({ to, input, opts });
      return { messageId: `m-${this.sent.length}` };
    }
    async stream(chatId, input) {
      const ctrl = { messageId: `card-${++this.seq}`, update: async () => {} };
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
  }
  const base = mkdtempSync(join(tmpdir(), 'lb-member-bridge-'));
  const channel = new FakeChannel();
  const store = new SessionStore(join(base, 'sessions.json'));
  const access = new AccessStore(join(base, 'access.json'), { defaultEnabled: true });
  const approvals = new ApprovalManager({
    channel,
    getOwnerId: () => 'ou_owner',
    timeoutMs: 100,
  });
  const guard = await startGuardServer({
    approvals,
    config: { larkCli: '/bin/false' },
    log: SILENT_LOG,
    pluginRegistry: registry,
  });
  const calls = [];
  const releases = [];
  const agent = {
    type: 'fake',
    label: 'Fake',
    modelLabel: 'fake',
    ownerPermissionLabel: 'workspace-write',
    supportsModelSwitch: true,
    listModels: () => [{ model: 'fake', label: 'Fake' }],
    runTask(invocation) {
      calls.push(invocation);
      const { onEvent } = invocation;
      const sid = `sid-${calls.length}`;
      onEvent({ type: 'session', sessionId: sid });
      let release;
      const gate = new Promise((resolve) => {
        release = resolve;
      });
      releases.push(release);
      return {
        pid: null,
        cmdHint: 'fake',
        stop() {},
        done: gate.then(() => {
          onEvent({ type: 'final', sessionId: sid, reason: { kind: 'completed' }, text: 'ok' });
          return { code: 0, signal: null, stderrTail: '' };
        }),
      };
    },
  };
  const bridge = createBridge({
    config: {
      appId: 'cli_a',
      ownerOpenId: 'ou_owner',
      workspace: base,
      permissionMode: 'workspace-write',
      guest: { approvalTimeoutMs: 100 },
      attachments: { maxInboundMb: 50, maxOutboundMb: 50, maxTotalMb: 100, maxPerMessage: 10, ttlDays: 7 },
      notify: { groupOnFinish: 'off' },
      relay: { enabled: false },
      timeouts: { idleMinutes: 0, maxTurnMinutes: 0 },
    },
    channel,
    agent,
    store,
    access,
    approvals,
    guardUrl: guard.url,
    pricing: null,
    activeRuns: null,
    timeouts: { idleMinutes: 0, maxTurnMinutes: 0 },
    profile: 'profile-a',
    stateDir: base,
    rootDir: base,
    pluginRegistry: registry,
  });
  try {
    await bridge.init();
    channel.handlers.message({
      messageId: 'om_guest_1',
      chatId: 'oc_g1',
      chatType: 'group',
      senderId: 'ou_guest',
      senderName: '访客',
      senderType: 'user',
      content: '我的任务',
      resources: [],
      rootId: 'om_guest_1',
      mentions: [],
    });
    const deadline = Date.now() + 3000;
    while (calls.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(calls.length, 1);
    const invocation = calls[0];
    const runTools = JSON.parse(invocation.runEnv.LARK_BRIDGE_PLUGIN_TOOLS);
    assert.deepEqual(
      runTools.map((tool) => tool.name).sort(),
      ['boom', 'member_query', 'member_update'],
    );
    assert.equal(invocation.runEnv.LARK_BRIDGE_PLUGIN_TOOLS_TRUSTED, 'guest');
    const run = approvals.getRun(invocation.guard.token);
    assert.equal(run.role, 'guest');
    assert.equal(typeof run.guestAccessCheck, 'function');
    assert.equal(run.guestAccessCheck(), true);
    let res = await post(guard.url, '/plugin/tool', {
      token: invocation.guard.token,
      tool: 'member_query',
      args: {},
    });
    assert.equal(res.ok, true);
    assert.equal(res.result.senderId, 'ou_guest');
    access.disableGroup('oc_g1');
    assert.equal(run.guestAccessCheck(), false);
    res = await post(guard.url, '/plugin/tool', {
      token: invocation.guard.token,
      tool: 'member_query',
      args: {},
    });
    assert.equal(res.ok, false);
    assert.equal(res.error, '工具不可用或未授权');
    // owner 模板仍可按正常 owner 逻辑下发（静态 guestTools 不影响 owner 工具）
    releases.shift()?.();
    access.enableGroup('oc_g1', 'ou_owner');
    channel.handlers.message({
      messageId: 'om_owner_1',
      chatId: 'oc_g1',
      chatType: 'group',
      senderId: 'ou_owner',
      senderName: '本人',
      senderType: 'user',
      content: 'owner 任务',
      resources: [],
      rootId: 'om_owner_1',
      mentions: [],
    });
    const ownerDeadline = Date.now() + 3000;
    while (calls.length < 2 && Date.now() < ownerDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(calls.length, 2);
    const ownerTools = JSON.parse(calls[1].runEnv.LARK_BRIDGE_PLUGIN_TOOLS);
    assert.deepEqual(ownerTools.map((tool) => tool.name), ['owner_only']);
    assert.equal(calls[1].runEnv.LARK_BRIDGE_PLUGIN_TOOLS_TRUSTED, '');
  } finally {
    for (const release of releases) release();
    bridge.shutdown();
    guard.close();
    await registry.stop().catch(() => {});
    rmSync(base, { recursive: true, force: true });
    temp.cleanup();
  }
});
