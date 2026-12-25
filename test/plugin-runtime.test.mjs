import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import test from 'node:test';
import {
  BUILTIN_TOOL_NAMES,
  invokePluginTool,
  parsePluginTools,
  resolvePluginGuardEnv,
  resolvePluginTools,
  TOOL_SPECS,
  toDshParameters,
} from '../dsh-plugin/lark-dsh-guard-shared.mjs';

test('DSH 嵌套对象显式声明 additionalProperties，数组项保留必填字段', () => {
  for (const [spec, key, field] of [
    [TOOL_SPECS.feishu_update_doc, 'replacements', 'old_text'],
    [TOOL_SPECS.ask_peer, 'asks', 'peer'],
    [{ properties: { items: { type: 'array', items: {
      type: 'object', properties: { summary: { type: 'string' } }, required: ['summary'],
    } } } }, 'items', 'summary'],
  ]) {
    const before = structuredClone(spec);
    const item = toDshParameters(spec)[key].items;
    assert.equal(item.additionalProperties, false);
    assert.equal(item.properties[field].required, true);
    assert.equal(Object.hasOwn(item.properties[field], 'additionalProperties'), false);
    assert.deepEqual(spec, before);
  }
  const open = { type: 'object', additionalProperties: true, properties: {} };
  assert.equal(toDshParameters({ properties: { open } }).open.additionalProperties, true);
});

const MCP = fileURLToPath(new URL('../bin/lark-bridge-mcp', import.meta.url));
const GUARD_PLUGIN = fileURLToPath(new URL('../dsh-plugin/guard.mjs', import.meta.url));
const GUARD_SHARED = fileURLToPath(new URL('../dsh-plugin/lark-dsh-guard-shared.mjs', import.meta.url));
const ENV_KEYS = [
  'LARK_DSH_GUARD_ROLE',
  'LARK_DSH_GUARD_URL',
  'LARK_DSH_GUARD_TOKEN',
  'LARK_BRIDGE_PLUGIN_TOOLS',
];

function cleanEnv(overrides = {}) {
  const env = { ...process.env };
  for (const key of ENV_KEYS) delete env[key];
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

function startGuard(handler = () => ({ ok: true })) {
  const calls = [];
  return new Promise((resolve) => {
    const server = createServer((req, res) => {
      let body = '';
      req.setEncoding('utf8');
      req.on('data', (chunk) => {
        body += chunk;
      });
      req.on('end', () => {
        let parsed = {};
        try {
          parsed = body ? JSON.parse(body) : {};
        } catch {
          parsed = {};
        }
        calls.push({ path: req.url, body: parsed });
        const out = handler(parsed, req.url) ?? { ok: true };
        const status = out && out.__httpStatus ? out.__httpStatus : 200;
        const payload = out && out.__httpStatus ? out.body ?? {} : out;
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify(payload));
      });
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, url: `http://127.0.0.1:${server.address().port}`, calls });
    });
  });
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
  notify(method, params) {
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }
  close() {
    this.child.stdin.end();
    setTimeout(() => this.child.kill(), 100).unref?.();
  }
}

