import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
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
