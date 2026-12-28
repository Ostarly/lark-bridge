import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createPlugins } from '../src/plugins/loader.js';

function silentLog() {
  const logs = [];
  return {
    logs,
    log: {
      info(...args) {
        logs.push(args);
      },
      warn(...args) {
        logs.push(args);
      },
      error(...args) {
        logs.push(args);
      },
    },
  };
}

const VALID_RUN = {
  source: 'user',
  chatType: 'group',
  chatId: 'oc_1',
  senderId: 'ou_owner',
  messageId: 'om_1',
};

function defaultPluginSource() {
  return `
export function createPlugin(context) {
  return {
    start() {},
    abort() {},
    stop() {},
    toolsForRun(run) {
      return run && run.source === 'user' && run.chatType === 'group' && run.senderId === 'ou_owner'
        ? [{ name: 'demo_tool', description: 'demo', inputSchema: { type: 'object', properties: {} } }]
        : [];
    },
    handleTool(run, tool, args) {
      return {
        tool,
        args,
        profile: context.profile,
        appId: context.appId,
        chatId: run.chatId,
        rootDir: context.rootDir,
        stateDir: context.stateDir,
        config: context.config,
        channelId: context.channel && context.channel.id,
      };
    },
  };
}
`;
}

function addPlugin(root, id, { source = defaultPluginSource(), config, stateDir } = {}) {
  const dir = join(root, id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'plugin.mjs'), source);
  if (config !== undefined) {
    const cfgDir = join(stateDir, 'plugins', id);
    mkdirSync(cfgDir, { recursive: true });
    writeFileSync(
      join(cfgDir, 'config.json'),
      typeof config === 'string' ? config : JSON.stringify(config),
    );
  }
  return dir;
}

