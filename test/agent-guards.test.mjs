import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { startGuardServer } from '../src/guard-server.js';

const HOOK = fileURLToPath(new URL('../bin/lark-bridge-hook', import.meta.url));
const MCP = fileURLToPath(new URL('../bin/lark-bridge-mcp', import.meta.url));

function startGuard(handler = () => ({ decision: 'allow' })) {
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
        const out = req.url === '/guard' ? handler(parsed) : { ok: true };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(out));
      });
    });
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, url: `http://127.0.0.1:${server.address().port}`, calls });
    });
  });
}

function runHook(input, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HOOK], {
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      let parsed = null;
      try {
        parsed = JSON.parse(stdout);
      } catch {
        parsed = null;
      }
      resolve({ code, stdout, stderr, parsed });
    });
    child.stdin.end(JSON.stringify(input));
  });
}

test('hook：访客只读权限检查，Bash 拒绝，MCP 工具放行', async () => {
  const guard = await startGuard((body) => ({ decision: body.tool === 'read_image' ? 'do-not-use' : 'allow', toolSeen: body.tool }));
  try {
    const env = {
      LARK_DSH_GUARD_ROLE: 'guest',
      LARK_DSH_GUARD_URL: guard.url,
      LARK_DSH_GUARD_TOKEN: 'tok',
    };
    const read = await runHook(
      { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: { file_path: '/tmp/x' } },
      env,
    );
    assert.equal(read.parsed.hookSpecificOutput.permissionDecision, 'allow');
    assert.equal(guard.calls.at(-1).body.tool, 'read');

    const bash = await runHook(
      { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'echo hi' } },
      env,
    );
    assert.equal(bash.parsed.hookSpecificOutput.permissionDecision, 'deny');
    assert.ok(bash.parsed.hookSpecificOutput.permissionDecisionReason.includes('Bash'));

    const mcp = await runHook(
      { hook_event_name: 'PreToolUse', tool_name: 'mcp__lark_bridge__read_file', tool_input: {} },
      env,
    );
    assert.equal(mcp.parsed.hookSpecificOutput.permissionDecision, 'allow');

    const unknown = await runHook(
      { hook_event_name: 'PreToolUse', tool_name: 'SomeDangerousTool', tool_input: {} },
      env,
    );
    assert.equal(unknown.parsed.hookSpecificOutput.permissionDecision, 'deny');

    const image = await runHook(
      { hook_event_name: 'PreToolUse', tool_name: 'view_image', tool_input: { path: '/tmp/a.png' } },
      env,
    );
    assert.equal(image.parsed.hookSpecificOutput.permissionDecision, 'deny');
    assert.equal(guard.calls.at(-1).body.tool, 'read_image');

    const owner = await runHook(
      { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {} },
      { ...env, LARK_DSH_GUARD_ROLE: 'owner' },
    );
    assert.equal(owner.parsed.hookSpecificOutput.permissionDecision, 'allow');

    const noRole = await runHook(
      { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: {} },
      { ...env, LARK_DSH_GUARD_ROLE: '' },
    );
    assert.equal(noRole.parsed.hookSpecificOutput.permissionDecision, 'deny');
  } finally {
    guard.server.close();
  }
});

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
    env: { ...process.env, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return { child, client: new McpClient(child) };
}

test('MCP → Guard：文档标题只写一次，正文失败报部分完成，分页异常零写入', async (t) => {
  const url = 'https://example.feishu.cn/docx/Doc123';
  const run = { role: 'guest', requestText: `请修改 ${url}`, chatId: 'oc_local' };
  const guard = await startGuardServer({
    config: { appId: 'fixture', appSecret: 'fixture' },
    approvals: { getRun: (token) => token === 'fixture' ? run : undefined },
    log: { info() {}, error() {}, warn() {} },
  });
  t.after(() => guard.close());
  const { client } = startMcp({
    LARK_DSH_GUARD_ROLE: 'guest', LARK_DSH_GUARD_URL: guard.url, LARK_DSH_GUARD_TOKEN: 'fixture',
  });
  t.after(() => client.close());
  const writes = [];
  const old = { elements: [{ text_run: { content: '旧' } }] };
  let page = { items: [
    { block_id: 'Doc123', block_type: 1, page: old },
    { block_id: 'B1', block_type: 2, text: old },
  ], has_more: false };
  t.mock.method(globalThis, 'fetch', async (endpoint, init) => {
    if (init.method === 'POST') return Response.json({ code: 0, tenant_access_token: 'fixture' });
    if (init.method === 'GET') return Response.json({ code: 0, data: page });
    const id = new URL(endpoint).pathname.split('/').at(-1);
    const content = JSON.parse(init.body).update_text_elements.elements[0].text_run.content;
    writes.push([id, content]);
    return Response.json(id === 'B1' ? { code: 1, msg: '正文失败' } : { code: 0, data: {} });
  });
  await client.request('initialize', {});
  client.notify('notifications/initialized', {});
  const update = async () => {
    const reply = await client.request('tools/call', {
      name: 'feishu_update_doc',
      arguments: { url, title: '指定标题', replacements: [{ old_text: '旧', new_text: '新' }] },
    });
    return reply.result.content[0].text;
  };
  const summary = await update();
  assert.deepEqual(writes, [['Doc123', '指定标题'], ['B1', '新']]);
  assert.match(summary, /标题已更新.*正文失败.*部分完成/);
  page = { has_more: false };
  assert.match(await update(), /无法修改文档.*读取文档块失败/);
  assert.equal(writes.length, 2);
});

