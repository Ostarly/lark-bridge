import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  apiBase,
  apiHeaders,
  findBinary,
  loadTokenConfig,
  normalizeRulePattern,
  normalizeToken,
  parseRepoRef,
  providerForHost,
  resolveToken,
  saveTokenConfig,
  tokenConfigPath,
} from '../src/git-auth.js';
import { findGhBinary, normalizePattern, normalizeRepo } from '../src/github-auth.js';

const GIT_BIN = fileURLToPath(new URL('../bin/lark-bridge-git', import.meta.url));
const LEGACY_BIN = fileURLToPath(new URL('../bin/lark-bridge-github', import.meta.url));
const TOKEN = 'github_pat_abcdefghijklmnopqrstuvwxyz0123456789';
const GL_TOKEN = 'glpat-abcdefghijklmnopqrstuvwxyz0123456789';

test('git-auth：仓库引用、规则、token 归一化与校验', () => {
  assert.deepEqual(parseRepoRef('Ostarly/lark-bridge'), {
    host: 'github.com',
    path: 'Ostarly/lark-bridge',
  });
  assert.deepEqual(parseRepoRef('git@github.com:Ostarly/lark-bridge.git'), {
    host: 'github.com',
    path: 'Ostarly/lark-bridge',
  });
  assert.deepEqual(parseRepoRef('https://gitlab.sitinai.com/ai/velvet-room.git'), {
    host: 'gitlab.sitinai.com',
    path: 'ai/velvet-room',
  });
  assert.deepEqual(parseRepoRef('gitlab.sitinai.com/ai/velvet-room'), {
    host: 'gitlab.sitinai.com',
    path: 'ai/velvet-room',
  });
  assert.equal(providerForHost('github.com'), 'github');
  assert.equal(providerForHost('gitlab.sitinai.com'), 'gitlab');

  assert.equal(normalizeRulePattern('Ostarly/lark-bridge'), 'github.com/ostarly/lark-bridge');
  assert.equal(normalizeRulePattern('Ostarly/*'), 'github.com/ostarly/*');
  assert.equal(normalizeRulePattern('gitlab.sitinai.com/ai/velvet-room'), 'gitlab.sitinai.com/ai/velvet-room');
  assert.equal(normalizeRulePattern('gitlab.sitinai.com/ai/*'), 'gitlab.sitinai.com/ai/*');
  assert.equal(normalizeRulePattern('gitlab.sitinai.com/*'), 'gitlab.sitinai.com/*');
  assert.equal(normalizeRulePattern('*'), '*');
  assert.throws(() => normalizeRulePattern('a b/c'));
  assert.throws(() => parseRepoRef(''));
  assert.equal(normalizeToken(`  ${TOKEN}\n`), TOKEN);
  assert.throws(() => normalizeToken(''));
  assert.throws(() => normalizeToken('short'));
  assert.throws(() => normalizeToken(`${TOKEN}\nmore`));

  // 兼容旧接口。
  assert.equal(normalizeRepo('Ostarly/lark-bridge'), 'Ostarly/lark-bridge');
  assert.equal(normalizePattern('Ostarly/*'), 'ostarly/*');
});

test('git-auth：按 精确 > 最长前缀通配 > * 选 token', () => {
  const config = {
    version: 1,
    rules: {
      '*': 'token-star-0000000000000000',
      'gitlab.sitinai.com/*': 'token-host-000000000000000',
      'gitlab.sitinai.com/ai/*': 'token-group-00000000000000',
      'gitlab.sitinai.com/ai/velvet-room': 'token-exact-0000000000000',
    },
  };
  assert.equal(
    resolveToken(config, 'gitlab.sitinai.com/ai/velvet-room').pattern,
    'gitlab.sitinai.com/ai/velvet-room',
  );
  assert.equal(
    resolveToken(config, 'gitlab.sitinai.com/ai/other').pattern,
    'gitlab.sitinai.com/ai/*',
  );
  assert.equal(
    resolveToken(config, 'gitlab.sitinai.com/app-ios/velvet-table').pattern,
    'gitlab.sitinai.com/*',
  );
  assert.equal(resolveToken(config, 'github.com/someone/else').pattern, '*');
  assert.equal(
    resolveToken({ rules: { 'github.com/ostarly/*': TOKEN } }, 'github.com/other/repo'),
    null,
  );
});

