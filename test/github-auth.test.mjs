import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  findGhBinary,
  loadTokenConfig,
  normalizePattern,
  normalizeRepo,
  normalizeToken,
  resolveGithubToken,
  saveTokenConfig,
  tokenConfigPath,
} from '../src/github-auth.js';

const GITHUB_BIN = fileURLToPath(new URL('../bin/lark-bridge-github', import.meta.url));
const TOKEN = 'github_pat_abcdefghijklmnopqrstuvwxyz0123456789';

test('github-auth：仓库名/规则/token 归一化与校验', () => {
  assert.equal(normalizeRepo('Ostarly/lark-bridge'), 'Ostarly/lark-bridge');
  assert.equal(normalizeRepo('git@github.com:Ostarly/lark-bridge.git'), 'Ostarly/lark-bridge');
  assert.equal(normalizeRepo('https://github.com/Ostarly/lark-bridge.git'), 'Ostarly/lark-bridge');
  assert.equal(normalizePattern('Ostarly/lark-bridge'), 'ostarly/lark-bridge');
  assert.equal(normalizePattern('Ostarly/*'), 'ostarly/*');
  assert.equal(normalizePattern('*'), '*');
  assert.throws(() => normalizePattern('a/b/c'));
  assert.throws(() => normalizePattern('a b/c'));
  assert.throws(() => normalizeRepo(''));
  assert.equal(normalizeToken(`  ${TOKEN}\n`), TOKEN);
  assert.throws(() => normalizeToken(''));
  assert.throws(() => normalizeToken('short'));
  assert.throws(() => normalizeToken(`${TOKEN}\nmore`));
});

test('github-auth：按 精确 > owner/* > * 选 token', () => {
  const config = {
    version: 1,
    patterns: {
      '*': 'token-star-0000000000000000',
      'ostarly/*': 'token-owner-000000000000000',
      'ostarly/lark-bridge': 'token-exact-000000000000000',
    },
  };
  assert.equal(
    resolveGithubToken(config, 'Ostarly/Lark-Bridge').pattern,
    'ostarly/lark-bridge',
  );
  assert.equal(
    resolveGithubToken(config, 'Ostarly/other').pattern,
    'ostarly/*',
  );
  assert.equal(resolveGithubToken(config, 'someone/else').pattern, '*');
  assert.equal(resolveGithubToken({ patterns: { 'ostarly/*': TOKEN } }, 'other/repo'), null);
});

test('github-auth：配置读写保持 600 权限', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-gh-'));
  try {
    const stateDir = join(dir, 'state');
    assert.deepEqual(loadTokenConfig(stateDir), { version: 1, patterns: {} });
    saveTokenConfig(stateDir, { patterns: { 'ostarly/lark-bridge': TOKEN } });
    const file = tokenConfigPath(stateDir);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(loadTokenConfig(stateDir).patterns['ostarly/lark-bridge'], TOKEN);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('lark-bridge-github CLI：set/list/resolve/remove 且不回显 token', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-gh-cli-'));
  try {
    const stateDir = join(dir, 'state');
    const env = { ...process.env, LARK_DSH_BRIDGE_HOME: stateDir };
    const tokenFile = join(dir, 'token.txt');
    writeFileSync(tokenFile, `${TOKEN}\n`);
    const setOut = execFileSync(
      process.execPath,
      [GITHUB_BIN, 'set', 'Ostarly/lark-bridge', '--token-file', tokenFile],
      { env, encoding: 'utf8' },
    );
    assert.ok(setOut.includes('ostarly/lark-bridge'));
    assert.ok(!setOut.includes(TOKEN));

    const listOut = execFileSync(process.execPath, [GITHUB_BIN, 'list'], { env, encoding: 'utf8' });
    assert.ok(listOut.includes('- ostarly/lark-bridge'));
    assert.ok(!listOut.includes(TOKEN));

    const resolveOut = execFileSync(
      process.execPath,
      [GITHUB_BIN, 'resolve', '--repo', 'Ostarly/lark-bridge'],
      { env, encoding: 'utf8' },
    );
    assert.ok(resolveOut.includes('命中规则：ostarly/lark-bridge'));
    assert.ok(!resolveOut.includes(TOKEN));

    execFileSync(process.execPath, [GITHUB_BIN, 'remove', 'Ostarly/lark-bridge'], {
      env,
      encoding: 'utf8',
    });
    assert.deepEqual(loadTokenConfig(stateDir), { version: 1, patterns: {} });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('findGhBinary：优先 LARK_BRIDGE_GH，其次 stateDir/bin/gh', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-gh-bin-'));
  try {
    const stateDir = join(dir, 'state');
    const binDir = join(stateDir, 'bin');
    const stateGh = join(binDir, 'gh');
    const envGh = join(dir, 'custom-gh');
    assert.equal(findGhBinary({ stateDir, env: { PATH: '' }, homeDir: dir }), null);

    mkdirSync(binDir, { recursive: true });
    writeFileSync(stateGh, '#!/bin/sh\n');
    chmodSync(stateGh, 0o755);
    assert.equal(findGhBinary({ stateDir, env: { PATH: '' }, homeDir: dir }), stateGh);

    writeFileSync(envGh, '#!/bin/sh\n');
    chmodSync(envGh, 0o755);
    assert.equal(
      findGhBinary({ stateDir, env: { PATH: '', LARK_BRIDGE_GH: envGh }, homeDir: dir }),
      envGh,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
