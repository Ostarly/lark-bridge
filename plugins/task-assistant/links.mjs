import { closeSync, openSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { openDatabase } from '../../src/db/client.js';
import { MIGRATIONS } from '../../src/db/migrations.js';

// 使用桥已有的 v1 键值库，独立于可选的团队协作服务。一个操作内复用同一连接。
export async function withLinks({ stateDir, appId, profile, log }, run, fn) {
  const dbPath = join(stateDir, 'links.db');
  const prefix = JSON.stringify([profile, appId, run.chatId]) + ':';
  let opening;
  function connect() {
    if (!opening) {
      closeSync(openSync(dbPath, 'a', 0o600));
      opening = openDatabase({ dbPath, migrations: MIGRATIONS.slice(0, 1) });
    }
    return opening;
  }
  let failed = false;
  const links = {
    async list() {
      if (!statSync(dbPath, { throwIfNoEntry: false })) return [];
      const db = await connect();
      const rows = await db.all('SELECT key, value FROM db_metadata WHERE key >= ? AND key < ? ORDER BY rowid',
        [prefix, prefix + '\u{10ffff}']);
      return rows.map(({ key, value }) => {
        const row = JSON.parse(value);
        if (!row.taskGuid || prefix + row.taskGuid !== key || !['plugin', 'personal'].includes(row.source) ||
            (row.source === 'personal' && (!row.ownerId || !row.creatorId || !row.receiptId || !row.messageId || !(row.createdAt > 0)))) {
          throw new Error('invalid task link');
        }
        return row;
      }).filter(row => row.source === 'plugin' || row.ownerId === run.senderId);
    },
    async save({ taskGuid, createdAt, rootId, threadId, messageId, receiptId, creatorId }, allowed) {
      try {
        const db = await connect();
        if (allowed && !allowed()) return;
        const value = { taskGuid, createdAt, rootId, threadId, messageId, receiptId,
          ...(creatorId ? { source: 'personal', ownerId: run.senderId, creatorId } : { source: 'plugin' }) };
        await db.run('INSERT OR IGNORE INTO db_metadata(key,value,updated_at) VALUES(?,?,?)',
          [prefix + taskGuid, JSON.stringify(value), Date.now()]);
      } catch {
        failed = true;
        log?.warn?.('本群任务关联保存失败');
      }
    },
  };
  try {
    const result = await fn(links);
    if (failed && result) {
      const warning = '本群任务关联保存失败，已创建的任务请勿重复创建。';
      if (result.text) result.text += `\n${warning}`;
      else result.warning = warning;
    }
    return result;
  } finally {
    if (opening) await opening.then(db => db.close(), () => {});
  }
}
