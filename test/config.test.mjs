import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadConfig } from '../src/config.js';

function withConfig(raw) {
  const dir = mkdtempSync(join(tmpdir(), 'lb-cfg-'));
  writeFileSync(
    join(dir, 'config.json'),
    JSON.stringify({
      appId: 'cli_test',
      appSecret: 'secret-test',
      workspace: dir,
      ...raw,
    }),
  );
  return dir;
}

test('loadConfig：timeouts 默认值、显式值与非法值', () => {
  const prevConfig = process.env.LARK_DSH_BRIDGE_CONFIG;
  const prevApp = process.env.LARK_DSH_APP_ID;
  const prevSecret = process.env.LARK_DSH_APP_SECRET;
  delete process.env.LARK_DSH_BRIDGE_CONFIG;
  delete process.env.LARK_DSH_APP_ID;
  delete process.env.LARK_DSH_APP_SECRET;
  const dirs = [];
  try {
    let dir = withConfig({});
    dirs.push(dir);
    assert.deepEqual(loadConfig(dir).timeouts, { idleMinutes: 30, maxTurnMinutes: 240 });

    dir = withConfig({ timeouts: { idleMinutes: 0, maxTurnMinutes: 5 } });
    dirs.push(dir);
    assert.deepEqual(loadConfig(dir).timeouts, { idleMinutes: 0, maxTurnMinutes: 5 });

    dir = withConfig({ timeouts: { idleMinutes: -1, maxTurnMinutes: 'x' } });
    dirs.push(dir);
    assert.deepEqual(loadConfig(dir).timeouts, { idleMinutes: 30, maxTurnMinutes: 240 });
  } finally {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    if (prevConfig !== undefined) process.env.LARK_DSH_BRIDGE_CONFIG = prevConfig;
    if (prevApp !== undefined) process.env.LARK_DSH_APP_ID = prevApp;
    if (prevSecret !== undefined) process.env.LARK_DSH_APP_SECRET = prevSecret;
  }
});

test('loadConfig：attachments / notify 默认值与显式值', () => {
  const prevConfig = process.env.LARK_DSH_BRIDGE_CONFIG;
  const prevApp = process.env.LARK_DSH_APP_ID;
  const prevSecret = process.env.LARK_DSH_APP_SECRET;
  delete process.env.LARK_DSH_BRIDGE_CONFIG;
  delete process.env.LARK_DSH_APP_ID;
  delete process.env.LARK_DSH_APP_SECRET;
  const dirs = [];
  try {
    let dir = withConfig({});
    dirs.push(dir);
    let cfg = loadConfig(dir);
    assert.deepEqual(cfg.attachments, {
      maxInboundMb: 50,
      maxOutboundMb: 50,
      maxTotalMb: 100,
      maxPerMessage: 10,
      ttlDays: 7,
    });
    assert.equal(cfg.notify.groupOnFinish, 'all');

    dir = withConfig({
      attachments: { maxInboundMb: 20, maxOutboundMb: 30, maxTotalMb: 40, maxPerMessage: 5, ttlDays: 2 },
      notify: { groupOnFinish: 'success' },
    });
    dirs.push(dir);
    cfg = loadConfig(dir);
    assert.deepEqual(cfg.attachments, {
      maxInboundMb: 20,
      maxOutboundMb: 30,
      maxTotalMb: 40,
      maxPerMessage: 5,
      ttlDays: 2,
    });
    assert.equal(cfg.notify.groupOnFinish, 'success');

    dir = withConfig({ attachments: { maxPerMessage: 0 }, notify: { groupOnFinish: 'bogus' } });
    dirs.push(dir);
    cfg = loadConfig(dir);
    assert.equal(cfg.attachments.maxPerMessage, 10);
    assert.equal(cfg.notify.groupOnFinish, 'all');
    assert.equal(cfg.guest.openAllGroups, true);
    assert.deepEqual(cfg.guest.autoApprove, []);

    dir = withConfig({ guest: { openAllGroups: false } });
    dirs.push(dir);
    assert.equal(loadConfig(dir).guest.openAllGroups, false);

    dir = withConfig({
      guest: {
        autoApprove: [
          { chatId: 'oc_meta', openId: 'ou_cao', label: '曹博' },
          { chatId: 'oc_meta' },
          { openId: 'ou_cao' },
        ],
      },
    });
    dirs.push(dir);
    assert.deepEqual(loadConfig(dir).guest.autoApprove, [
      { chatId: 'oc_meta', openId: 'ou_cao', label: '曹博' },
    ]);
  } finally {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    if (prevConfig !== undefined) process.env.LARK_DSH_BRIDGE_CONFIG = prevConfig;
    if (prevApp !== undefined) process.env.LARK_DSH_APP_ID = prevApp;
    if (prevSecret !== undefined) process.env.LARK_DSH_APP_SECRET = prevSecret;
  }
});

