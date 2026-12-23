import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { isMainThread, threadId } from 'node:worker_threads';
import { DatabaseClient, openDatabase } from '../src/db/client.js';
import { MIGRATIONS } from '../src/db/migrations.js';

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'lb-db-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function closeLater(t, client) {
  t.after(async () => {
    try { await client.close(); } catch { /* 已关闭 */ }
  });
}

test('SQLite 运行在专用 Worker Thread：WAL、外键、超时与同步级别生效', async (t) => {
  const dir = tempDir(t);
  const client = await openDatabase({ dbPath: join(dir, 'collab.db') });
  closeLater(t, client);
  assert.equal(isMainThread, true);
  assert.equal(typeof client.workerThreadId, 'number');
  assert.notEqual(client.workerThreadId, threadId);
  assert.deepEqual(client.migration, { fromVersion: 0, toVersion: 3, backups: [] });

  const pragma = async (name) => Object.values(await client.get(`PRAGMA ${name}`))[0];
  assert.equal(String(await pragma('journal_mode')).toLowerCase(), 'wal');
  assert.equal(Number(await pragma('foreign_keys')), 1);
  assert.equal(Number(await pragma('busy_timeout')), 5000);
  assert.equal(Number(await pragma('synchronous')), 2);

  await client.exec(`CREATE TABLE parent (id INTEGER PRIMARY KEY);
    CREATE TABLE child (id INTEGER PRIMARY KEY, parent_id INTEGER NOT NULL REFERENCES parent(id))`);
  await assert.rejects(
    client.run('INSERT INTO child (parent_id) VALUES (?)', [999]),
    /FOREIGN KEY|constraint/i,
  );
  const info = await client.run('INSERT INTO parent (id) VALUES (?)', [1]);
  assert.equal(info.changes, 1);
  await client.run('INSERT INTO child (parent_id) VALUES (?)', [1]);
  assert.equal((await client.get('SELECT count(*) AS count FROM child')).count, 1);
  assert.deepEqual(
    await client.all('SELECT id, parent_id FROM child ORDER BY id'),
    [{ id: 1, parent_id: 1 }],
  );
  assert.deepEqual(await client.ping(), { ok: true });
});

test('迁移记录版本并可重复打开，新增迁移前创建可恢复的一致性备份', async (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, 'collab.db');
  const backupDir = join(dir, 'backups');
  const first = await openDatabase({ dbPath, backupDir });
  closeLater(t, first);
  await first.run(
    'INSERT INTO db_metadata (key, value, updated_at) VALUES (?, ?, ?)',
    ['team', 'presence', 123],
  );
  await first.close();

  const reopened = await openDatabase({ dbPath, backupDir });
  closeLater(t, reopened);
  assert.equal(reopened.migration.fromVersion, 3);
  assert.equal(reopened.migration.toVersion, 3);
  assert.equal((await reopened.get('SELECT value FROM db_metadata WHERE key = ?', ['team'])).value, 'presence');
  await reopened.close();

  const v4 = [{
    version: 4,
    name: 'add_upgrade_marker',
    statements: ['CREATE TABLE upgrade_marker (id TEXT PRIMARY KEY, note TEXT NOT NULL)'],
  }];
  const upgraded = await openDatabase({ dbPath, backupDir, migrations: [...MIGRATIONS, ...v4] });
  closeLater(t, upgraded);
  assert.equal(upgraded.migration.fromVersion, 3);
  assert.equal(upgraded.migration.toVersion, 4);
  const backups = readdirSync(backupDir).filter((name) => name.endsWith('.db'));
  assert.equal(backups.length, 1, '升级前应生成一份备份');

  const backupPath = join(backupDir, backups[0]);
  const restored = await openDatabase({ dbPath: backupPath, backupDir: join(dir, 'verify-backups') });
  closeLater(t, restored);
  assert.deepEqual(
    await restored.all('SELECT version FROM schema_migrations ORDER BY version'),
    [{ version: 1 }, { version: 2 }, { version: 3 }],
  );
  assert.equal((await restored.get('SELECT value FROM db_metadata WHERE key = ?', ['team'])).value, 'presence');
  await assert.rejects(restored.get('SELECT * FROM upgrade_marker'), /no such table/i);
  assert.equal((await upgraded.get('SELECT count(*) AS count FROM upgrade_marker')).count, 0);
});

