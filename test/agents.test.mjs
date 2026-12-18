import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createClaudeTranslator } from '../src/claude.js';
import { prepareClaudeAgent } from '../src/claude.js';
import { createCodexTranslator, extractCodexConfig, fetchCodexModelPricing, prepareCodexAgent } from '../src/codex.js';

function makeScript(dir, name, body) {
  const file = join(dir, name);
  writeFileSync(file, `#!/usr/bin/env node\n${body}\n`, { mode: 0o755 });
  chmodSync(file, 0o755);
  return file;
}

test('Claude stream-json 事件翻译：session/partial text/tool/usage/cost/final', () => {
  const translate = createClaudeTranslator();
  const events = [];
  const raw = [
    { type: 'system', subtype: 'init', session_id: 's1', cwd: '/tmp/x' },
    { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'hmm' } } },
    { type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'OK' } } },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'OK' }] } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'c1', name: 'Read', input: { file_path: '/tmp/a' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'c1', content: '1\\tA' }] } },
    { type: 'result', is_error: false, session_id: 's1', result: 'OK', total_cost_usd: 0.0012, usage: { input_tokens: 10, output_tokens: 3, cache_read_input_tokens: 2, cache_creation_input_tokens: 1 } },
  ];
  for (const evt of raw) events.push(...translate(evt));
  assert.ok(events.some((e) => e.type === 'session' && e.sessionId === 's1'));
  const textEvents = events.filter((e) => e.type === 'text');
  assert.equal(textEvents.map((e) => e.text).join(''), 'OK');
  assert.equal(textEvents[0].append, true);
  assert.ok(events.some((e) => e.type === 'tool_call' && e.callId === 'c1' && e.tool === 'Read'));
  assert.ok(events.some((e) => e.type === 'tool_result' && e.callId === 'c1' && e.result.includes('A')));
  assert.ok(events.some((e) => e.type === 'cost' && e.usd === 0.0012));
  const usage = events.find((e) => e.type === 'status' && e.phase === 'step_end').usage;
  assert.deepEqual(usage, { inputTokens: 10, outputTokens: 3, cacheReadTokens: 2, cacheWriteTokens: 1, reasoningTokens: 0 });
  const final = events.find((e) => e.type === 'final');
  assert.equal(final.reason.kind, 'completed');
  assert.equal(final.text, 'OK');

  const errorTranslate = createClaudeTranslator();
  const errorEvents = errorTranslate({ type: 'result', is_error: true, session_id: 's2', result: 'bad auth', total_cost_usd: 0, usage: {} });
  assert.equal(errorEvents.find((e) => e.type === 'final').reason.kind, 'error');
});

test('Codex JSONL 事件翻译：session/tool/text/usage/final', () => {
  const translate = createCodexTranslator();
  const events = [];
  const raw = [
    { type: 'thread.started', thread_id: 't1' },
    { type: 'turn.started' },
    { type: 'item.completed', item: { id: 'e0', type: 'error', message: 'warning' } },
    { type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: 'I will run it' } },
    { type: 'item.started', item: { id: 'i2', type: 'command_execution', command: 'echo hi', status: 'in_progress' } },
    { type: 'item.completed', item: { id: 'i2', type: 'command_execution', command: 'echo hi', aggregated_output: 'hi', exit_code: 0, status: 'completed' } },
    { type: 'item.completed', item: { id: 'i3', type: 'mcp_tool_call', server: 'lark_bridge', tool: 'read_file', arguments: { path: '/tmp/a' }, result: { content: [{ type: 'text', text: '1\\tA' }] } } },
    { type: 'turn.completed', usage: { input_tokens: 20, cached_input_tokens: 5, cache_write_input_tokens: 1, output_tokens: 4, reasoning_output_tokens: 2 } },
  ];
  for (const evt of raw) events.push(...translate(evt));
  assert.ok(events.some((e) => e.type === 'session' && e.sessionId === 't1'));
  assert.equal(events.filter((e) => e.type === 'text').map((e) => e.text).join('\n'), 'I will run it');
  assert.ok(events.some((e) => e.type === 'tool_call' && e.tool === 'Bash'));
  assert.ok(events.some((e) => e.type === 'tool_result' && e.callId === 'i2' && e.result === 'hi'));
  assert.ok(events.some((e) => e.type === 'tool_call' && e.tool === 'mcp:lark_bridge/read_file'));
  assert.ok(events.some((e) => e.type === 'tool_result' && e.callId === 'i3'));
  const usage = events.find((e) => e.type === 'status' && e.phase === 'step_end').usage;
  assert.deepEqual(usage, { inputTokens: 15, outputTokens: 4, cacheReadTokens: 5, cacheWriteTokens: 1, reasoningTokens: 2 });
  const final = events.find((e) => e.type === 'final');
  assert.equal(final.reason.kind, 'completed');
  assert.equal(final.text, 'I will run it');
});