test('loadConfig：relay 默认值与显式值', () => {
  const prevConfig = process.env.LARK_DSH_BRIDGE_CONFIG;
  const prevApp = process.env.LARK_DSH_APP_ID;
  const prevSecret = process.env.LARK_DSH_APP_SECRET;
  delete process.env.LARK_DSH_BRIDGE_CONFIG;
  delete process.env.LARK_DSH_APP_ID;
  delete process.env.LARK_DSH_APP_SECRET;
  const dirs = [];
  try {
    let dir = withConfig({});
    dirs.push(dir);
    let cfg = loadConfig(dir);
    assert.deepEqual(cfg.relay, {
      enabled: true,
      secretFile: undefined,
      peers: undefined,
      timeoutMs: 300000,
      maxDepth: 2,
      maxResponseChars: 12000,
      maxTaskChars: 1500,
    });

    dir = withConfig({
      relay: {
        enabled: false,
        secretFile: '~/relay.secret',
        peers: [' bot2 ', 'bot2', '*', 'bot3'],
        timeoutMs: 60000,
        maxDepth: 3,
        maxResponseChars: 5000,
        maxTaskChars: 1200,
      },
    });
    dirs.push(dir);
    cfg = loadConfig(dir);
    assert.deepEqual(cfg.relay, {
      enabled: false,
      secretFile: '~/relay.secret',
      peers: ['bot2', '*', 'bot3'],
      timeoutMs: 60000,
      maxDepth: 3,
      maxResponseChars: 5000,
      maxTaskChars: 1200,
    });
  } finally {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    if (prevConfig !== undefined) process.env.LARK_DSH_BRIDGE_CONFIG = prevConfig;
    if (prevApp !== undefined) process.env.LARK_DSH_APP_ID = prevApp;
    if (prevSecret !== undefined) process.env.LARK_DSH_APP_SECRET = prevSecret;
  }
});

test('loadConfig：linear 默认关闭与显式配置', () => {
  const prevConfig = process.env.LARK_DSH_BRIDGE_CONFIG;
  const prevApp = process.env.LARK_DSH_APP_ID;
  const prevSecret = process.env.LARK_DSH_APP_SECRET;
  delete process.env.LARK_DSH_BRIDGE_CONFIG;
  delete process.env.LARK_DSH_APP_ID;
  delete process.env.LARK_DSH_APP_SECRET;
  const dirs = [];
  try {
    let dir = withConfig({});
    dirs.push(dir);
    let cfg = loadConfig(dir);
    assert.equal(cfg.linear.configured, false);
    assert.equal(cfg.linear.enabled, false);
    assert.equal(cfg.linear.apiKeyEnv, 'LINEAR_API_KEY');
    assert.equal(cfg.linear.assignee, 'none');
    assert.equal(cfg.linear.resultExcerptChars, 1500);
    assert.equal(cfg.linear.endpoint, 'https://api.linear.app/graphql');

    dir = withConfig({
      linear: {
        enabled: true,
        team: 'AI Bots',
        project: 'DSH',
        states: { inProgress: 'Started', bad: 1 },
        labels: ['lark', 'lark', '', 3],
        assignee: 'viewer',
        resultExcerptChars: 500,
        endpoint: 'http://127.0.0.1:1234/graphql',
        apiKeyFile: '~/linear.secret',
        apiKeyEnv: 'MY_LINEAR_KEY',
      },
    });
    dirs.push(dir);
    cfg = loadConfig(dir);
    assert.equal(cfg.linear.configured, true);
    assert.equal(cfg.linear.enabled, true);
    assert.equal(cfg.linear.team, 'AI Bots');
    assert.equal(cfg.linear.project, 'DSH');
    assert.deepEqual(cfg.linear.states, { inProgress: 'Started' });
    assert.deepEqual(cfg.linear.labels, ['lark']);
    assert.equal(cfg.linear.assignee, 'viewer');
    assert.equal(cfg.linear.resultExcerptChars, 500);
    assert.equal(cfg.linear.endpoint, 'http://127.0.0.1:1234/graphql');
    assert.equal(cfg.linear.apiKeyFile, '~/linear.secret');
    assert.equal(cfg.linear.apiKeyEnv, 'MY_LINEAR_KEY');

    dir = withConfig({ linear: { enabled: false } });
    dirs.push(dir);
    cfg = loadConfig(dir);
    assert.equal(cfg.linear.configured, true);
    assert.equal(cfg.linear.enabled, false);
  } finally {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    if (prevConfig !== undefined) process.env.LARK_DSH_BRIDGE_CONFIG = prevConfig;
    if (prevApp !== undefined) process.env.LARK_DSH_APP_ID = prevApp;
    if (prevSecret !== undefined) process.env.LARK_DSH_APP_SECRET = prevSecret;
  }
});

test('loadConfig：agent 类型与 Claude profile 配置', () => {
  const prevConfig = process.env.LARK_DSH_BRIDGE_CONFIG;
  const prevApp = process.env.LARK_DSH_APP_ID;
  const prevSecret = process.env.LARK_DSH_APP_SECRET;
  delete process.env.LARK_DSH_BRIDGE_CONFIG;
  delete process.env.LARK_DSH_APP_ID;
  delete process.env.LARK_DSH_APP_SECRET;
  const dirs = [];
  try {
    let dir = withConfig({});
    dirs.push(dir);
    let cfg = loadConfig(dir);
    assert.equal(cfg.agent, 'dsh');
    assert.deepEqual(cfg.claude, { executable: undefined, configDir: undefined, model: undefined });

    dir = withConfig({
      agent: 'Claude',
      claude: { executable: '~/bin/claude', configDir: '~/claude-cfg', model: 'claude-model' },
    });
    dirs.push(dir);
    cfg = loadConfig(dir);
    assert.equal(cfg.agent, 'claude');
    assert.equal(cfg.claude.executable, join(homedir(), 'bin/claude'));
    assert.equal(cfg.claude.configDir, join(homedir(), 'claude-cfg'));
    assert.equal(cfg.claude.model, 'claude-model');

    dir = withConfig({ agent: 'unknown' });
    dirs.push(dir);
    assert.throws(() => loadConfig(dir), /agent 必须是/);
  } finally {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
    if (prevConfig !== undefined) process.env.LARK_DSH_BRIDGE_CONFIG = prevConfig;
    if (prevApp !== undefined) process.env.LARK_DSH_APP_ID = prevApp;
    if (prevSecret !== undefined) process.env.LARK_DSH_APP_SECRET = prevSecret;
  }
});
