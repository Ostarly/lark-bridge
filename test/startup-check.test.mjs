import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkStartup } from '../src/startup-check.js';

function setup() {
  const sent = [];
  const agent = {
    type: 'dsh',
    runTask(options) {
      assert.equal(options.probe, true);
      assert.equal(options.task, undefined);
      return { done: Promise.resolve({ code: 0 }) };
    },
  };
  return {
    sent, agent, ownerId: 'ou_test', profile: 'test', log: { warn() {}, info() {} },
    pluginRegistry: { start: async () => true, running: () => true },
    channel: { send: async (id, message) => sent.push({ id, message }) },
  };
}

test('启动自检：模型选择还在但导入注册丢失时仅告警本人，不发模型请求', async (t) => {
  const opts = setup();
  const home = mkdtempSync(join(tmpdir(), 'lb-health-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const profile = join(home, 'profiles/headless');
  mkdirSync(profile, { recursive: true });
  opts.agent.dsh = { home, provider: 'magpie' };
  writeFileSync(join(home, 'settings.yaml.imported'), 'PRIVATE_EXAMPLE');
  const patch = join(profile, 'cordis.patch.yml');
  const base = '- id: agent-default-model\n  config: { provider: magpie, model: m1 }\n';
  writeFileSync(patch, base);
  assert.equal(await checkStartup(opts), false);
  assert.equal(opts.sent.length, 1);
  assert.equal(opts.sent[0].id, 'ou_test');
  assert.match(opts.sent[0].message.markdown, /模型/);
  assert.doesNotMatch(JSON.stringify(opts.sent), /PRIVATE_EXAMPLE/);
  writeFileSync(patch, base + '- id: llm-pi-ai\n  config: { providers: { magpie: { models: [{id: m1}] } } }\n');
  assert.equal(await checkStartup(opts), true);
  assert.equal(opts.sent.length, 1);
});

test('启动自检：插件局部失败与守卫异常合并告警，不传出异常原文', async () => {
  const opts = setup();
  opts.pluginRegistry.healthIssues = () => ['插件未能启动'];
  opts.agent.runTask = () => { throw new Error('PRIVATE_EXAMPLE'); };
  assert.equal(await checkStartup(opts), false);
  assert.equal(opts.sent.length, 1);
  assert.match(opts.sent[0].message.markdown, /插件.*守卫/);
  assert.doesNotMatch(JSON.stringify(opts.sent), /PRIVATE_EXAMPLE/);
});


test('普通插件加载失败也要报告，异常原文不外发', async () => {
  const { createPluginRegistry } = await import('../src/plugins/registry.js');
  const opts = setup();
  opts.pluginRegistry = createPluginRegistry({ entries: [
    { id: 'demo', enabled: true, load() { throw new Error('PRIVATE_EXAMPLE'); } },
  ] });
  assert.equal(await checkStartup(opts), false);
  assert.match(opts.sent[0].message.markdown, /demo/);
  assert.doesNotMatch(opts.sent[0].message.markdown, /PRIVATE_EXAMPLE/);
  await opts.pluginRegistry.stop();
});
