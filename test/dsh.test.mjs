import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import { listDshModels, parseProviderModels, prepareDshHome, resolveModelProvider, runDshTask } from '../src/dsh.js';
import { legacyDshRuntime } from '../src/agent-runtime.js';
import { createBridge } from '../src/bridge.js';

function makeFakeDsh(dir, body) {
  const file = join(dir, 'fake-dsh');
  writeFileSync(file, `#!/usr/bin/env node\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}

const ECHO_BODY = `
const chunks = [];
process.stdin.on('data', (c) => chunks.push(c));
process.stdin.on('end', () => {
  const task = Buffer.concat(chunks).toString('utf8').trim();
  const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
  emit({ type: 'session', sessionId: 'session-fake', cwd: process.cwd() });
  emit({ type: 'thinking', text: 'argv=' + JSON.stringify(process.argv.slice(2)) });
  emit({ type: 'text', text: 'ECHO:' + task });
  emit({ type: 'status', phase: 'step_end', turn: 1, step: 1, usage: { inputTokens: 2, outputTokens: 1 } });
  emit({ type: 'final', sessionId: 'session-fake', reason: { kind: 'completed' }, text: 'ECHO:' + task });
  process.stderr.write('fake-dsh: done\\n');
});
`;

test('DSH 任务通过 stdin 传入，参数与事件流正确', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lark-dsh-test-'));
  try {
    const dsh = {
      executable: makeFakeDsh(dir, ECHO_BODY),
      installDir: join(dir, 'install'),
      home: join(dir, 'home'),
      provider: 'p',
      model: 'm',
    };
    const events = [];
    const stderr = [];
    const run = runDshTask(dsh, {
      task: 'ping',
      cwd: dir,
      sessionId: 'session-abc',
      permissionMode: 'workspace-write',
      onEvent: (e) => events.push(e),
      onStderr: (line) => stderr.push(line),
    });
    const exit = await run.done;
    assert.equal(exit.code, 0);
    assert.equal(events[0].type, 'session');
    assert.equal(events.find((e) => e.type === 'final').text, 'ECHO:ping');

    const argv = events.find((e) => e.type === 'thinking').text;
    assert.ok(argv.includes('--profile'));
    assert.ok(argv.includes('headless'));
    assert.ok(argv.includes('--json'));
    assert.ok(argv.includes('--session-id'));
    assert.ok(argv.includes('session-abc'));
    assert.ok(argv.includes('--permission-mode'));
    assert.ok(argv.includes('workspace-write'));
    assert.ok(exit.stderrTail.includes('fake-dsh: done'));
    assert.equal(stderr.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('stop() 能终止 DSH 子进程', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lark-dsh-test-'));
  try {
    const dsh = {
      executable: makeFakeDsh(
        dir,
        `process.stdout.write(JSON.stringify({ type: 'session', sessionId: 's', cwd: process.cwd() }) + '\\n');
setInterval(() => {}, 1000);`,
      ),
      installDir: join(dir, 'install'),
      home: join(dir, 'home'),
      provider: 'p',
      model: 'm',
    };
    const run = runDshTask(dsh, { task: 'hang', cwd: dir });
    run.stop(200);
    const exit = await run.done;
    assert.ok(exit.signal === 'SIGTERM' || exit.signal === 'SIGKILL' || exit.code !== 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DSH 重启和切换默认模型保留已导入的 provider，守卫只注册一次', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-provider-'));
  const oldHome = process.env.HOME;
  try {
    process.env.HOME = dir;
    mkdirSync(join(dir, '.dsh'));
    writeFileSync(join(dir, '.dsh', 'settings.yaml'), 'llm-pi-ai: {}\n');
    const dsh = { home: join(dir, 'bridge'), provider: 'magpie', model: 'm1' };
    const profile = join(dsh.home, 'profiles', 'headless');
    mkdirSync(profile, { recursive: true });
    writeFileSync(join(dsh.home, 'settings.yaml.imported'), 'llm-pi-ai: {}\n');
    const file = join(profile, 'cordis.patch.yml');
    const existing = [
      '- id: agent-default-model',
      '  config: { provider: magpie, model: m1, extra: keep }',
      '- insert:',
      '    - id: lark-dsh-guard',
      '      name: ./lark-dsh-guard.mjs',
      '    - id: another-plugin',
      '- id: llm-pi-ai',
      '  name: "@deepseek-ai/dsh-llm-pi-ai"',
      '  config: { providers: { magpie: { models: [{ id: m1 }, { id: m2 }] } } }',
      '',
    ].join('\n');
    writeFileSync(file, existing, { mode: 0o600 });
    prepareDshHome(dsh);
    assert.equal(readFileSync(file, 'utf8'), existing);
    assert.equal(existsSync(join(dsh.home, 'settings.yaml')), false);
    dsh.model = 'm2';
    prepareDshHome(dsh);
    const expected = parse(existing);
    expected[0].config.model = 'm2';
    const updated = readFileSync(file, 'utf8');
    assert.deepEqual(parse(updated), expected);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    prepareDshHome(dsh);
    assert.equal(readFileSync(file, 'utf8'), updated);
  } finally {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DSH 新建 patch 含默认模型及守卫；已有 patch 异常不覆盖、不输出原文', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-patch-'));
  const oldHome = process.env.HOME;
  try {
    process.env.HOME = dir;
    const dsh = { home: dir, provider: 'p', model: 'm' };
    const file = join(dir, 'profiles', 'headless', 'cordis.patch.yml');
    prepareDshHome(dsh);
    assert.deepEqual(parse(readFileSync(file, 'utf8')), [
      { id: 'agent-default-model', config: { provider: 'p', model: 'm' } },
      { insert: [{ id: 'lark-dsh-guard', name: './lark-dsh-guard.mjs' }] },
    ]);
    for (const bad of ['- id: [PRIVATE_EXAMPLE', 'unexpected: PRIVATE_EXAMPLE', '- insert: invalid']) {
      writeFileSync(file, bad);
      assert.throws(() => prepareDshHome(dsh), { message: 'DSH headless patch 格式异常，已保留原文件' });
      assert.equal(readFileSync(file, 'utf8'), bad);
    }
  } finally {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('解析 DSH settings.yaml 中 provider 的模型列表', () => {
  const settings = [
    'llm-pi-ai:',
    '  providers:',
    '    magpie:',
    '      baseURL: http://127.0.0.1:3425/v1',
    '      models:',
    '        - id: group/fastest-first',
    '          name: 最快优先 · routing group',
    '          contextWindow: 1000000',
    '          reasoningEfforts:',
    '            low: low',
    '        - id: "nag-lumosolo/deepseek-flash"',
    "          name: 'DeepSeek Flash' # 注释",
    '        - name: 只有名字',
    '          id: only-name',
    '        - id: group/fastest-first',
    '          name: 重复条目',
    '        - id: ""',
    '          name: 空 id',
    '    other:',
    '      models:',
    '        - id: other/model',
    '          name: Other',
    '',
  ].join('\n');
  assert.deepEqual(parseProviderModels(settings, 'magpie'), [
    { id: 'group/fastest-first', name: '最快优先 · routing group' },
    { id: 'nag-lumosolo/deepseek-flash', name: 'DeepSeek Flash' },
    { id: 'only-name', name: '只有名字' },
  ]);
  assert.deepEqual(parseProviderModels(settings, 'other'), [
    { id: 'other/model', name: 'Other' },
  ]);
  assert.deepEqual(parseProviderModels(settings, 'missing'), []);
  assert.deepEqual(parseProviderModels('', 'magpie'), []);
});

test('DSH 运行时读取桥 dsh-home 的 settings 并提供模型选项', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lark-dsh-models-'));
  try {
    writeFileSync(
      join(dir, 'settings.yaml.imported'),
      [
        'llm-pi-ai:',
        '  providers:',
        '    magpie:',
        '      models:',
        '        - id: model-a',
        '          name: Model A',
        '        - id: model-b',
        '',
      ].join('\n'),
    );
    const dsh = {
      executable: '/bin/false',
      installDir: dir,
      home: dir,
      provider: 'magpie',
      model: 'model-a',
    };
    assert.deepEqual(listDshModels(dsh), [
      { model: 'model-a', label: 'Model A' },
      { model: 'model-b', label: 'model-b' },
    ]);
    const runtime = legacyDshRuntime(dsh, { permissionMode: 'workspace-write' });
    assert.equal(runtime.supportsModelSwitch, true);
    assert.deepEqual(runtime.listModels(), [
      { model: 'model-a', label: 'Model A' },
      { model: 'model-b', label: 'model-b' },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DSH 模型覆盖通过临时 --patch 生效并在退出后清理', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lark-dsh-override-'));
  try {
    const capture = join(dir, 'capture.json');
    const executable = makeFakeDsh(
      dir,
      `const fs = require('node:fs');
const args = process.argv.slice(2);
const idx = args.indexOf('--patch');
const patchPath = idx >= 0 ? args[idx + 1] : null;
const patch = patchPath ? fs.readFileSync(patchPath, 'utf8') : null;
let input = '';
process.stdin.on('data', (c) => { input += c; });
process.stdin.on('end', () => {
  fs.writeFileSync(${JSON.stringify(capture)}, JSON.stringify({ args, patchPath, patch, input }));
  const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
  emit({ type: 'session', sessionId: 'session-override', cwd: process.cwd() });
  emit({ type: 'final', sessionId: 'session-override', reason: { kind: 'completed' }, text: 'ok' });
});`,
    );
    const dsh = {
      executable,
      installDir: join(dir, 'install'),
      home: join(dir, 'home'),
      provider: 'magpie',
      model: 'model-a',
    };
    const events = [];
    const run = runDshTask(dsh, {
      task: 'ping',
      cwd: dir,
      model: 'model-b',
      onEvent: (event) => events.push(event),
    });
    const exit = await run.done;
    assert.equal(exit.code, 0);
    assert.ok(events.some((event) => event.type === 'final'));
    const result = JSON.parse(readFileSync(capture, 'utf8'));
    assert.ok(result.args.includes('--patch'));
    assert.ok(result.patchPath && result.patchPath.startsWith(tmpdir()));
    assert.equal(result.input, 'ping');
    assert.match(result.patch, /provider: "magpie"/);
    assert.match(result.patch, /model: "model-b"/);
    assert.equal(existsSync(result.patchPath), false);
    assert.equal(existsSync(join(result.patchPath, '..')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Bridge 同步 settings 中的新 provider，并可选 ChatGPT 模型通过对应 provider 调用', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lark-dsh-provider-sync-'));
  const oldHome = process.env.HOME;
  try {
    process.env.HOME = dir;
    const home = join(dir, 'bridge');
    const profile = join(home, 'profiles', 'headless');
    mkdirSync(profile, { recursive: true });
    const settings = [
      'llm-pi-ai:',
      '  providers:',
      '    magpie:',
      '      api: openai-completions',
      '      baseURL: http://127.0.0.1:3425/v1',
      '      models:',
      '        - id: auto/gpt-6.3-astra',
      '          name: GPT-6.3 Astra · routing group',
      '        - id: nag-lumosolo/deepseek-flash',
      '          name: DeepSeek Flash',
      '    magpie-responses:',
      '      api: openai-responses',
      '      baseURL: http://127.0.0.1:3425/v1',
      '      models:',
      '        - id: codex/gpt-6.3-astra',
      '          name: GPT-6.3 Astra · ChatGPT',
      '',
    ].join('\n');
    mkdirSync(join(dir, '.dsh'), { recursive: true });
    writeFileSync(join(dir, '.dsh', 'settings.yaml'), settings);
    writeFileSync(join(home, 'settings.yaml.imported'), settings);
    const dsh = { home, provider: 'magpie', model: 'nag-lumosolo/deepseek-flash' };
    const patchFile = join(profile, 'cordis.patch.yml');
    writeFileSync(patchFile, [
      '- id: agent-default-model',
      '  config: { provider: magpie, model: nag-lumosolo/deepseek-flash }',
      '- insert:',
      '    - id: lark-dsh-guard',
      '      name: ./lark-dsh-guard.mjs',
      '- id: llm-pi-ai',
      '  name: "@deepseek-ai/dsh-llm-pi-ai"',
      '  config:',
      '    providers:',
      '      magpie:',
      '        models:',
      '          - id: old-model',
      '',
    ].join('\n'));

    prepareDshHome(dsh);
    const synced = parse(readFileSync(patchFile, 'utf8'));
    const llm = synced.find((row) => row.id === 'llm-pi-ai');
    assert.ok(llm.config.providers.magpie.models.some((m) => m.id === 'auto/gpt-6.3-astra'));
    assert.equal(llm.config.providers['magpie-responses'].api, 'openai-responses');
    assert.deepEqual(listDshModels(dsh).map((m) => m.model), [
      'auto/gpt-6.3-astra',
      'nag-lumosolo/deepseek-flash',
      'codex/gpt-6.3-astra',
    ]);
    assert.equal(resolveModelProvider(dsh, 'codex/gpt-6.3-astra'), 'magpie-responses');
    assert.equal(resolveModelProvider(dsh, 'auto/gpt-6.3-astra'), 'magpie');

    const capture = join(dir, 'capture.json');
    const executable = makeFakeDsh(
      dir,
      `const fs = require('node:fs');
const args = process.argv.slice(2);
const idx = args.indexOf('--patch');
const patchPath = idx >= 0 ? args[idx + 1] : null;
const patch = patchPath ? fs.readFileSync(patchPath, 'utf8') : null;
process.stdin.resume();
process.stdin.on('end', () => {
  fs.writeFileSync(${JSON.stringify(capture)}, JSON.stringify({ args, patch }));
  process.stdout.write(JSON.stringify({ type: 'session', sessionId: 's', cwd: process.cwd() }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'final', sessionId: 's', reason: { kind: 'completed' }, text: 'ok' }) + '\\n');
});`,
    );
    const run = runDshTask({ ...dsh, executable, installDir: join(dir, 'install') }, {
      task: 'ping',
      cwd: dir,
      model: 'codex/gpt-6.3-astra',
    });
    await run.done;
    const result = JSON.parse(readFileSync(capture, 'utf8'));
    assert.match(result.patch, /provider: "magpie-responses"/);
    assert.match(result.patch, /model: "codex\/gpt-6.3-astra"/);
  } finally {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DSH 使用默认模型时不生成 --patch', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lark-dsh-default-model-'));
  try {
    const capture = join(dir, 'capture.json');
    const executable = makeFakeDsh(
      dir,
      `const fs = require('node:fs');
const args = process.argv.slice(2);
process.stdin.resume();
process.stdin.on('end', () => {
  fs.writeFileSync(${JSON.stringify(capture)}, JSON.stringify({ args }));
  const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
  emit({ type: 'session', sessionId: 'session-default', cwd: process.cwd() });
  emit({ type: 'final', sessionId: 'session-default', reason: { kind: 'completed' }, text: 'ok' });
});`,
    );
    const dsh = {
      executable,
      installDir: join(dir, 'install'),
      home: join(dir, 'home'),
      provider: 'magpie',
      model: 'model-a',
    };
    const run = runDshTask(dsh, { task: 'ping', cwd: dir, model: 'model-a' });
    await run.done;
    const result = JSON.parse(readFileSync(capture, 'utf8'));
    assert.equal(result.args.includes('--patch'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DSH /model 卡片切换后下一条任务使用会话模型', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lark-dsh-model-switch-'));
  const capture = join(dir, 'capture.json');
  const prevCapture = process.env.CAPTURE_FILE;
  process.env.CAPTURE_FILE = capture;
  try {
    writeFileSync(
      join(dir, 'settings.yaml'),
      [
        'llm-pi-ai:',
        '  providers:',
        '    magpie:',
        '      models:',
        '        - id: model-a',
        '          name: Model A',
        '        - id: model-b',
        '          name: Model B',
      ].join('\n'),
    );
    const executable = makeFakeDsh(
      dir,
      `const fs = require('node:fs');
const args = process.argv.slice(2);
const idx = args.indexOf('--patch');
const patchPath = idx >= 0 ? args[idx + 1] : null;
const patch = patchPath ? fs.readFileSync(patchPath, 'utf8') : null;
let input = '';
process.stdin.on('data', (c) => { input += c; });
process.stdin.on('end', () => {
  fs.writeFileSync(process.env.CAPTURE_FILE, JSON.stringify({ args, patch }));
  const emit = (o) => process.stdout.write(JSON.stringify(o) + '\\n');
  emit({ type: 'session', sessionId: 'session-switch', cwd: process.cwd() });
  emit({ type: 'text', text: 'ok' });
  emit({ type: 'final', sessionId: 'session-switch', reason: { kind: 'completed' }, text: 'ok' });
});`,
    );
    const dsh = {
      executable,
      installDir: join(dir, 'install'),
      home: dir,
      provider: 'magpie',
      model: 'model-a',
    };
    const handlers = {};
    const sent = [];
    const cards = [];
    const streams = [];
    const saved = new Map();
    const channel = {
      on(h) {
        Object.assign(handlers, h);
      },
      async send(chatId, input, opts) {
        const messageId = `sent-${sent.length + 1}`;
        sent.push({ chatId, input, opts, messageId });
        return { messageId };
      },
      async updateCard() {},
      async stream(_, input) {
        const promise = input.card.producer({
          messageId: 'run-card',
          async update(card) {
            if (!card.config.streaming_mode) cards.push(card);
          },
        });
        streams.push(promise);
        await promise;
      },
    };
    const runtime = legacyDshRuntime(dsh, { permissionMode: 'workspace-write' });
    const bridge = createBridge({
      channel,
      config: {
        ownerOpenId: 'owner',
        workspace: dir,
        permissionMode: 'workspace-write',
        timeouts: { idleMinutes: 0, maxTurnMinutes: 0 },
      },
      agent: runtime,
      approvals: { registerRun() {}, finishRun() {} },
      store: {
        get: (key) => saved.get(key),
        patch: (key, patch) => {
          const next = { ...(saved.get(key) ?? {}), ...patch };
          saved.set(key, next);
          return next;
        },
        clearSession() {},
      },
    });
    await bridge.init();
    try {
      handlers.message({
        messageId: 'om-1',
        chatType: 'p2p',
        chatId: 'oc_model',
        senderId: 'owner',
        senderName: '本人',
        content: '/model',
        resources: [],
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(sent.length, 1);
      const picker = sent[0].input.card;
      const pickerJson = JSON.stringify(picker);
      assert.ok(pickerJson.includes('当前会话'));
      assert.ok(pickerJson.includes('lark_dsh_model_pick'));

      const pickResponse = await handlers.cardAction({
        chatId: 'oc_model',
        messageId: sent[0].messageId,
        operator: { openId: 'owner' },
        action: { value: { cmd: 'lark_dsh_model_pick', target: 'session', scope: 'oc_model' } },
      });
      const pickerCardJson = JSON.stringify(pickResponse.card.data);
      assert.ok(pickerCardJson.includes('model-a'));
      assert.ok(pickerCardJson.includes('model-b'));
      assert.ok(pickerCardJson.includes('Model B'));

      const response = await handlers.cardAction({
        chatId: 'oc_model',
        messageId: sent[0].messageId,
        operator: { openId: 'owner' },
        action: {
          value: {
            cmd: 'lark_dsh_model',
            target: 'session',
            scope: 'oc_model',
            model: 'model-b',
          },
        },
      });
      assert.equal(response.toast.type, 'success');
      assert.equal(saved.get('oc_model').model, 'model-b');
      assert.ok(JSON.stringify(response.card.data).includes('模型已切换'));

      handlers.message({
        messageId: 'om-2',
        chatType: 'p2p',
        chatId: 'oc_model',
        senderId: 'owner',
        senderName: '本人',
        content: 'hello',
        resources: [],
      });
      const start = Date.now();
      while (streams.length === 0) {
        if (Date.now() - start > 3000) throw new Error('等待运行任务超时');
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      await streams[0];
      const captured = JSON.parse(readFileSync(capture, 'utf8'));
      assert.ok(captured.args.includes('--patch'));
      assert.match(captured.patch, /model: "model-b"/);
      assert.ok(JSON.stringify(cards.at(-1)).includes('model-b'));
    } finally {
      bridge.shutdown();
    }
  } finally {
    if (prevCapture === undefined) delete process.env.CAPTURE_FILE;
    else process.env.CAPTURE_FILE = prevCapture;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('DSH：访客和任务轮等待实际守卫确认，缺失或工具不全不能交付输入', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-guard-ready-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [ready, restricted, allowed] of [[null, false, false], [[], true, false], [[], false, true], [['task_query'], true, true]]) {
    const executable = makeFakeDsh(dir, `
      const fs = require('node:fs');
      process.stdin.on('data', chunk => process.stdout.write(JSON.stringify({ type:'echo', text:String(chunk) })+'\\n'));
      const ready = ${JSON.stringify(ready)};
      if (ready) fs.writeSync(3, JSON.stringify({ ready: true, tools:ready })+'\\n');
      else setTimeout(() => process.exit(0), 80);
    `);
    const events = [];
    const run = runDshTask({ home: dir, executable, installDir: dir }, {
      role: restricted ? 'owner' : 'guest', guard: { role: restricted ? 'owner' : 'guest' },
      runEnv: restricted ? { LARK_BRIDGE_TASK_ONLY: '1', LARK_BRIDGE_PLUGIN_TOOLS: '[{"name":"task_query"}]' } : {},
      task: 'private input', cwd: dir, onEvent: event => events.push(event),
    });
    const exit = await run.done;
    assert.equal(events.length, allowed ? 1 : 0);
    if (!allowed) assert.match(exit.spawnError, /守卫|工具/);
    else assert.equal(events[0].text, 'private input');
  }
});
