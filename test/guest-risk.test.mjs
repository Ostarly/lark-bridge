import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { evaluateGuestReadRisk, isPathInside, isSensitivePath } from '../src/guest-risk.js';

test('guest-risk：敏感路径判定', () => {
  assert.equal(isSensitivePath('/home/u/proj/.env'), true);
  assert.equal(isSensitivePath('/home/u/proj/.env.local'), true);
  assert.equal(isSensitivePath('/home/u/.ssh/id_rsa'), true);
  assert.equal(isSensitivePath('/home/u/proj/.claude/settings.json'), true);
  assert.equal(isSensitivePath('/home/u/proj/config/secrets/a.txt'), true);
  assert.equal(isSensitivePath('/home/u/proj/private.key'), true);
  assert.equal(isSensitivePath('/home/u/proj/my-token.json'), true);
  assert.equal(isSensitivePath('/home/u/proj/docs/readme.md'), false);
});

test('guest-risk：工作区内普通只读低风险，敏感/越界/原生搜索高风险', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'lark-guest-risk-')));
  const ws = join(dir, 'ws');
  mkdirSync(join(ws, 'docs'), { recursive: true });
  mkdirSync(join(ws, '.claude'), { recursive: true });
  writeFileSync(join(ws, 'docs', 'a.md'), 'hi');
  try {
    assert.equal(isPathInside(ws, join(ws, 'docs', 'a.md')), true);
    assert.equal(isPathInside(ws, join(dir, 'other.txt')), false);

    assert.equal(
      evaluateGuestReadRisk({
        tool: 'read',
        input: { path: join(ws, 'docs', 'a.md') },
        workspace: ws,
        baseCwd: ws,
      }).low,
      true,
    );
    assert.equal(
      evaluateGuestReadRisk({
        tool: 'read',
        input: { path: 'docs/a.md' },
        workspace: ws,
        baseCwd: ws,
      }).low,
      true,
    );
    assert.equal(
      evaluateGuestReadRisk({
        tool: 'read',
        input: { path: '/etc/hosts' },
        workspace: ws,
        baseCwd: ws,
      }).low,
      false,
    );
    assert.equal(
      evaluateGuestReadRisk({
        tool: 'read',
        input: { path: join(ws, '.env') },
        workspace: ws,
        baseCwd: ws,
      }).low,
      false,
    );
    assert.equal(
      evaluateGuestReadRisk({
        tool: 'glob',
        input: { pattern: '**/*.md', path: ws },
        workspace: ws,
        baseCwd: ws,
        native: false,
      }).low,
      true,
    );
    assert.equal(
      evaluateGuestReadRisk({
        tool: 'glob',
        input: { pattern: '**/*.md', path: ws },
        workspace: ws,
        baseCwd: ws,
        native: true,
      }).low,
      false,
    );
    assert.equal(
      evaluateGuestReadRisk({
        tool: 'grep',
        input: { pattern: 'x', path: join(ws, '.claude') },
        workspace: ws,
        baseCwd: ws,
      }).low,
      false,
    );
    assert.equal(
      evaluateGuestReadRisk({ tool: 'bash', input: {}, workspace: ws, baseCwd: ws }).low,
      false,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