test('MCP：guest 只暴露受控工具，read_file/glob/grep 经 guard 授权', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-mcp-test-'));
  const guard = await startGuard();
  try {
    writeFileSync(join(dir, 'a.txt'), 'HELLO-MCP\nsecond line\n');
    mkdirSync(join(dir, 'sub'));
    writeFileSync(join(dir, 'sub', 'b.md'), 'markdown HELLO\n');
    const { child, client } = startMcp({
      LARK_DSH_GUARD_ROLE: 'guest',
      LARK_DSH_GUARD_URL: guard.url,
      LARK_DSH_GUARD_TOKEN: 'tok',
      LARK_BRIDGE_CWD: dir,
    });
    try {
      const init = await client.request('initialize', { protocolVersion: '2024-11-05' });
      assert.equal(init.result.protocolVersion, '2024-11-05');
      client.notify('notifications/initialized', {});
      const list = await client.request('tools/list', {});
      const names = list.result.tools.map((tool) => tool.name);
      assert.ok(names.includes('read_file'));
      assert.ok(names.includes('glob'));
      assert.ok(names.includes('grep'));
      assert.ok(names.includes('feishu_read_doc'));
      assert.ok(!names.includes('send_attachment'));
      assert.ok(!names.includes('ask_peer'));
      assert.ok(!names.includes('list_peers'));

      const read = await client.request('tools/call', { name: 'read_file', arguments: { path: 'a.txt' } });
      assert.equal(read.result.isError, undefined);
      assert.ok(read.result.content[0].text.includes('HELLO-MCP'));
      assert.equal(guard.calls.at(-1).body.tool, 'read');

      const glob = await client.request('tools/call', { name: 'glob', arguments: { pattern: '**/*.md' } });
      assert.ok(glob.result.content[0].text.includes('sub/b.md'));
      assert.equal(guard.calls.at(-1).body.tool, 'glob');

      const grep = await client.request('tools/call', { name: 'grep', arguments: { pattern: 'HELLO' } });
      assert.ok(grep.result.content[0].text.includes('a.txt:1'));
      assert.ok(grep.result.content[0].text.includes('sub/b.md:1'));
      assert.equal(guard.calls.at(-1).body.tool, 'grep');
    } finally {
      client.close();
    }
    await new Promise((resolve) => child.once('close', resolve));
  } finally {
    guard.server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MCP：owner 额外暴露 send_attachment/ask_peer/list_peers', async () => {
  const guard = await startGuard();
  const { child, client } = startMcp({
    LARK_DSH_GUARD_ROLE: 'owner',
    LARK_DSH_GUARD_URL: guard.url,
    LARK_DSH_GUARD_TOKEN: 'tok',
    LARK_BRIDGE_CWD: process.cwd(),
  });
  try {
    const init = await client.request('initialize', {});
    assert.equal(init.result.serverInfo.name, 'lark_bridge');
    client.notify('notifications/initialized', {});
    const list = await client.request('tools/list', {});
    const names = list.result.tools.map((tool) => tool.name);
    assert.ok(names.includes('send_attachment'));
    assert.ok(names.includes('ask_peer'));
    assert.ok(names.includes('list_peers'));
  } finally {
    client.close();
  }
  await new Promise((resolve) => child.once('close', resolve));
  guard.server.close();
});
