import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import { join } from 'node:path';

export function isProcessAlive(pid, kill = process.kill) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM 说明进程存在但没有信号权限。
    return err?.code === 'EPERM';
  }
}

/**
 * 每个 profile 一个单实例锁：避免同一飞书 app 被两个进程同时连接（飞书长连接是集群模式）。
 * 使用 O_EXCL 创建；发现存活持有者则失败，stale 锁自动清理。
 */
export class InstanceLock {
  constructor(stateDir, { pid = process.pid, isAliveImpl = isProcessAlive } = {}) {
    this.stateDir = stateDir;
    this.file = join(stateDir, 'bridge.lock');
    this.pid = pid;
    this.isAliveImpl = isAliveImpl;
    this.acquired = false;
  }

  acquire() {
    mkdirSync(this.stateDir, { recursive: true });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const fd = openSync(this.file, 'wx', 0o600);
        try {
          writeSync(fd, JSON.stringify({ pid: this.pid, startedAt: Date.now() }));
        } finally {
          closeSync(fd);
        }
        this.acquired = true;
        return { ok: true };
      } catch (err) {
        if (err?.code !== 'EEXIST') throw err;
        let holder = null;
        try {
          holder = JSON.parse(readFileSync(this.file, 'utf8'));
        } catch {
          holder = null;
        }
        if (holder && holder.pid !== this.pid && this.isAliveImpl(holder.pid)) {
          return { ok: false, holder };
        }
        try {
          unlinkSync(this.file);
        } catch {
          // 另一个进程可能已清理/替换，再试一次。
        }
      }
    }
    return { ok: false, holder: null };
  }

  release() {
    if (!this.acquired) return;
    try {
      const holder = JSON.parse(readFileSync(this.file, 'utf8'));
      if (holder?.pid === this.pid) unlinkSync(this.file);
    } catch {
      // 已被删除或无法读取，忽略。
    }
    this.acquired = false;
  }
}
