import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { InstanceLock, isProcessAlive } from '../src/lock.js';

test('InstanceLock：获取、存活持有者冲突、释放后可重新获取', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-lock-'));
  try {
    const a = new InstanceLock(dir, { pid: 111, isAliveImpl: (pid) => pid === 111 });
    const got = a.acquire();
    assert.equal(got.ok, true);
    assert.equal(JSON.parse(readFileSync(join(dir, 'bridge.lock'), 'utf8')).pid, 111);

    const b = new InstanceLock(dir, { pid: 222, isAliveImpl: (pid) => pid === 111 });
    const conflict = b.acquire();
    assert.equal(conflict.ok, false);
    assert.equal(conflict.holder.pid, 111);

    a.release();
    assert.equal(b.acquire().ok, true);
    b.release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('InstanceLock：stale 锁自动清理', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-lock-'));
  try {
    writeFileSync(join(dir, 'bridge.lock'), JSON.stringify({ pid: 999, startedAt: 0 }));
    const lock = new InstanceLock(dir, { pid: 1, isAliveImpl: () => false });
    assert.equal(lock.acquire().ok, true);
    lock.release();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('isProcessAlive：ESRCH 视为已退出，EPERM 视为存在', () => {
  const esrch = () => {
    throw Object.assign(new Error('gone'), { code: 'ESRCH' });
  };
  const eperm = () => {
    throw Object.assign(new Error('denied'), { code: 'EPERM' });
  };
  assert.equal(isProcessAlive(123, esrch), false);
  assert.equal(isProcessAlive(123, eperm), true);
  assert.equal(isProcessAlive(0, eperm), false);
});
