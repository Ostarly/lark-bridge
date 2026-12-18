import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { resolveProfile, resolveProfileName, resolveRootDir } from '../src/profiles.js';

test('默认 profile 使用根状态目录', () => {
  const p = resolveProfile({}, {});
  assert.equal(p.name, 'default');
  assert.equal(p.rootDir, join(homedir(), '.lark-dsh-bridge'));
  assert.equal(p.stateDir, p.rootDir);
  assert.equal(p.isDefault, true);
});

test('命名 profile 使用 profiles/<name>，根目录可由环境变量覆盖', () => {
  const root = mkdtempSync(join(tmpdir(), 'lb-prof-'));
  try {
    const p = resolveProfile('claude', { LARK_DSH_BRIDGE_HOME: root });
    assert.equal(p.name, 'claude');
    assert.equal(p.rootDir, root);
    assert.equal(p.stateDir, join(root, 'profiles', 'claude'));
    assert.equal(p.isDefault, false);

    const fromEnv = resolveProfile(undefined, {
      LARK_DSH_BRIDGE_HOME: root,
      LARK_BRIDGE_PROFILE: 'codex',
    });
    assert.equal(fromEnv.name, 'codex');
    assert.equal(fromEnv.stateDir, join(root, 'profiles', 'codex'));

    const rootDir = resolveRootDir({ LARK_DSH_BRIDGE_HOME: root });
    assert.equal(rootDir, root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('非法 profile 名称被拒绝', () => {
  for (const bad of ['../x', 'a/b', 'a b', '', 'a'.repeat(65), '.hidden']) {
    assert.throws(() => resolveProfileName(bad, {}), /无效的 profile/);
  }
  assert.equal(resolveProfileName('official_bot-2', {}), 'official_bot-2');
});
