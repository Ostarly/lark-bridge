import { randomBytes } from 'node:crypto';
import { mkdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { parentPort, threadId, workerData } from 'node:worker_threads';
import { DatabaseSync, backup } from 'node:sqlite';
import { normalizeMigrations } from './migrations.js';

let db = null;
let queue = Promise.resolve();

function rowObject(row) {
  return row ? { ...row } : row;
}

function normalizeParams(params) {
  if (params === undefined || params === null) return [];
  if (!Array.isArray(params)) throw new Error('SQL 参数必须是数组');
  return params;
}

function normalizeRunInfo(info) {
  const out = {};
  if (info && info.changes !== undefined) out.changes = Number(info.changes);
  if (info && info.lastInsertRowid !== undefined) out.lastInsertRowid = Number(info.lastInsertRowid);
  return out;
}

function integrityOf(path) {
  const verify = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = verify.prepare('PRAGMA integrity_check').all();
    const value = rows.length ? Object.values(rows[0])[0] : null;
    if (String(value).toLowerCase() !== 'ok') {
      throw new Error(`备份完整性检查失败：${value}`);
    }
    verify.prepare('SELECT count(*) AS count FROM sqlite_master').get();
  } finally {
    verify.close();
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isBusyError(err) {
  return err?.errcode === 5 || /database is locked|SQLITE_BUSY/i.test(err?.message || '');
}

async function withBusyRetry(fn, attempts = 25) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      if (!isBusyError(err) || attempt >= attempts) throw err;
      await sleep(25 * (attempt + 1));
    }
  }
}

async function createBackup(target) {
  const path = target || join(
    workerData.backupDir,
    `backup-${Date.now()}-${process.pid}-${randomBytes(3).toString('hex')}.db`,
  );
  mkdirSync(dirname(path), { recursive: true });
  await withBusyRetry(async () => {
    await backup(db, path);
    integrityOf(path);
  });
  return { path, bytes: statSync(path).size, integrity: 'ok' };
}

function applyMigration(migration) {
  for (const sql of migration.statements) db.exec(sql);
  db.prepare(
    'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
  ).run(migration.version, migration.name, Date.now());
}

async function initializeSchema() {
  await withBusyRetry(async () => {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA foreign_keys = ON');
    db.exec('PRAGMA synchronous = FULL');
    db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    )`);
  });
}

async function openAndMigrate() {
  const dbPath = workerData.dbPath;
  if (!String(dbPath).startsWith(':memory:')) mkdirSync(dirname(dbPath), { recursive: true });
  db = new DatabaseSync(dbPath);
  await initializeSchema();

  const migrations = normalizeMigrations(workerData.migrations);
  const applied = db.prepare('SELECT version FROM schema_migrations ORDER BY version').all()
    .map((row) => Number(row.version));
  const pending = migrations.filter((item) => !applied.includes(item.version));
  if (pending.length === 0) {
    const version = applied.length ? Math.max(...applied) : 0;
    return { fromVersion: version, toVersion: version, backups: [] };
  }

  const hasExisting = applied.length > 0 || db.prepare(
    `SELECT count(*) AS count FROM sqlite_master
     WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name != 'schema_migrations'`,
  ).get().count > 0;
  const backups = [];
  if (hasExisting) {
    backups.push((await createBackup()).path);
  }

  const firstVersion = applied.length ? Math.max(...applied) : 0;
  let current = new Set(applied);
  await withBusyRetry(async () => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const latest = new Set(db.prepare('SELECT version FROM schema_migrations').all()
        .map((row) => Number(row.version)));
      current = latest;
      for (const migration of pending) {
        if (latest.has(migration.version)) continue;
        applyMigration(migration);
        latest.add(migration.version);
      }
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* 事务回滚失败仍抛出原错误 */ }
      throw err;
    }
  });
  return {
    fromVersion: firstVersion,
    toVersion: current.size ? Math.max(...current) : firstVersion,
    backups,
  };
}

function executeOperation(op) {
  const method = op.method || 'run';
  const params = normalizeParams(op.params);
  if (method === 'exec') {
    db.exec(op.sql);
    return { changes: 0 };
  }
  const stmt = db.prepare(op.sql);
  if (method === 'run') return normalizeRunInfo(stmt.run(...params));
  if (method === 'assertChange') {
    const info = normalizeRunInfo(stmt.run(...params));
    const expected = op.changes === undefined ? 1 : op.changes;
    if (info.changes !== expected) {
      throw new Error(op.message || `事务条件不满足：期望变更 ${expected} 行，实际 ${info.changes} 行`);
    }
    return info;
  }
  if (method === 'get') return rowObject(stmt.get(...params));
  if (method === 'all') return stmt.all(...params).map(rowObject);
  throw new Error(`未知数据库操作：${method}`);
}

async function handle(msg) {
  switch (msg.type) {
    case 'run':
      return normalizeRunInfo(db.prepare(msg.sql).run(...normalizeParams(msg.params)));
    case 'get':
      return rowObject(db.prepare(msg.sql).get(...normalizeParams(msg.params)));
    case 'all':
      return db.prepare(msg.sql).all(...normalizeParams(msg.params)).map(rowObject);
    case 'exec':
      db.exec(msg.sql);
      return { changes: 0 };
    case 'transaction': {
      if (!Array.isArray(msg.operations)) throw new Error('事务操作必须是数组');
      db.exec('BEGIN IMMEDIATE');
      try {
        const results = msg.operations.map(executeOperation);
        db.exec('COMMIT');
        return results;
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch { /* 保留原错误 */ }
        throw err;
      }
    }
    case 'backup':
      return createBackup(msg.target);
    case 'ping':
      return { ok: true };
    default:
      throw new Error(`未知数据库消息：${msg.type}`);
  }
}

function serializeError(err) {
  return {
    name: err?.name || 'Error',
    message: err?.message || String(err),
    code: err?.code,
    errcode: err?.errcode,
  };
}

function reply(msg, payload) {
  if (msg.id === undefined) return;
  parentPort.postMessage({ id: msg.id, ...payload });
}

parentPort.on('message', (msg) => {
  queue = queue.then(async () => {
    if (msg.type === 'close') {
      try {
        if (db) db.close();
        db = null;
        reply(msg, { ok: true });
      } catch (err) {
        reply(msg, { ok: false, error: serializeError(err) });
      }
      parentPort.close();
      return;
    }
    try {
      const result = await handle(msg);
      reply(msg, { ok: true, result });
    } catch (err) {
      reply(msg, { ok: false, error: serializeError(err) });
    }
  }).catch((err) => {
    reply(msg, { ok: false, error: serializeError(err) });
  });
});

try {
  const migration = await openAndMigrate();
  parentPort.postMessage({ type: 'ready', threadId, migration });
} catch (err) {
  parentPort.postMessage({ type: 'fatal', error: serializeError(err) });
  try { if (db) db.close(); } catch { /* 尽力关闭 */ }
  parentPort.close();
}
