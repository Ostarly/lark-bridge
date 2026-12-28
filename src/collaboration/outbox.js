import { chunkText } from '../delivery/markdown.js';
import { CollabError } from './errors.js';
import { newId, required } from './workflow/shared.js';

function parseContent(row) {
  try { return JSON.parse(row.content_json); } catch { return row.content_json; }
}

function toView(row) {
  if (!row) return null;
  return {
    outboxId: row.outbox_id,
    teamId: row.team_id,
    projectId: row.project_id,
    eventType: row.event_type,
    targetChatId: row.target_chat_id,
    targetThreadId: row.target_thread_id,
    format: row.format,
    content: parseContent(row),
    chunkIndex: row.chunk_index,
    chunkCount: row.chunk_count,
    status: row.status,
    remoteMessageId: row.remote_message_id,
    attemptCount: row.attempt_count,
    idempotencyKey: row.idempotency_key,
    dedupeKey: row.dedupe_key,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    confirmedAt: row.confirmed_at,
  };
}

/** 持久化 Outbox：分片顺序、去重、未知结果对账与重启续发由短事务保证。 */
export class OutboxService {
  constructor({ db, now = () => Date.now(), senderBotId = null, tenantId = null } = {}) {
    if (!db) throw new CollabError('OutboxService 需要数据库连接', 'invalid_config');
    this.db = db;
    this.now = now;
    this.senderBotId = senderBotId;
    this.tenantId = tenantId;
  }

  async get(outboxId) {
    const row = await this.db.get('SELECT * FROM outbox WHERE outbox_id = ?', [outboxId]);
    return toView(row);
  }

  async list(dedupeKey) {
    const rows = await this.db.all(
      'SELECT * FROM outbox WHERE dedupe_key = ? ORDER BY chunk_index',
      [dedupeKey],
    );
    return rows.map(toView);
  }

  async enqueue({
    teamId, projectId = null, eventType, targetChatId, targetThreadId = null,
    format = 'markdown', markdown, chunks, dedupeKey,
  } = {}) {
    const team = required(teamId, 'teamId');
    const event = required(eventType, 'eventType');
    const chat = required(targetChatId, 'targetChatId');
    const key = required(dedupeKey, 'dedupeKey');
    const existing = await this.list(key);
    if (existing.length) return { dedupeKey: key, chunks: existing, deduped: true };
    if (!['card', 'markdown', 'text'].includes(format)) {
      throw new CollabError('Outbox 格式无效', 'invalid_input');
    }
    let items;
    if (chunks !== undefined) {
      if (!Array.isArray(chunks) || chunks.length === 0) {
        throw new CollabError('chunks 必须是非空数组', 'invalid_input');
      }
      items = chunks.map((item) => (typeof item === 'string' ? { text: item } : item));
    } else if (typeof markdown === 'string' && markdown) {
      if (format === 'card') throw new CollabError('卡片投递必须提供分片内容', 'invalid_input');
      items = chunkText(markdown, 3000, 110000).map((text) => ({ text }));
    } else {
      throw new CollabError('必须提供 markdown 或 chunks', 'invalid_input');
    }
    const at = this.now();
    const operations = items.map((content, index) => ({
      method: 'run',
      sql: `INSERT INTO outbox (
        outbox_id, team_id, project_id, event_type, target_chat_id, target_thread_id,
        format, content_json, chunk_index, chunk_count, status, attempt_count,
        idempotency_key, dedupe_key, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?)`,
      params: [
        newId('ob'), team, projectId, event, chat, targetThreadId,
        format, JSON.stringify(content), index, items.length,
        `${key}:${index}`, key, at, at,
      ],
    }));
    try {
      await this.db.transaction(operations);
    } catch (err) {
      if (/UNIQUE constraint failed: outbox\.(dedupe_key|idempotency_key)/i.test(err.message)) {
        const raced = await this.list(key);
        if (raced.length) return { dedupeKey: key, chunks: raced, deduped: true };
      }
      throw err;
    }
    const rows = await this.list(key);
    return { dedupeKey: key, chunks: rows, deduped: false };
  }

  async claimNext() {
    const at = this.now();
    const candidates = await this.db.all(
      `SELECT o.* FROM outbox o
       WHERE o.status = 'pending'
         AND (? IS NULL OR EXISTS (SELECT 1 FROM teams t WHERE t.team_id = o.team_id
              AND t.manager_bot_id = ? AND t.tenant_id = ? AND t.chat_id = o.target_chat_id AND t.status = 'active'))
         AND NOT EXISTS (
           SELECT 1 FROM outbox p
           WHERE p.dedupe_key = o.dedupe_key
             AND p.chunk_index < o.chunk_index
             AND p.status <> 'confirmed'
         )
       ORDER BY o.created_at, o.chunk_index
       LIMIT 20`,
      [this.senderBotId, this.senderBotId, this.tenantId],
    );
    for (const candidate of candidates) {
      try {
        await this.db.transaction([{
          method: 'assertChange',
          sql: `UPDATE outbox
                SET status = 'sending', attempt_count = attempt_count + 1, updated_at = ?
                WHERE outbox_id = ? AND status = 'pending'
                  AND (? IS NULL OR EXISTS (SELECT 1 FROM teams t WHERE t.team_id = outbox.team_id
                       AND t.manager_bot_id = ? AND t.tenant_id = ? AND t.status = 'active'))`,
          params: [at, candidate.outbox_id, this.senderBotId, this.senderBotId, this.tenantId],
          message: 'outbox_already_claimed',
        }]);
        return this.get(candidate.outbox_id);
      } catch (err) {
        if (/outbox_already_claimed/.test(err.message)) continue;
        throw err;
      }
    }
    return null;
  }