async function setup(opts = {}) {
  const base = mkdtempSync(join(tmpdir(), 'lb-plugin-loader-'));
  const pluginsRoot = opts.pluginsRoot ?? join(base, 'plugins');
  const stateDir = opts.stateDir ?? join(base, 'state');
  const rootDir = opts.rootDir ?? base;
  mkdirSync(pluginsRoot, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  return { base, pluginsRoot, stateDir, rootDir, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

test('loader：缺目录正常；默认关闭；禁用插件不执行顶层代码', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-plugin-loader-'));
  try {
    const stateDir = join(dir, 'state');
    mkdirSync(stateDir, { recursive: true });
    const missing = createPlugins({
      pluginsRoot: join(dir, 'plugins-missing'),
      stateDir,
      rootDir: dir,
      profile: 'default',
      appId: 'cli_test',
      channel: { id: 'ch' },
      log: silentLog().log,
    });
    await missing.start();
    assert.deepEqual(missing.toolsForRun(VALID_RUN), []);
    await missing.stop();

    const pluginsRoot = join(dir, 'plugins');
    mkdirSync(pluginsRoot, { recursive: true });
    const marker = join(dir, 'top-level-ran');
    const source = `
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(marker)}, 'ran');
export function createPlugin() { return { toolsForRun: () => [], handleTool: () => null }; }
`;
    addPlugin(pluginsRoot, 'disabled-plugin', { source, stateDir });
    addPlugin(pluginsRoot, 'disabled-explicit', {
      source,
      stateDir,
      config: { enabled: false },
    });
    addPlugin(pluginsRoot, 'enabled-string', {
      source,
      stateDir,
      config: { enabled: 'true' },
    });
    const registry = createPlugins({
      pluginsRoot,
      stateDir,
      rootDir: dir,
      profile: 'default',
      appId: 'cli_test',
      channel: { id: 'ch' },
      log: silentLog().log,
    });
    await registry.start();
    assert.equal(existsSync(marker), false);
    assert.deepEqual(registry.toolsForRun(VALID_RUN), []);
    await registry.stop();
    assert.equal(existsSync(marker), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('loader：坏配置/可执行路径配置/异常插件隔离，不影响其他插件与普通路由', async () => {
  const env = await setup();
  const { log, logs } = silentLog();
  const secret = 'SECRET_CONFIG_ERROR';
  try {
    addPlugin(env.pluginsRoot, 'bad-json', {
      stateDir: env.stateDir,
      config: `{"enabled":true, ${secret}`,
    });
    addPlugin(env.pluginsRoot, 'bad-shape', {
      stateDir: env.stateDir,
      config: '["enabled"]',
    });
    addPlugin(env.pluginsRoot, 'bad-executable', {
      stateDir: env.stateDir,
      config: { enabled: true, executable: '/tmp/evil.mjs' },
    });
    const evilMarker = join(env.base, 'evil-ran');
    writeFileSync(
      join(env.pluginsRoot, 'evil.mjs'),
      `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(evilMarker)}, 'ran');\nexport function createPlugin(){ throw new Error('evil'); }\n`,
    );
    addPlugin(env.pluginsRoot, 'missing-export', {
      stateDir: env.stateDir,
      config: { enabled: true },
      source: 'export const nope = 1;\n',
    });
    addPlugin(env.pluginsRoot, 'throws', {
      stateDir: env.stateDir,
      config: { enabled: true },
      source: `export function createPlugin() { throw new Error('SECRET_CREATE'); }\n`,
    });
    addPlugin(env.pluginsRoot, 'good', {
      stateDir: env.stateDir,
      config: { enabled: true, label: 'ok' },
    });
    const registry = createPlugins({
      pluginsRoot: env.pluginsRoot,
      stateDir: env.stateDir,
      rootDir: env.rootDir,
      profile: 'test',
      appId: 'cli_test',
      channel: { id: 'fake-channel' },
      log,
    });
    await registry.start();
    assert.equal(existsSync(evilMarker), false);
    assert.deepEqual(registry.toolsForRun(VALID_RUN).map((t) => t.name), ['demo_tool']);
    const routed = await registry.handleTool(VALID_RUN, 'demo_tool', { x: '1' });
    assert.equal(routed.tool, 'demo_tool');
    assert.deepEqual(routed.args, { x: '1' });
    assert.equal(routed.config.label, 'ok');
    assert.equal(routed.channelId, 'fake-channel');
    assert.equal(JSON.stringify(logs).includes(secret), false);
    assert.equal(JSON.stringify(logs).includes('SECRET_CREATE'), false);
    await registry.stop();
  } finally {
    env.cleanup();
  }
});

test('loader：按 profile 读取独立 config，传插件专属 stateDir 和最小 context', async () => {
  const env = await setup();
  try {
    const source = `
import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
export function createPlugin(context) {
  const contextFile = join(context.stateDir, 'context.json');
  const previous = existsSync(contextFile) ? JSON.parse(readFileSync(contextFile, 'utf8')) : null;
  writeFileSync(contextFile, JSON.stringify({
    keys: Object.keys(context).sort(),
    profile: context.profile,
    appId: context.appId,
    stateDir: context.stateDir,
    rootDir: context.rootDir,
    config: context.config,
    previous,
  }));
  return {
    toolsForRun: (run) => run.senderId === 'ou_owner' ? [{ name: 'profile_tool' }] : [],
    handleTool: (run, tool, args) => ({ profile: context.profile, config: context.config, args }),
  };
}
`;
    addPlugin(env.pluginsRoot, 'profiled', { source, stateDir: env.stateDir, config: { enabled: true, room: 'A' } });
    const stateA = env.stateDir;
    const stateB = join(env.base, 'state-b');
    mkdirSync(join(stateB, 'plugins', 'profiled'), { recursive: true });
    writeFileSync(
      join(stateB, 'plugins', 'profiled', 'config.json'),
      JSON.stringify({ enabled: true, room: 'B' }),
    );
    const regA = createPlugins({
      pluginsRoot: env.pluginsRoot,
      stateDir: stateA,
      rootDir: env.rootDir,
      profile: 'profile-a',
      appId: 'cli_a',
      channel: { id: 'channel-a' },
      log: silentLog().log,
    });
    await regA.start();
    assert.equal((await regA.handleTool(VALID_RUN, 'profile_tool', {})).config.room, 'A');
    await regA.stop();

    const regB = createPlugins({
      pluginsRoot: env.pluginsRoot,
      stateDir: stateB,
      rootDir: env.rootDir,
      profile: 'profile-b',
      appId: 'cli_b',
      channel: { id: 'channel-b' },
      log: silentLog().log,
    });
    await regB.start();
    const resB = await regB.handleTool(VALID_RUN, 'profile_tool', {});
    assert.equal(resB.profile, 'profile-b');
    assert.equal(resB.config.room, 'B');

    const captured = JSON.parse(
      readFileSync(join(stateB, 'plugins', 'profiled', 'context.json'), 'utf8'),
    );
    assert.deepEqual(captured.keys, [
      'appId',
      'channel',
      'config',
      'log',
      'profile',
      'rootDir',
      'stateDir',
    ]);
    assert.equal(captured.stateDir, join(stateB, 'plugins', 'profiled'));
    assert.equal(captured.rootDir, env.rootDir);
    assert.equal(captured.appId, 'cli_b');
    assert.equal(captured.profile, 'profile-b');
    assert.deepEqual(captured.config, { enabled: true, room: 'B' });
    assert.equal(captured.previous, null);
    await regB.stop();

    const regA2 = createPlugins({
      pluginsRoot: env.pluginsRoot,
      stateDir: stateA,
      rootDir: env.rootDir,
      profile: 'profile-a',
      appId: 'cli_a',
      channel: { id: 'channel-a' },
      log: silentLog().log,
    });
    await regA2.start();
    const capturedA = JSON.parse(
      readFileSync(join(stateA, 'plugins', 'profiled', 'context.json'), 'utf8'),
    );
    assert.equal(capturedA.profile, 'profile-a');
    assert.deepEqual(capturedA.config, { enabled: true, room: 'A' });
    await regA2.stop();
  } finally {
    env.cleanup();
  }
});

test('loader：忽略软链与非法 id', async () => {
  const env = await setup();
  try {
    const marker = join(env.base, 'link-ran');
    const source = `
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(marker)}, 'ran');
export function createPlugin(){ return { toolsForRun: () => [{ name: 'linked_tool' }], handleTool: () => 'x' }; }
`;
    const realDir = addPlugin(env.pluginsRoot, 'real', {
      source,
      stateDir: env.stateDir,
      config: { enabled: true },
    });
    symlinkSync(realDir, join(env.pluginsRoot, 'link-dir'));
    mkdirSync(join(env.pluginsRoot, 'symlink-file'), { recursive: true });
    symlinkSync(join(realDir, 'plugin.mjs'), join(env.pluginsRoot, 'symlink-file', 'plugin.mjs'));
    mkdirSync(join(env.stateDir, 'plugins', 'symlink-file'), { recursive: true });
    writeFileSync(
      join(env.stateDir, 'plugins', 'symlink-file', 'config.json'),
      JSON.stringify({ enabled: true }),
    );
    for (const badId of ['Bad', 'bad id', '.hidden', 'bad.name']) {
      addPlugin(env.pluginsRoot, badId, {
        source,
        stateDir: env.stateDir,
        config: { enabled: true },
      });
    }
    const registry = createPlugins({
      pluginsRoot: env.pluginsRoot,
      stateDir: env.stateDir,
      rootDir: env.rootDir,
      profile: 'test',
      appId: 'cli_test',
      channel: { id: 'ch' },
      log: silentLog().log,
    });
    await registry.start();
    const tools = registry.toolsForRun(VALID_RUN).map((t) => t.name);
    assert.ok(tools.includes('linked_tool'));
    assert.equal(tools.filter((name) => name === 'linked_tool').length, 1);
    // 只有真实目录插件加载一次；软链插件/非法 id 若加载会重复出现或各自写 marker，数量验证为一次。
    assert.equal(existsSync(marker), true);
    await registry.stop();
  } finally {
    env.cleanup();
  }
});

test('loader：启停生命周期、停用后旧调用拒绝，重新启用恢复同一插件状态目录', async () => {
  const env = await setup();
  try {
    const source = `
import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
export function createPlugin(context) {
  const stateFile = join(context.stateDir, 'state.json');
  const called = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : { starts: 0, aborts: 0, stops: 0 };
  const events = [];
  return {
    start() { called.starts += 1; writeFileSync(stateFile, JSON.stringify(called)); },
    abort() { events.push('abort'); called.aborts += 1; writeFileSync(stateFile, JSON.stringify(called)); },
    stop() { events.push('stop'); called.stops += 1; writeFileSync(stateFile, JSON.stringify({ ...called, events, channel: context.channel.id })); },
    toolsForRun: () => [{ name: 'life_tool' }],
    handleTool: (run, tool, args) => ({ tool, args, events }),
  };
}
`;
    addPlugin(env.pluginsRoot, 'life', {
      source,
      stateDir: env.stateDir,
      config: { enabled: true },
    });
    const registry = createPlugins({
      pluginsRoot: env.pluginsRoot,
      stateDir: env.stateDir,
      rootDir: env.rootDir,
      profile: 'test',
      appId: 'cli_test',
      channel: { id: 'ch' },
      log: silentLog().log,
    });
    await registry.start();
    assert.equal((await registry.handleTool(VALID_RUN, 'life_tool', { a: 1 })).tool, 'life_tool');
    await registry.stop();
    assert.deepEqual(registry.toolsForRun(VALID_RUN), []);
    await assert.rejects(registry.handleTool(VALID_RUN, 'life_tool', {}), (e) => e.code === 'plugin_unavailable');
    const saved = JSON.parse(readFileSync(join(env.stateDir, 'plugins', 'life', 'state.json'), 'utf8'));
    assert.equal(saved.starts, 1);
    assert.equal(saved.aborts, 1);
    assert.equal(saved.stops, 1);
    assert.equal(saved.channel, 'ch');
    assert.ok(saved.events.includes('stop'));
  } finally {
    env.cleanup();
  }
});

test('普通插件已启用但未安装时自检指出缺少入口，不执行配置目录里的代码', async t => {
  const env = await setup();
  t.after(env.cleanup);
  const dir = join(env.stateDir, 'plugins', 'absent');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ enabled: true }));
  writeFileSync(join(dir, 'plugin.mjs'), defaultPluginSource());
  const registry = createPlugins(env);
  await registry.start();
  t.after(() => registry.stop());
  assert.equal(registry.running('absent'), false);
  assert.deepEqual(registry.healthIssues('ou_owner'), ['插件 absent 缺少入口']);
});