test('git-auth：配置读写保持 600 权限并兼容旧 github-tokens.json', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-git-'));
  try {
    const stateDir = join(dir, 'state');
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      join(stateDir, 'github-tokens.json'),
      JSON.stringify({ version: 1, patterns: { 'ostarly/lark-bridge': TOKEN } }),
    );
    assert.equal(loadTokenConfig(stateDir).rules['github.com/ostarly/lark-bridge'], TOKEN);
    saveTokenConfig(stateDir, {
      rules: { 'gitlab.sitinai.com/ai/velvet-room': GL_TOKEN },
    });
    const file = tokenConfigPath(stateDir);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    const loaded = loadTokenConfig(stateDir);
    assert.equal(loaded.rules['github.com/ostarly/lark-bridge'], TOKEN);
    assert.equal(loaded.rules['gitlab.sitinai.com/ai/velvet-room'], GL_TOKEN);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('lark-bridge-git CLI：set/list/resolve/remove、旧命令兼容且不回显 token', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-git-cli-'));
  try {
    const stateDir = join(dir, 'state');
    const env = { ...process.env, LARK_DSH_BRIDGE_HOME: stateDir };
    const tokenFile = join(dir, 'token.txt');
    const glTokenFile = join(dir, 'gl-token.txt');
    writeFileSync(tokenFile, `${TOKEN}\n`);
    writeFileSync(glTokenFile, `${GL_TOKEN}\n`);
    execFileSync(process.execPath, [GIT_BIN, 'set', 'Ostarly/lark-bridge', '--token-file', tokenFile], {
      env,
      encoding: 'utf8',
    });
    const setOut = execFileSync(
      process.execPath,
      [GIT_BIN, 'set', 'gitlab.sitinai.com/ai/velvet-room', '--token-file', glTokenFile],
      { env, encoding: 'utf8' },
    );
    assert.ok(setOut.includes('gitlab.sitinai.com/ai/velvet-room'));
    assert.ok(!setOut.includes(GL_TOKEN));

    const listOut = execFileSync(process.execPath, [GIT_BIN, 'list'], { env, encoding: 'utf8' });
    assert.ok(listOut.includes('- github.com/ostarly/lark-bridge'));
    assert.ok(listOut.includes('- gitlab.sitinai.com/ai/velvet-room'));
    assert.ok(!listOut.includes(TOKEN) && !listOut.includes(GL_TOKEN));

    const resolveGh = execFileSync(
      process.execPath,
      [GIT_BIN, 'resolve', '--repo', 'Ostarly/lark-bridge'],
      { env, encoding: 'utf8' },
    );
    assert.ok(resolveGh.includes('命中规则：github.com/ostarly/lark-bridge'));
    assert.ok(resolveGh.includes('平台：github'));
    const resolveGl = execFileSync(
      process.execPath,
      [GIT_BIN, 'resolve', '--repo', 'gitlab.sitinai.com/ai/velvet-room'],
      { env, encoding: 'utf8' },
    );
    assert.ok(resolveGl.includes('命中规则：gitlab.sitinai.com/ai/velvet-room'));
    assert.ok(resolveGl.includes('平台：gitlab'));
    assert.ok(!resolveGh.includes(TOKEN) && !resolveGl.includes(GL_TOKEN));

    const legacyResolve = execFileSync(
      process.execPath,
      [LEGACY_BIN, 'resolve', '--repo', 'Ostarly/lark-bridge'],
      { env, encoding: 'utf8' },
    );
    assert.ok(legacyResolve.includes('命中规则：github.com/ostarly/lark-bridge'));

    execFileSync(process.execPath, [GIT_BIN, 'remove', 'Ostarly/lark-bridge'], {
      env,
      encoding: 'utf8',
    });
    const loaded = loadTokenConfig(stateDir);
    assert.equal(loaded.rules['github.com/ostarly/lark-bridge'], undefined);
    assert.equal(loaded.rules['gitlab.sitinai.com/ai/velvet-room'], GL_TOKEN);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('findBinary / findGhBinary：优先环境变量，其次 stateDir/bin', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-git-bin-'));
  try {
    const stateDir = join(dir, 'state');
    const binDir = join(stateDir, 'bin');
    const stateGh = join(binDir, 'gh');
    const envGh = join(dir, 'custom-gh');
    assert.equal(findBinary('gh', { stateDir, env: { PATH: '' }, homeDir: dir }), null);

    mkdirSync(binDir, { recursive: true });
    writeFileSync(stateGh, '#!/bin/sh\n');
    chmodSync(stateGh, 0o755);
    assert.equal(findGhBinary({ stateDir, env: { PATH: '' }, homeDir: dir }), stateGh);
    assert.equal(findBinary('gh', { stateDir, env: { PATH: '' }, homeDir: dir }), stateGh);

    writeFileSync(envGh, '#!/bin/sh\n');
    chmodSync(envGh, 0o755);
    assert.equal(
      findBinary('gh', { stateDir, env: { PATH: '', LARK_BRIDGE_GH: envGh }, homeDir: dir }),
      envGh,
    );

    const stateGlab = join(binDir, 'glab');
    writeFileSync(stateGlab, '#!/bin/sh\n');
    chmodSync(stateGlab, 0o755);
    assert.equal(
      findBinary('glab', { stateDir, env: { PATH: '' }, homeDir: dir }),
      stateGlab,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('apiBase / apiHeaders：GitHub 与 GitLab 各自的认证头', () => {
  assert.equal(apiBase('github.com', 'github'), 'https://api.github.com');
  assert.equal(apiBase('gitlab.sitinai.com', 'gitlab'), 'https://gitlab.sitinai.com/api/v4');
  assert.equal(apiHeaders('github', TOKEN).authorization, `Bearer ${TOKEN}`);
  assert.equal(apiHeaders('gitlab', GL_TOKEN)['PRIVATE-TOKEN'], GL_TOKEN);
});