test('多个实例同时初始化迁移：只有一个实际执行，不重复建表，不丢版本', async (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, 'collab.db');
  const migrations = [
    ...MIGRATIONS,
    {
      version: 4,
      name: 'concurrent',
      statements: [
        'CREATE TABLE concurrent_table (id INTEGER PRIMARY KEY, note TEXT NOT NULL)',
        "INSERT INTO concurrent_table (note) VALUES ('once')",
      ],
    },
  ];
  const opened = [];
  t.after(async () => {
    for (const client of opened) await client.close().catch(() => {});
  });
  const open = async () => {
    const client = await openDatabase({ dbPath, migrations });
    opened.push(client);
    return client;
  };
  const [a, b, c] = await Promise.all([open(), open(), open()]);
  assert.deepEqual(await a.all('SELECT version, name FROM schema_migrations ORDER BY version'), [
    { version: 1, name: 'init_metadata' },
    { version: 2, name: 'teams_and_bots' },
    { version: 3, name: 'workflow_and_outbox' },
    { version: 4, name: 'concurrent' },
  ]);
  assert.equal((await b.get('SELECT count(*) AS count FROM concurrent_table')).count, 1);
  assert.equal((await c.get("SELECT note FROM concurrent_table")).note, 'once');
});

test('迁移失败整体回滚，数据库保持原版本且备份可用', async (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, 'collab.db');
  const backupDir = join(dir, 'backups');
  const first = await openDatabase({ dbPath, backupDir });
  closeLater(t, first);
  await first.run('INSERT INTO db_metadata (key, value, updated_at) VALUES (?, ?, ?)', ['k', 'v', 1]);
  await first.close();

  const bad = [{
    version: 4,
    name: 'broken',
    statements: [
      'CREATE TABLE should_rollback (id INTEGER PRIMARY KEY)',
      'INSERT INTO missing_table (id) VALUES (1)',
    ],
  }];
  await assert.rejects(
    openDatabase({ dbPath, backupDir, migrations: [...MIGRATIONS, ...bad] }),
    /no such table: missing_table/i,
  );
  const backups = readdirSync(backupDir).filter((name) => name.endsWith('.db'));
  assert.equal(backups.length, 1, '失败前应保留迁移前备份');

  const reopened = await openDatabase({ dbPath, backupDir });
  closeLater(t, reopened);
  assert.deepEqual(await reopened.all('SELECT version FROM schema_migrations'), [{ version: 1 }, { version: 2 }, { version: 3 }]);
  await assert.rejects(reopened.get('SELECT * FROM should_rollback'), /no such table/i);
  assert.equal((await reopened.get('SELECT value FROM db_metadata WHERE key = ?', ['k'])).value, 'v');
});

test('短事务要么全部提交要么全部回滚；备份可恢复且完整性校验通过', async (t) => {
  const dir = tempDir(t);
  const dbPath = join(dir, 'collab.db');
  const client = await openDatabase({ dbPath });
  closeLater(t, client);
  await client.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE)');

  const results = await client.transaction([
    { method: 'run', sql: 'INSERT INTO items (name) VALUES (?)', params: ['a'] },
    { method: 'run', sql: 'INSERT INTO items (name) VALUES (?)', params: ['b'] },
    { method: 'get', sql: 'SELECT count(*) AS count FROM items' },
  ]);
  assert.equal(results[2].count, 2);

  await assert.rejects(
    client.transaction([
      { method: 'run', sql: 'INSERT INTO items (name) VALUES (?)', params: ['c'] },
      { method: 'run', sql: 'INSERT INTO items (name) VALUES (?)', params: ['a'] },
    ]),
    /UNIQUE|constraint/i,
  );
  assert.deepEqual(
    await client.all('SELECT name FROM items ORDER BY id'),
    [{ name: 'a' }, { name: 'b' }],
  );

  const customBackup = join(dir, 'snapshots', 'manual.db');
  const info = await client.backup(customBackup);
  assert.equal(info.path, customBackup);
  assert.equal(info.integrity, 'ok');
  assert.ok(info.bytes > 0);

  const restored = await openDatabase({ dbPath: customBackup, backupDir: join(dir, 'verify-backups') });
  closeLater(t, restored);
  assert.deepEqual(
    await restored.all('SELECT name FROM items ORDER BY id'),
    [{ name: 'a' }, { name: 'b' }],
  );
});

test('数据库不可用或已关闭时明确失败，不静默返回空结果', async (t) => {
  const dir = tempDir(t);
  const blocker = join(dir, 'not-a-directory');
  writeFileSync(blocker, 'x');
  await assert.rejects(
    openDatabase({ dbPath: join(blocker, 'child', 'collab.db') }),
    /ENOTDIR|not a directory|no such file/i,
  );

  const client = await openDatabase({ dbPath: join(dir, 'ok.db') });
  closeLater(t, client);
  await client.close();
  await assert.rejects(client.ping(), /未打开或已关闭/);
  await assert.rejects(client.all('SELECT 1'), /未打开或已关闭/);
  assert.equal(new DatabaseClient({ dbPath: join(dir, 'x.db') }).closed, false);
  await assert.rejects(
    openDatabase({ dbPath: join(dir, 'ok.db'), migrations: [{ version: 1, statements: [] }] }),
    /缺少 SQL/,
  );
});