  // 仅在调用 send 前归还，保留递增的 attempt_count 以区分后续领取。
  async releaseUnsent({ outboxId, attemptCount }) {
    await this.db.run(
      `UPDATE outbox SET status = 'pending', updated_at = ?
       WHERE outbox_id = ? AND status = 'sending' AND attempt_count = ?`,
      [this.now(), outboxId, attemptCount],
    );
  }

  async markConfirmed({ outboxId, remoteMessageId, now = this.now() } = {}) {
    const id = required(outboxId, 'outboxId');
    const remote = required(remoteMessageId, 'remoteMessageId');
    const row = await this.get(id);
    if (!row) throw new CollabError('Outbox 记录不存在', 'outbox_not_found');
    if (row.status === 'confirmed' && row.remoteMessageId === remote) return row;
    try {
      await this.db.transaction([{
        method: 'assertChange',
        sql: `UPDATE outbox
              SET status = 'confirmed', remote_message_id = ?, confirmed_at = ?, updated_at = ?
              WHERE outbox_id = ? AND status = 'sending'`,
        params: [remote, now, now, id],
        message: 'outbox_not_sending',
      }]);
    } catch (err) {
      if (/outbox_not_sending/.test(err.message)) {
        throw new CollabError(`Outbox 状态为 ${row.status}，不能确认送达`, 'invalid_state');
      }
      throw err;
    }
    return this.get(id);
  }

  async markUnknown({ outboxId, now = this.now() } = {}) {
    const id = required(outboxId, 'outboxId');
    const row = await this.get(id);
    if (!row) throw new CollabError('Outbox 记录不存在', 'outbox_not_found');
    if (row.status === 'unknown') return row;
    if (row.status !== 'sending') {
      throw new CollabError(`Outbox 状态为 ${row.status}，不能标记结果未知`, 'invalid_state');
    }
    await this.db.transaction([{
      method: 'assertChange',
      sql: `UPDATE outbox SET status = 'unknown', updated_at = ?
            WHERE outbox_id = ? AND status = 'sending'`,
      params: [now, id],
      message: 'outbox_not_sending',
    }]);
    return this.get(id);
  }

  async markFailed({ outboxId, now = this.now() } = {}) {
    const id = required(outboxId, 'outboxId');
    const row = await this.get(id);
    if (!row) throw new CollabError('Outbox 记录不存在', 'outbox_not_found');
    if (row.status === 'failed') return row;
    if (!['pending', 'sending', 'unknown'].includes(row.status)) {
      throw new CollabError(`Outbox 状态为 ${row.status}，不能标记失败`, 'invalid_state');
    }
    await this.db.run(
      `UPDATE outbox SET status = 'failed', updated_at = ?
       WHERE outbox_id = ? AND status IN ('pending', 'sending', 'unknown')`,
      [now, id],
    );
    return this.get(id);
  }

  /** 进程重启后把遗留 sending 转为 unknown，不盲目重发。 */
  async recoverStale({ now = this.now(), staleBefore = now } = {}) {
    const rows = await this.db.all(
      `SELECT outbox_id FROM outbox
       WHERE status = 'sending' AND updated_at <= ?`,
      [staleBefore],
    );
    if (rows.length === 0) return { recovered: 0 };
    await this.db.transaction(rows.map((row) => ({
      method: 'run',
      sql: `UPDATE outbox SET status = 'unknown', updated_at = ?
            WHERE outbox_id = ? AND status = 'sending' AND updated_at <= ?`,
      params: [now, row.outbox_id, staleBefore],
    })));
    return { recovered: rows.length };
  }

  /**
   * 对账未知结果：confirmed -> 确认；not_found -> 回到 pending 用同幂等键重试；
   * ambiguous -> 保持 unknown。外部核对由调用方完成，服务不猜测远端状态。
   */
  async reconcile({ outboxId, result, remoteMessageId, now = this.now() } = {}) {
    const id = required(outboxId, 'outboxId');
    const outcome = required(result, 'result');
    const row = await this.get(id);
    if (!row) throw new CollabError('Outbox 记录不存在', 'outbox_not_found');
    if (row.status !== 'unknown' && !(row.status === 'failed' && outcome === 'not_found')) {
      throw new CollabError(`Outbox 状态为 ${row.status}，无需对账`, 'invalid_state');
    }
    if (outcome === 'ambiguous') return row;
    if (outcome === 'confirmed') {
      const remote = required(remoteMessageId, 'remoteMessageId');
      await this.db.transaction([{
        method: 'assertChange',
        sql: `UPDATE outbox
              SET status = 'confirmed', remote_message_id = ?, confirmed_at = ?, updated_at = ?
              WHERE outbox_id = ? AND status = 'unknown'`,
        params: [remote, now, now, id],
        message: 'outbox_not_unknown',
      }]);
      return this.get(id);
    }
    if (outcome === 'not_found') {
      await this.db.transaction([{
        method: 'assertChange',
        sql: `UPDATE outbox SET status = 'pending', updated_at = ?
              WHERE outbox_id = ? AND status = ?`,
        params: [now, id, row.status],
        message: 'outbox_not_unknown',
      }]);
      return this.get(id);
    }
    if (outcome === 'failed') {
      return this.markFailed({ outboxId: id, now });
    }
    throw new CollabError('未知对账结果', 'invalid_input');
  }
}
