import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildPlist,
  defaultPathEnv,
  installService,
  plistPath,
  serviceLabel,
} from '../src/service.js';

test('serviceLabel / plistPath', () => {
  assert.equal(serviceLabel('default'), 'com.ostarly.lark-bridge.default');
  assert.equal(
    plistPath('claude', { homeDir: '/Users/test' }),
    '/Users/test/Library/LaunchAgents/com.ostarly.lark-bridge.claude.plist',
  );
});

test('buildPlist：标签、启动参数、环境、保活与日志路径', () => {
  const stateDir = '/tmp/lb-state';
  const plist = buildPlist({
    profile: 'default',
    stateDir,
    rootDir: '/Users/me/.lark-dsh-bridge',
    repoDir: '/Users/me/lark-dsh-bridge',
    nodePath: '/opt/homebrew/bin/node',
    pathEnv: '/opt/homebrew/bin:/Users/me/lark-dsh-bridge/bin',
    homeDir: '/Users/me',
  });
  assert.ok(plist.includes('<string>com.ostarly.lark-bridge.default</string>'));
  assert.ok(plist.includes('<string>/opt/homebrew/bin/node</string>'));
  assert.ok(plist.includes('<string>/Users/me/lark-dsh-bridge/bin/lark-bridge</string>'));
  assert.ok(plist.includes('<string>run</string>'));
  assert.ok(plist.includes('<string>--profile</string>'));
  assert.ok(plist.includes('<key>LARK_DSH_BRIDGE_HOME</key>'));
  assert.ok(plist.includes('<string>/Users/me/.lark-dsh-bridge</string>'));
  assert.ok(plist.includes('<string>/opt/homebrew/bin:/Users/me/lark-dsh-bridge/bin</string>'));
  assert.ok(plist.includes('<key>KeepAlive</key>'));
  assert.ok(plist.includes('<key>RunAtLoad</key>'));
  assert.ok(plist.includes('<key>ThrottleInterval</key>'));
  assert.ok(plist.includes('/tmp/lb-state/logs/launchd.out.log'));
  assert.ok(plist.includes('/tmp/lb-state/logs/launchd.err.log'));
});

test('buildPlist：XML 转义', () => {
  const plist = buildPlist({
    profile: 'p',
    stateDir: '/tmp/a&b',
    rootDir: '/tmp/a&b',
    repoDir: '/tmp/a&b/repo',
    nodePath: '/tmp/node',
    pathEnv: '/tmp/a&b:/bin',
    homeDir: '/tmp/home',
  });
  assert.ok(plist.includes('/tmp/a&amp;b/repo/bin/lark-bridge'));
  assert.ok(!plist.includes('/tmp/a&b/repo'));
});

test('defaultPathEnv 包含 node 目录、repo/bin 与去重', () => {
  const env = defaultPathEnv({
    nodePath: '/opt/homebrew/bin/node',
    repoDir: '/repo',
    homeDir: '/Users/me',
    envPath: '/usr/bin:/bin',
  });
  const parts = env.split(':');
  assert.equal(parts[0], '/opt/homebrew/bin');
  assert.ok(parts.includes('/repo/bin'));
  assert.ok(parts.includes('/Users/me/.local/bin'));
  assert.equal(parts.filter((x) => x === '/usr/bin').length, 1);
});

test('installService --dry-run 只生成内容，不写 plist 或调用 launchctl', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-svc-'));
  try {
    const stateDir = join(dir, 'state');
    const res = installService({
      profile: 'default',
      stateDir,
      rootDir: dir,
      repoDir: '/repo',
      nodePath: '/opt/homebrew/bin/node',
      pathEnv: '/opt/homebrew/bin:/bin',
      homeDir: dir,
      dryRun: true,
    });
    assert.equal(res.installed, false);
    assert.ok(res.content.includes('com.ostarly.lark-bridge.default'));
    assert.equal(existsSync(join(dir, 'Library', 'LaunchAgents')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