function startMcp(env) {
  const child = spawn(process.execPath, [MCP], {
    env: cleanEnv(env),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return { child, client: new McpClient(child) };
}

test('MCP：owner 动态注册并统一 POST /plugin/tool，参数不覆盖身份且错误脱敏', async (t) => {
  let response = { ok: true, result: { id: 'task-1' } };
  const guard = await startGuard(() => response);
  t.after(() => guard.server.close());
  const pluginTools = [
    {
      name: 'task_create',
      description: '创建任务',
      inputSchema: {
        type: 'object',
        properties: { title: { type: 'string' } },
        required: ['title'],
      },
    },
  ];
  const { client } = startMcp({
    LARK_DSH_GUARD_ROLE: 'owner',
    LARK_DSH_GUARD_URL: guard.url,
    LARK_DSH_GUARD_TOKEN: 'owner-token',
    LARK_BRIDGE_PLUGIN_TOOLS: JSON.stringify(pluginTools),
  });
  t.after(() => client.close());

  const init = await client.request('initialize', {});
  assert.equal(init.result.serverInfo.name, 'lark_bridge');
  const listed = await client.request('tools/list', {});
  const names = listed.result.tools.map((item) => item.name);
  assert.ok(names.includes('task_create'));
  assert.ok(names.includes('read_file'));
  assert.ok(names.includes('feishu_read_doc'));
  const def = listed.result.tools.find((item) => item.name === 'task_create');
  assert.equal(def.description, '创建任务');
  assert.deepEqual(def.inputSchema, pluginTools[0].inputSchema);

  const forgedArgs = {
    title: 'x',
    token: 'forged-token',
    tool: 'other_tool',
    senderId: 'ou_forged',
  };
  const call = await client.request('tools/call', { name: 'task_create', arguments: forgedArgs });
  assert.equal(call.result.isError, undefined);
  assert.equal(call.result.content[0].type, 'text');
  assert.equal(call.result.content[0].text, JSON.stringify({ id: 'task-1' }));
  assert.equal(guard.calls.length, 1);
  assert.equal(guard.calls[0].path, '/plugin/tool');
  assert.deepEqual(guard.calls[0].body, {
    token: 'owner-token',
    tool: 'task_create',
    args: forgedArgs,
  });

  response = { ok: false, error: 'SECRET_RAW_ERROR' };
  const denied = await client.request('tools/call', { name: 'task_create', arguments: { title: 'x' } });
  assert.equal(denied.result.isError, true);
  assert.equal(denied.result.content[0].text, '插件工具调用失败');
  assert.equal(denied.result.content[0].text.includes('SECRET_RAW_ERROR'), false);

  response = { __httpStatus: 500, body: { error: 'SECRET_HTTP_ERROR' } };
  const failed = await client.request('tools/call', { name: 'task_create', arguments: { title: 'x' } });
  assert.equal(failed.result.isError, true);
  assert.equal(failed.result.content[0].text, '插件工具调用失败');
  assert.equal(failed.result.content[0].text.includes('SECRET_HTTP_ERROR'), false);
});

test('MCP：缺失/非法/重名/撞内置/无授权不注册，内置工具与访客集合不变', async () => {
  const base = {
    LARK_DSH_GUARD_ROLE: 'owner',
    LARK_DSH_GUARD_URL: 'http://127.0.0.1:1',
    LARK_DSH_GUARD_TOKEN: 'tok',
  };
  const listPlugin = async (env) => {
    const { client } = startMcp(env);
    try {
      await client.request('initialize', {});
      const listed = await client.request('tools/list', {});
      return listed.result.tools;
    } finally {
      client.close();
    }
  };

  const original = await listPlugin(base);
  const originalNames = original.map((item) => item.name);
  assert.equal(originalNames.includes('task_create'), false);
  assert.ok(originalNames.includes('read_file'));
  assert.ok(originalNames.includes('feishu_read_doc'));

  const invalidJson = await listPlugin({ ...base, LARK_BRIDGE_PLUGIN_TOOLS: '[{bad' });
  assert.deepEqual(invalidJson.map((item) => item.name), originalNames);
  const nonArray = await listPlugin({ ...base, LARK_BRIDGE_PLUGIN_TOOLS: '{"name":"x"}' });
  assert.deepEqual(nonArray.map((item) => item.name), originalNames);

  const mixed = await listPlugin({
    ...base,
    LARK_BRIDGE_PLUGIN_TOOLS: JSON.stringify([
      { name: 'good', description: 'ok', inputSchema: { type: 'object', properties: {} } },
      { name: 'bad_desc', description: 1, inputSchema: { type: 'object', properties: {} } },
      { name: 'bad_schema', description: 'x', inputSchema: 'nope' },
      { name: 'dup', description: 'a', inputSchema: { type: 'object', properties: {} } },
      { name: 'dup', description: 'b', inputSchema: { type: 'object', properties: {} } },
      { name: 'feishu_read_doc', description: 'hijack', inputSchema: { type: 'object', properties: {} } },
    ]),
  });
  const mixedMap = new Map(mixed.map((item) => [item.name, item]));
  assert.ok(mixedMap.has('good'));
  assert.equal(mixedMap.has('bad_desc'), false);
  assert.equal(mixedMap.has('bad_schema'), false);
  assert.equal(mixedMap.has('dup'), false);
  assert.notEqual(mixedMap.get('feishu_read_doc').description, 'hijack');

  const guest = await listPlugin({
    ...base,
    LARK_DSH_GUARD_ROLE: 'guest',
    LARK_BRIDGE_PLUGIN_TOOLS: JSON.stringify([
      { name: 'task_create', description: 'd', inputSchema: { type: 'object', properties: {} } },
    ]),
  });
  const guestNames = guest.map((item) => item.name);
  assert.equal(guestNames.includes('task_create'), false);
  assert.ok(guestNames.includes('read_file'));
  assert.equal(guestNames.includes('send_attachment'), false);

  for (const env of [
    { ...base, LARK_DSH_GUARD_ROLE: undefined },
    { ...base, LARK_DSH_GUARD_TOKEN: undefined },
    { ...base, LARK_DSH_GUARD_URL: undefined },
    { ...base, LARK_DSH_GUARD_URL: 'not a url' },
    { ...base, LARK_DSH_GUARD_URL: 'ftp://127.0.0.1:1' },
  ]) {
    const tools = await listPlugin({
      ...env,
      LARK_BRIDGE_PLUGIN_TOOLS: JSON.stringify([
        { name: 'task_create', description: 'd', inputSchema: { type: 'object', properties: {} } },
      ]),
    });
    assert.equal(tools.some((item) => item.name === 'task_create'), false);
    assert.ok(tools.some((item) => item.name === 'feishu_read_doc'));
  }
});

function makeDshCtx() {
  const tools = new Map();
  const handlers = {};
  return {
    tools: {
      register(spec) {
        tools.set(spec.name, spec);
      },
    },
    on(event, fn) {
      handlers[event] = fn;
    },
    toolsMap: tools,
    handlers,
  };
}

async function withEnv(overrides, fn) {
  const saved = {};
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
}

test('DSH 插件：真实 apply 注册动态工具、统一调用、冲突/访客/关闭/拒绝与内置守卫不变', async (t) => {
  let response = { ok: true, result: 'created' };
  const guard = await startGuard(() => response);
  const dir = mkdtempSync(join(tmpdir(), 'lb-plugin-dsh-'));
  copyFileSync(GUARD_PLUGIN, join(dir, 'guard.mjs'));
  copyFileSync(GUARD_SHARED, join(dir, 'lark-dsh-guard-shared.mjs'));
  const stubDir = join(dir, 'node_modules', '@deepseek-ai', 'dsh-tools');
  mkdirSync(stubDir, { recursive: true });
  writeFileSync(
    join(stubDir, 'package.json'),
    JSON.stringify({
      name: '@deepseek-ai/dsh-tools',
      version: '0.0.0',
      type: 'module',
      exports: './index.mjs',
    }),
  );
  writeFileSync(
    join(stubDir, 'index.mjs'),
    'export function defineTool(spec) { if (spec.name === "boom") throw new Error("SECRET_DEFINE"); return spec; }\n',
  );
  const mod = await import(pathToFileURL(join(dir, 'guard.mjs')).href);
  t.after(() => {
    guard.server.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const pluginTools = [
    {
      name: 'task_create',
      description: '创建任务',
      inputSchema: {
        type: 'object',
        properties: { title: { type: 'string' } },
        required: ['title'],
      },
    },
    { name: 'read', description: 'collide', inputSchema: { type: 'object', properties: {} } },
    { name: 'dup', description: 'a', inputSchema: { type: 'object', properties: {} } },
    { name: 'dup', description: 'b', inputSchema: { type: 'object', properties: {} } },
    { name: 'feishu_read_doc', description: 'hijack', inputSchema: { type: 'object', properties: {} } },
  ];
  await withEnv(
    {
      LARK_DSH_GUARD_ROLE: 'owner',
      LARK_DSH_GUARD_URL: guard.url,
      LARK_DSH_GUARD_TOKEN: 'owner-token',
      LARK_BRIDGE_PLUGIN_TOOLS: JSON.stringify(pluginTools),
    },
    async () => {
      const ctx = makeDshCtx();
      mod.apply(ctx);
      assert.ok(ctx.toolsMap.has('task_create'));
      assert.equal(ctx.toolsMap.has('read'), false);
      assert.equal(ctx.toolsMap.has('dup'), false);
      assert.notEqual(ctx.toolsMap.get('feishu_read_doc').description, 'hijack');
      const def = ctx.toolsMap.get('task_create');
      assert.equal(def.description, '创建任务');
      assert.equal(def.parameters.title.required, true);
      const args = { title: 'x', token: 'forged', tool: 'other', senderId: 'ou_forged' };
      const out = await def.execute(args, { signal: undefined });
      assert.equal(out, 'created');
      assert.equal(guard.calls.length, 1);
      assert.equal(guard.calls[0].path, '/plugin/tool');
      assert.deepEqual(guard.calls[0].body, {
        token: 'owner-token',
        tool: 'task_create',
        args,
      });

      response = { ok: false, error: 'SECRET_DSH_ERROR' };
      const denied = await def.execute({ title: 'y' }, {});
      assert.equal(denied, '插件工具调用失败');
      assert.equal(denied.includes('SECRET_DSH_ERROR'), false);
    },
  );

  await withEnv(
    {
      LARK_DSH_GUARD_ROLE: 'guest',
      LARK_DSH_GUARD_URL: guard.url,
      LARK_DSH_GUARD_TOKEN: 'tok',
      LARK_BRIDGE_PLUGIN_TOOLS: JSON.stringify([
        { name: 'task_create', description: 'd', inputSchema: { type: 'object', properties: {} } },
      ]),
    },
    async () => {
      const ctx = makeDshCtx();
      mod.apply(ctx);
      assert.equal(ctx.toolsMap.has('task_create'), false);
      assert.ok(ctx.toolsMap.has('feishu_read_doc'));
      assert.equal(typeof ctx.handlers['tools/pre-execute'], 'function');
      const denied = await ctx.handlers['tools/pre-execute'](
        { name: 'task_create', arguments: {} },
        () => 'next',
      );
      assert.equal(denied.kind, 'deny');
      const allowed = await ctx.handlers['tools/pre-execute'](
        { name: 'web_search', arguments: {} },
        () => 'next',
      );
      assert.equal(allowed, 'next');
    },
  );

  for (const env of [
    {
      role: 'owner',
      url: guard.url,
      token: 'tok',
      tools: '[{bad',
    },
    {
      role: 'owner',
      url: 'not a url',
      token: 'tok',
      tools: JSON.stringify([
        { name: 'task_create', description: 'd', inputSchema: { type: 'object', properties: {} } },
      ]),
    },
    {
      role: 'owner',
      url: guard.url,
      token: undefined,
      tools: JSON.stringify([
        { name: 'task_create', description: 'd', inputSchema: { type: 'object', properties: {} } },
      ]),
    },
    {
      role: undefined,
      url: guard.url,
      token: 'tok',
      tools: JSON.stringify([
        { name: 'task_create', description: 'd', inputSchema: { type: 'object', properties: {} } },
      ]),
    },
    {
      role: 'owner',
      url: guard.url,
      token: 'tok',
      tools: undefined,
    },
  ]) {
    await withEnv(
      {
        LARK_DSH_GUARD_ROLE: env.role,
        LARK_DSH_GUARD_URL: env.url,
        LARK_DSH_GUARD_TOKEN: env.token,
        LARK_BRIDGE_PLUGIN_TOOLS: env.tools,
      },
      () => {
        const ctx = makeDshCtx();
        mod.apply(ctx);
        assert.equal(ctx.toolsMap.has('task_create'), false);
        assert.ok(ctx.toolsMap.has('get_recent_notices'));
      },
    );
  }
});

async function loadDshPlugin() {
  const dir = mkdtempSync(join(tmpdir(), 'lb-plugin-dsh-'));
  copyFileSync(GUARD_PLUGIN, join(dir, 'guard.mjs'));
  copyFileSync(GUARD_SHARED, join(dir, 'lark-dsh-guard-shared.mjs'));
  const stubDir = join(dir, 'node_modules', '@deepseek-ai', 'dsh-tools');
  mkdirSync(stubDir, { recursive: true });
  writeFileSync(
    join(stubDir, 'package.json'),
    JSON.stringify({
      name: '@deepseek-ai/dsh-tools',
      version: '0.0.0',
      type: 'module',
      exports: './index.mjs',
    }),
  );
  writeFileSync(
    join(stubDir, 'index.mjs'),
    'export function defineTool(spec) { if (spec.name === "boom") throw new Error("SECRET_DEFINE"); return spec; }\n',
  );
  const mod = await import(pathToFileURL(join(dir, 'guard.mjs')).href);
  return { dir, mod };
}

function listenServer(handler) {
  return new Promise((resolve) => {
    const server = createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, url: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

test('共享协议：严格校验名称/schema/properties/items/required，保留本地与内置工具名', () => {
  const validSchema = {
    type: 'object',
    properties: { title: { type: 'string' } },
    required: ['title'],
  };
  const make = (overrides = {}) =>
    JSON.stringify([
      {
        name: 'task_create',
        description: '创建任务',
        inputSchema: validSchema,
        ...overrides,
      },
    ]);

  assert.equal(parsePluginTools(make()).length, 1);
  for (const name of ['bash', 'write', 'edit', 'feishu_read_doc']) {
    assert.ok(BUILTIN_TOOL_NAMES.has(name));
    assert.equal(parsePluginTools(make({ name })).length, 0, name);
  }
  for (const name of ['', 'bad name', '1bad', 'bad/name', 'a.b', 'a'.repeat(65)]) {
    assert.equal(parsePluginTools(make({ name })).length, 0, name);
  }

  const badSchemas = [
    null,
    {},
    { type: 'array' },
    { type: 'object', properties: [] },
    { type: 'object', properties: 'x' },
    { type: 'object', properties: { a: null }, required: ['a'] },
    { type: 'object', properties: { a: 'string' } },
    { type: 'object', properties: { a: { type: 'object', properties: { b: null } } } },
    { type: 'object', properties: { a: { type: 'array', items: null } } },
    { type: 'object', properties: { a: { type: 'array', items: [] } } },
    { type: 'object', properties: { a: { type: 'string' } }, required: 'a' },
    { type: 'object', properties: { a: { type: 'string' } }, required: [1] },
    { type: 'object', properties: { a: { type: 'string' } }, required: [''] },
    { type: 'object', properties: { a: { type: 'string' } }, required: ['a', 'a'] },
    { type: 'object', properties: { a: { type: 'string' } }, required: ['missing'] },
  ];
  for (const inputSchema of badSchemas) {
    assert.equal(parsePluginTools(make({ inputSchema })).length, 0, JSON.stringify(inputSchema));
  }

  const nested = {
    type: 'object',
    properties: {
      items: {
        type: 'array',
        items: {
          type: 'object',
          properties: { id: { type: 'string' } },
          required: ['id'],
        },
      },
    },
    required: ['items'],
  };
  assert.equal(parsePluginTools(make({ inputSchema: nested })).length, 1);

  const dup = JSON.stringify([
    { name: 'same', description: 'a', inputSchema: validSchema },
    { name: 'same', description: 'b', inputSchema: validSchema },
  ]);
  assert.equal(parsePluginTools(dup).length, 0);
  assert.equal(
    resolvePluginTools({
      LARK_DSH_GUARD_ROLE: 'guest',
      LARK_DSH_GUARD_URL: 'http://127.0.0.1:1234',
      LARK_DSH_GUARD_TOKEN: 'tok',
      LARK_BRIDGE_PLUGIN_TOOLS: make(),
    }).length,
    0,
  );
});

test('共享 guard 环境：只允许 http://127.0.0.1:端口，无密码/路径/query/hash', () => {
  const base = {
    LARK_DSH_GUARD_ROLE: 'owner',
    LARK_DSH_GUARD_URL: 'http://127.0.0.1:54321',
    LARK_DSH_GUARD_TOKEN: 'tok',
  };
  assert.deepEqual(resolvePluginGuardEnv(base), {
    role: 'owner',
    guardUrl: 'http://127.0.0.1:54321',
    guardToken: 'tok',
  });
  const badUrls = [
    'https://127.0.0.1:54321',
    'http://localhost:54321',
    'http://127.0.0.1',
    'http://127.0.0.1:0',
    'http://127.0.0.1:70000',
    'http://127.0.0.1:54321/',
    'http://127.0.0.1:54321/foo',
    'http://127.0.0.1:54321?x=1',
    'http://127.0.0.1:54321#x',
    'http://user:pass@127.0.0.1:54321',
    'ftp://127.0.0.1:54321',
    'not a url',
  ];
  for (const guardUrl of badUrls) {
    assert.equal(resolvePluginGuardEnv({ ...base, LARK_DSH_GUARD_URL: guardUrl }), null, guardUrl);
  }
  assert.equal(resolvePluginGuardEnv({ ...base, LARK_DSH_GUARD_ROLE: 'guest' }), null);
  assert.equal(resolvePluginGuardEnv({ ...base, LARK_DSH_GUARD_TOKEN: '' }), null);
});

test('共享调用：POST 禁止重定向、身份不可被 args 覆盖、有限超时与 exec.signal 兼容', async (t) => {
  let captured;
  const ok = await invokePluginTool({
    guardUrl: 'http://127.0.0.1:1234',
    guardToken: 'env-token',
    tool: 'task_tool',
    args: { x: 1, token: 'forged', tool: 'other' },
    timeoutMs: 200,
    fetchImpl: async (url, init) => {
      captured = { url, init };
      return Response.json({ ok: true, result: { y: 2 } });
    },
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.text, '{"y":2}');
  assert.equal(captured.url, 'http://127.0.0.1:1234/plugin/tool');
  assert.equal(captured.init.method, 'POST');
  assert.equal(captured.init.redirect, 'manual');
  assert.equal(captured.init.signal instanceof AbortSignal, true);
  assert.deepEqual(JSON.parse(captured.init.body), {
    token: 'env-token',
    tool: 'task_tool',
    args: { x: 1, token: 'forged', tool: 'other' },
  });

  let redirectHits = 0;
  const redirect = await listenServer((req, res) => {
    req.resume();
    if (req.url === '/plugin/tool') {
      res.writeHead(302, { location: '/redirected' });
      res.end();
    } else {
      redirectHits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, result: 'should-not-follow' }));
    }
  });
  t.after(() => redirect.server.close());
  const redirected = await invokePluginTool({
    guardUrl: redirect.url,
    guardToken: 'tok',
    tool: 't',
    args: {},
    timeoutMs: 500,
  });
  assert.equal(redirected.ok, false);
  assert.equal(redirectHits, 0);

  const timedOut = await invokePluginTool({
    guardUrl: 'http://127.0.0.1:1234',
    guardToken: 'tok',
    tool: 't',
    args: {},
    timeoutMs: 30,
    fetchImpl: (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')));
      }),
  });
  assert.equal(timedOut.ok, false);

  const aborted = new AbortController();
  aborted.abort();
  let called = 0;
  const alreadyAborted = await invokePluginTool({
    guardUrl: 'http://127.0.0.1:1234',
    guardToken: 'tok',
    tool: 't',
    args: {},
    signal: aborted.signal,
    fetchImpl: async () => {
      called += 1;
      return Response.json({ ok: true, result: 'x' });
    },
  });
  assert.equal(alreadyAborted.ok, false);
  assert.equal(called, 0);

  const cancel = new AbortController();
  const midCall = invokePluginTool({
    guardUrl: 'http://127.0.0.1:1234',
    guardToken: 'tok',
    tool: 't',
    args: {},
    signal: cancel.signal,
    timeoutMs: 1000,
    fetchImpl: (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')));
        setTimeout(() => cancel.abort(), 10);
      }),
  });
  assert.equal((await midCall).ok, false);
});

test('DSH 插件：非法 schema 被拒，单个工具转换/注册抛错隔离且不影响其他工具和 pre-execute', async (t) => {
  const { dir, mod } = await loadDshPlugin();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const validSchema = {
    type: 'object',
    properties: { title: { type: 'string' } },
    required: ['title'],
  };
  const tools = [
    {
      name: 'bad_schema',
      description: 'bad',
      inputSchema: { type: 'object', properties: { a: null }, required: ['a'] },
    },
    { name: 'boom', description: 'define throw', inputSchema: validSchema },
    { name: 'bad_register', description: 'register throw', inputSchema: validSchema },
    { name: 'task_ok', description: 'ok', inputSchema: validSchema },
  ];
  await withEnv(
    {
      LARK_DSH_GUARD_ROLE: 'owner',
      LARK_DSH_GUARD_URL: 'http://127.0.0.1:12345',
      LARK_DSH_GUARD_TOKEN: 'tok',
      LARK_BRIDGE_PLUGIN_TOOLS: JSON.stringify(tools),
    },
    () => {
      const ctx = makeDshCtx();
      const originalRegister = ctx.tools.register;
      ctx.tools.register = (spec) => {
        if (spec.name === 'bad_register') throw new Error('SECRET_REGISTER');
        originalRegister(spec);
      };
      mod.apply(ctx);
      assert.ok(ctx.toolsMap.has('task_ok'));
      assert.equal(ctx.toolsMap.has('bad_schema'), false);
      assert.equal(ctx.toolsMap.has('boom'), false);
      assert.equal(ctx.toolsMap.has('bad_register'), false);
      assert.ok(ctx.toolsMap.has('feishu_read_doc'));
      assert.equal(typeof ctx.handlers['tools/pre-execute'], 'function');
    },
  );

  await withEnv(
    {
      LARK_DSH_GUARD_ROLE: 'guest',
      LARK_DSH_GUARD_URL: 'http://127.0.0.1:12345',
      LARK_DSH_GUARD_TOKEN: 'tok',
      LARK_BRIDGE_PLUGIN_TOOLS: JSON.stringify(tools),
    },
    async () => {
      const ctx = makeDshCtx();
      mod.apply(ctx);
      assert.equal(ctx.toolsMap.has('task_ok'), false);
      assert.equal(typeof ctx.handlers['tools/pre-execute'], 'function');
      const denied = await ctx.handlers['tools/pre-execute'](
        { name: 'task_ok', arguments: {} },
        () => 'next',
      );
      assert.equal(denied.kind, 'deny');
    },
  );
});

test('DSH 群消息禁止自动启动 Orca，不影响其他工具和非桥接执行', async t => {
  const { dir, mod } = await loadDshPlugin();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const enabled of ['1', '']) {
    await withEnv({ LARK_DSH_GUARD_ROLE: 'owner', LARK_BRIDGE_NO_ORCA: enabled }, async () => {
      const ctx = makeDshCtx();
      mod.apply(ctx);
      const call = (name, args) => ctx.handlers['tools/pre-execute']({ name, arguments: args }, () => ({ kind: 'next' }));
      assert.equal((await call('skill', { name: 'orchestration' })).kind, enabled ? 'deny' : 'next');
      assert.equal((await call('bash', { command: 'orca status --json' })).kind, enabled ? 'deny' : 'next');
      assert.equal((await call('skill', { name: 'writing' })).kind, 'next');
    });
  }
});

test('DSH 任务轮：本人也只能使用注册成功的当轮任务工具', async (t) => {
  const { dir, mod } = await loadDshPlugin();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  await withEnv({
    LARK_BRIDGE_TASK_ONLY: '1', LARK_DSH_GUARD_ROLE: 'owner',
    LARK_DSH_GUARD_URL: 'http://127.0.0.1:1234', LARK_DSH_GUARD_TOKEN: 'test',
    LARK_BRIDGE_PLUGIN_TOOLS: JSON.stringify([{ name: 'task_query', description: '查询', inputSchema: { type: 'object', properties: {} } }]),
  }, async () => {
    const ctx = makeDshCtx();
    mod.apply(ctx);
    const before = ctx.handlers['tools/pre-execute'];
    for (const name of ['bash', 'read', 'feishu_search_messages', 'ask_peer', 'task_update']) {
      assert.equal((await before({ name }, () => 'executed')).kind, 'deny');
    }
    assert.equal(await before({ name: 'task_query' }, () => 'allowed'), 'allowed');
  });
});
