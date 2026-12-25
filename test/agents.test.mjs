import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createClaudeTranslator } from '../src/claude.js';
import { prepareClaudeAgent } from '../src/claude.js';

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
  assert.equal(events.some((e) => e.type === 'cost'), false);
  const usage = events.find((e) => e.type === 'status' && e.phase === 'step_end').usage;
  assert.deepEqual(usage, { inputTokens: 10, outputTokens: 3, cacheReadTokens: 2, cacheWriteTokens: 1, reasoningTokens: 0 });
  const final = events.find((e) => e.type === 'final');
  assert.equal(final.reason.kind, 'completed');
  assert.equal(final.text, 'OK');

  const errorTranslate = createClaudeTranslator();
  const errorEvents = errorTranslate({ type: 'result', is_error: true, session_id: 's2', result: 'bad auth', total_cost_usd: 0, usage: {} });
  assert.equal(errorEvents.find((e) => e.type === 'final').reason.kind, 'error');
});

test('Claude profile：guest 使用干净配置/hook，owner 保留用户配置', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-agent-claude-'));
  try {
    const configDir = join(dir, 'user-claude');
    mkdirSync(configDir);
    writeFileSync(join(dir, 'user-claude', 'settings.json'), JSON.stringify({
      model: 'fake-claude-model',
      modelPicker: {
        options: [
          { label: 'Fake Model', model: 'fake-claude-model', description: '默认' },
          { model: 'other-model' },
          { label: '坏条目', model: '' },
        ],
      },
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
    assert.equal(agent.supportsModelSwitch, true);
    assert.deepEqual(agent.listModels(), [
      { model: 'fake-claude-model', label: 'Fake Model' },
      { model: 'other-model', label: 'other-model' },
    ]);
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
      model: 'other-model',
      guard: { role: 'owner', url: 'http://127.0.0.1:9', token: 'ot' },
      runEnv: { LARK_BRIDGE_CWD: '/tmp/work', CAPTURE_FILE: ownerCapture, LARK_BRIDGE_NO_ORCA: '1' },
      onEvent: () => {},
      log: { warn() {}, error() {}, debug() {} },
    });
    await ownerRun.done;
    const owner = JSON.parse(readFileSync(ownerCapture, 'utf8'));
    assert.ok(owner.argv.includes('bypassPermissions'));
    assert.ok(owner.argv.includes('--disallowedTools'));
    assert.ok(owner.argv.includes('Skill(orchestration)'));
    assert.ok(owner.argv.includes('Bash(orca:*)'));
    assert.ok(!guest.argv.includes('--disallowedTools'));
    assert.ok(!owner.argv.includes('--strict-mcp-config'));
    assert.equal(owner.argv[owner.argv.indexOf('--model') + 1], 'other-model');
    assert.equal(owner.env.CLAUDE_CONFIG_DIR, configDir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Claude runTask：model=default 不显式传 --model', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-agent-default-'));
  try {
    const configDir = join(dir, 'empty-claude');
    mkdirSync(configDir);
    writeFileSync(join(configDir, 'settings.json'), JSON.stringify({}));
    const executable = makeScript(dir, 'fake-claude', `
      const fs = require('node:fs');
      process.stdin.resume();
      process.stdin.on('end', () => {
        fs.writeFileSync(process.env.CAPTURE_FILE, JSON.stringify({ argv: process.argv.slice(2) }));
        process.stdout.write(JSON.stringify({ type: 'result', is_error: false, session_id: 's', result: 'OK', usage: {} }) + '\\n');
      });
    `);
    const stateDir = join(dir, 'state');
    const agent = prepareClaudeAgent({
      config: { agent: 'claude', claude: { executable, configDir } },
      stateDir,
    });
    assert.equal(agent.model, 'default');
    const capture = join(dir, 'capture.json');
    const run = agent.runTask({
      task: 'hello',
      cwd: dir,
      role: 'owner',
      model: 'default',
      runEnv: { CAPTURE_FILE: capture },
      onEvent: () => {},
      log: { warn() {}, error() {}, debug() {} },
    });
    await run.done;
    const { argv } = JSON.parse(readFileSync(capture, 'utf8'));
    assert.equal(argv.includes('--model'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
