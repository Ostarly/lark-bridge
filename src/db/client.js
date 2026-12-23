import { dirname, join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { MIGRATIONS, normalizeMigrations } from './migrations.js';

export class DatabaseClientError extends Error {
  constructor(message, details = {}) {
    super(message);
    this.name = 'DatabaseClientError';
    if (details.code !== undefined) this.code = details.code;
    if (details.errcode !== undefined) this.errcode = details.errcode;
  }
}

function errorFromWorker(payload) {
  return new DatabaseClientError(payload?.message || '数据库操作失败', payload || {});
}

export class DatabaseClient {
  constructor({ dbPath, migrations = MIGRATIONS, backupDir } = {}) {
    if (!dbPath || typeof dbPath !== 'string') throw new Error('dbPath 不能为空');
    this.dbPath = dbPath;
    this.migrations = normalizeMigrations(migrations);
    this.backupDir = backupDir || join(dirname(dbPath), 'backups');
    this.worker = null;
    this.pending = new Map();
    this.nextId = 1;
    this.closed = false;
    this.closing = false;
    this.workerThreadId = null;
    this.migration = null;
  }

  async open() {
    if (this.worker) return this;
    if (this.closed) throw new DatabaseClientError('数据库已关闭');
    const worker = new Worker(new URL('./worker.js', import.meta.url), {
      name: 'lark-bridge-db',
      execArgv: [],
      workerData: {
        dbPath: this.dbPath,
        migrations: this.migrations,
        backupDir: this.backupDir,
      },
    });
    this.worker = worker;
    let rejectReady = () => {};
    const ready = new Promise((resolve, reject) => {
      rejectReady = reject;
      worker.on('message', (msg) => {
        if (msg?.type === 'ready') {
          this.workerThreadId = msg.threadId;
          this.migration = msg.migration;
          resolve(this);
          return;
        }
        if (msg?.type === 'fatal') {
          reject(errorFromWorker(msg.error));
          return;
        }
        if (msg?.id === undefined) return;
        const waiter = this.pending.get(msg.id);
        if (!waiter) return;
        this.pending.delete(msg.id);
        if (msg.ok) waiter.resolve(msg.result);
        else waiter.reject(errorFromWorker(msg.error));
      });
    });
    worker.on('error', (err) => {
      rejectReady(err);
      this._rejectPending(err);
      if (!this.closing) this.closed = true;
    });
    worker.on('exit', (code) => {
      rejectReady(new DatabaseClientError(`数据库线程已退出（${code}）`));
      this.worker = null;
      this.closed = true;
      if (!this.closing) {
        this._rejectPending(new DatabaseClientError(`数据库线程已退出（${code}）`));
      }
    });
    try {
      await ready;
      return this;
    } catch (err) {
      await worker.terminate().catch(() => {});
      this.worker = null;
      this.closed = true;
      throw err;
    }
  }

  _rejectPending(err) {
    for (const waiter of this.pending.values()) waiter.reject(err);
    this.pending.clear();
  }

  _call(type, payload = {}, { duringClose = false } = {}) {
    if (!this.worker || this.closed || (this.closing && !duringClose)) {
      return Promise.reject(new DatabaseClientError('数据库未打开或已关闭'));
    }
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ id, type, ...payload });
    });
  }

  run(sql, params = []) {
    return this._call('run', { sql, params });
  }

  get(sql, params = []) {
    return this._call('get', { sql, params });
  }

  all(sql, params = []) {
    return this._call('all', { sql, params });
  }

  exec(sql) {
    return this._call('exec', { sql });
  }

  transaction(operations) {
    if (!Array.isArray(operations)) {
      return Promise.reject(new DatabaseClientError('事务操作必须是数组'));
    }
    return this._call('transaction', { operations });
  }

  backup(targetPath) {
    return this._call('backup', { target: targetPath });
  }

  ping() {
    return this._call('ping');
  }

  async close() {
    const worker = this.worker;
    if (!worker) {
      this.closed = true;
      return;
    }
    if (this.closing) {
      await worker.terminate().catch(() => {});
      return;
    }
    this.closing = true;
    try {
      await this._call('close', {}, { duringClose: true });
    } catch {
      // 线程可能已先退出；下面统一回收。
    }
    await worker.terminate().catch(() => {});
    this._rejectPending(new DatabaseClientError('数据库已关闭'));
    this.worker = null;
    this.closed = true;
  }
}

export async function openDatabase(options) {
  const client = new DatabaseClient(options);
  await client.open();
  return client;
}