test('Claude profile：guest 使用干净配置/hook，owner 保留用户配置', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-agent-claude-'));
  try {
    const configDir = join(dir, 'user-claude');
    mkdirSync(configDir);
    writeFileSync(join(dir, 'user-claude', 'settings.json'), JSON.stringify({
      model: 'fake-claude-model',
      env: { ANTHROPIC_AUTH_TOKEN: 'test-token', ANTHROPIC_BASE_URL: 'http://127.0.0.1:1' },
    }));
    const executable = makeScript(dir, 'fake-claude', `
      const fs = require('node:fs');
      let input = ''; process.stdin.setEncoding('utf8');
      process.stdin.on('data', (c) => { input += c; });
      process.stdin.on('end', () => {
        fs.writeFileSync(process.env.CAPTURE_FILE, JSON.stringify({
          argv: process.argv.slice(2), stdin: input, cwd: process.cwd(),
          env: {
            CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR || null,
            ROLE: process.env.LARK_DSH_GUARD_ROLE || null,
            TOKEN: process.env.LARK_DSH_GUARD_TOKEN || null,
            MCP_TOOL_TIMEOUT: process.env.MCP_TOOL_TIMEOUT || null,
            AUTH: process.env.ANTHROPIC_AUTH_TOKEN || null,
          },
        }));
        const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
        emit({ type: 'system', subtype: 'init', session_id: 'sess-test', cwd: process.cwd() });
        emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'OK' } } });
        emit({ type: 'result', is_error: false, session_id: 'sess-test', result: 'OK', total_cost_usd: 0.001, usage: {} });
      });
    `);
    mkdirSync(join(dir, 'work'));
    const stateDir = join(dir, 'state');
    const agent = prepareClaudeAgent({
      config: { agent: 'claude', claude: { executable, configDir } },
      stateDir,
    });
    assert.equal(agent.model, 'fake-claude-model');
    assert.ok(agent.guestCwd.endsWith('guest-cwd'));
    const guestSettings = JSON.parse(readFileSync(join(stateDir, 'claude-guest', 'settings.json'), 'utf8'));
    assert.ok(guestSettings.hooks.PreToolUse[0].hooks[0].command.includes('lark-bridge-hook'));

    const guestCapture = join(dir, 'guest.json');
    const events = [];
    const run = agent.runTask({
      task: 'hello',
      cwd: agent.guestCwd,
      sessionId: 'sess-old',
      role: 'guest',
      guard: { role: 'guest', url: 'http://127.0.0.1:9', token: 'gt' },
      runEnv: { LARK_BRIDGE_CWD: '/tmp/work', CAPTURE_FILE: guestCapture },
      onEvent: (e) => events.push(e),
      log: { warn() {}, error() {}, debug() {} },
    });
    await run.done;
    const guest = JSON.parse(readFileSync(guestCapture, 'utf8'));
    assert.ok(guest.argv.includes('--permission-mode'));
    assert.ok(guest.argv.includes('dontAsk'));
    assert.ok(guest.argv.includes('--tools'));
    assert.ok(guest.argv.includes('--strict-mcp-config'));
    assert.ok(guest.argv.includes('--resume'));
    assert.ok(guest.argv.includes('sess-old'));
    assert.equal(guest.env.CLAUDE_CONFIG_DIR, join(stateDir, 'claude-guest'));
    assert.equal(guest.env.ROLE, 'guest');
    assert.equal(guest.env.TOKEN, 'gt');
    assert.equal(guest.env.MCP_TOOL_TIMEOUT, '600000');
    assert.equal(guest.env.AUTH, 'test-token');
    assert.equal(guest.stdin, 'hello');
    assert.ok(events.some((e) => e.type === 'final'));

    const ownerCapture = join(dir, 'owner.json');
    const ownerRun = agent.runTask({
      task: 'hello owner',
      cwd: join(dir, 'work'),
      role: 'owner',
      guard: { role: 'owner', url: 'http://127.0.0.1:9', token: 'ot' },
      runEnv: { LARK_BRIDGE_CWD: '/tmp/work', CAPTURE_FILE: ownerCapture },
      onEvent: () => {},
      log: { warn() {}, error() {}, debug() {} },
    });
    await ownerRun.done;
    const owner = JSON.parse(readFileSync(ownerCapture, 'utf8'));
    assert.ok(owner.argv.includes('bypassPermissions'));
    assert.ok(!owner.argv.includes('--strict-mcp-config'));
    assert.equal(owner.env.CLAUDE_CONFIG_DIR, configDir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Codex profile：干净 guest home、hook/MCP、owner 保留用户 home', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-agent-codex-'));
  try {
    const home = join(dir, 'user-codex');
    mkdirSync(home);
    writeFileSync(join(home, 'config.toml'), [
      'model_provider = "magpie"',
      'model = "fake-codex-model"',
      '[model_providers.magpie]',
      'name = "magpie"',
      'base_url = "http://127.0.0.1:1/v1"',
      'wire_api = "responses"',
      'experimental_bearer_token = "fake-token"',
      '[mcp_servers.user_private]',
      'command = "/bin/true"',
    ].join('\n'));
    writeFileSync(join(home, 'auth.json'), '{}');
    const extracted = extractCodexConfig(readFileSync(join(home, 'config.toml'), 'utf8'));
    assert.equal(extracted.provider, 'magpie');
    assert.ok(extracted.providerSections.some((s) => s.header === 'model_providers.magpie'));

    const executable = makeScript(dir, 'fake-codex', `
      const fs = require('node:fs');
      let input = ''; process.stdin.setEncoding('utf8');
      process.stdin.on('data', (c) => { input += c; });
      process.stdin.on('end', () => {
        fs.writeFileSync(process.env.CAPTURE_FILE, JSON.stringify({
          argv: process.argv.slice(2), stdin: input, cwd: process.cwd(),
          env: {
            CODEX_HOME: process.env.CODEX_HOME || null,
            ROLE: process.env.LARK_DSH_GUARD_ROLE || null,
            TOKEN: process.env.LARK_DSH_GUARD_TOKEN || null,
          },
        }));
        const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
        emit({ type: 'thread.started', thread_id: 'thread-test' });
        emit({ type: 'turn.started' });
        emit({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: 'OK' } });
        emit({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } });
      });
    `);
    mkdirSync(join(dir, 'work'));
    const stateDir = join(dir, 'state');
    const agent = prepareCodexAgent({
      config: { agent: 'codex', codex: { executable, home } },
      stateDir,
    });
    assert.equal(agent.model, 'fake-codex-model');
    const guestConfig = readFileSync(join(stateDir, 'codex-guest', 'config.toml'), 'utf8');
    assert.ok(guestConfig.includes('[mcp_servers.lark_bridge]'));
    assert.ok(guestConfig.includes('default_tools_approval_mode = "approve"'));
    assert.ok(guestConfig.includes('tool_timeout_sec = 600'));
    assert.ok(guestConfig.includes('env_vars = ['));
    assert.ok(!guestConfig.includes('user_private'));
    assert.ok(existsSync(join(stateDir, 'codex-guest', 'hooks.json')));
    assert.ok(existsSync(join(stateDir, 'codex-guest', 'auth.json')));

    const guestCapture = join(dir, 'guest.json');
    const run = agent.runTask({
      task: 'hello',
      cwd: agent.guestCwd,
      sessionId: 'thread-old',
      role: 'guest',
      guard: { role: 'guest', url: 'http://127.0.0.1:9', token: 'gt' },
      runEnv: { LARK_BRIDGE_CWD: '/tmp/work', CAPTURE_FILE: guestCapture },
      onEvent: () => {},
      log: { warn() {}, error() {}, debug() {} },
    });
    await run.done;
    const guest = JSON.parse(readFileSync(guestCapture, 'utf8'));
    assert.ok(guest.argv.includes('resume'));
    assert.ok(guest.argv.includes('thread-old'));
    assert.ok(guest.argv.includes('--dangerously-bypass-hook-trust'));
    assert.ok(guest.argv.includes('--sandbox'));
    assert.ok(guest.argv.includes('read-only'));
    assert.ok(guest.argv.includes('-'));
    assert.equal(guest.env.CODEX_HOME, join(stateDir, 'codex-guest'));
    assert.equal(guest.env.ROLE, 'guest');
    assert.equal(guest.env.TOKEN, 'gt');
    assert.equal(guest.stdin, 'hello');

    const ownerCapture = join(dir, 'owner.json');
    const ownerRun = agent.runTask({
      task: 'hello owner',
      cwd: join(dir, 'work'),
      role: 'owner',
      guard: { role: 'owner', url: 'http://127.0.0.1:9', token: 'ot' },
      runEnv: { LARK_BRIDGE_CWD: '/tmp/work', CAPTURE_FILE: ownerCapture },
      onEvent: () => {},
      log: { warn() {}, error() {}, debug() {} },
    });
    await ownerRun.done;
    const owner = JSON.parse(readFileSync(ownerCapture, 'utf8'));
    assert.ok(owner.argv.includes('--dangerously-bypass-approvals-and-sandbox'));
    assert.ok(owner.argv.some((arg) => arg.startsWith('mcp_servers.lark_bridge.command=')));
    assert.ok(owner.argv.some((arg) => arg.startsWith('mcp_servers.lark_bridge.args=')));
    assert.equal(owner.env.CODEX_HOME, home);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Codex 模型单价：从用户 provider/模型网关读取，不打印 token', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-agent-codex-price-'));
  try {
    writeFileSync(join(dir, 'config.toml'), [
      'model_provider = "magpie"',
      'model = "test-model"',
      '[model_providers.magpie]',
      'name = "magpie"',
      'base_url = "http://example.test/v1/"',
      'wire_api = "responses"',
      'experimental_bearer_token = "fake-token"',
    ].join('\n'));
    const calls = [];
    const pricing = await fetchCodexModelPricing({
      codexHome: dir,
      provider: 'magpie',
      model: 'test-model',
      fetchImpl: async (url, opts) => {
        calls.push({ url, opts });
        return {
          ok: true,
          async json() {
            return {
              data: [
                {
                  id: 'test-model',
                  pricing: { prompt: '0.1', completion: '0.2', input_cache_read: '0.01', input_cache_write: '0.05' },
                },
              ],
            };
          },
        };
      },
      log: { warn() {} },
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'http://example.test/v1/models');
    assert.ok(calls[0].opts.headers.authorization.includes('Bearer fake-token'));
    assert.deepEqual(pricing, { currency: 'USD', prompt: 0.1, completion: 0.2, cacheRead: 0.01, cacheWrite: 0.05 });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
