import { classifyDeliveryError } from '../delivery/sender.js';
import { CollabError } from './errors.js';

function contentText(record) {
  const content = record?.content;
  if (typeof content === 'string') return content;
  if (content && typeof content === 'object') {
    if (typeof content.text === 'string') return content.text;
    if (typeof content.markdown === 'string') return content.markdown;
  }
  return '';
}

/**
 * 持久化 Outbox 投递调度：按分片顺序 claimNext → 外部发送 → 回执确认/未知/失败。
 * 外部发送在事务外完成；只有 project.accepted 的必要分片全部确认后才标记 DELIVERED。
 */
export class OutboxDeliveryWorker {
  constructor({
    outbox, workflow, send, db, log = null, pollIntervalMs = 2000, onDelivered = null,
  } = {}) {
    if (!outbox || !workflow || typeof send !== 'function') {
      throw new CollabError('OutboxDeliveryWorker 参数不完整', 'invalid_config');
    }
    this.outbox = outbox;
    this.workflow = workflow;
    this.send = send;
    this.db = db;
    this.log = log;
    this.pollIntervalMs = pollIntervalMs;
    this.onDelivered = onDelivered;
    this.timer = null;
    this.stopped = null; // 未启动定时器时也支持手动 tick。
    this.running = false;
  }

  start() {
    if (this.stopped === false) return;
    this.stopped = false;
    this.timer = setInterval(() => {
      void this.tick().catch((err) => this._log('warn', 'Outbox tick 失败', { error: err.message }));
    }, this.pollIntervalMs);
    this.timer.unref?.();
    void this.tick().catch((err) => this._log('warn', 'Outbox 启动 tick 失败', { error: err.message }));
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    return this.inflight;
  }

  _log(level, message, fields = {}) {
    if (this.log && typeof this.log[level] === 'function') this.log[level](message, fields);
  }

  tick() {
    if (this.stopped) return Promise.resolve({ processed: 0, skipped: true });
    if (this.running) return Promise.resolve({ processed: 0, skipped: true });
    this.inflight = this._drain();
    return this.inflight;
  }

  async _drain() {
    this.running = true;
    let processed = 0;
    const results = [];
    try {
      while (!this.stopped) {
        const record = await this.outbox.claimNext();
        if (!record) break;
        processed += 1;
        const result = await this._deliver(record);
        results.push(result);
        if (result.status === 'unknown' || result.status === 'failed') {
          // 未知或明确失败时停止本轮，避免后续分片越过未确认前片。
          break;
        }
      }
      return { processed, results };
    } finally {
      this.running = false;
    }
  }

  async _deliver(record) {
    const text = contentText(record);
    let sent;
    try {
      sent = await this.send({
        chatId: record.targetChatId,
        threadId: record.targetThreadId,
        format: record.format,
        text,
        content: record.content,
        record,
      });
      if (sent && sent.ok === false) {
        const error = new Error(sent.error || '发送失败');
        if (sent.definite === true) error.definite = true;
        throw error;
      }
    } catch (err) {
      const code = String(err?.response?.data?.code ?? err?.code ?? '');
      const kind = classifyDeliveryError(err);
      if (err?.definite === true || ['permission', 'content_limit', 'table_limit'].includes(kind) ||
          ['230099', 'permission_denied', 'invalid_argument'].includes(code)) {
        await this.outbox.markFailed({ outboxId: record.outboxId });
        this._log('warn', 'Outbox 明确发送失败', { outboxId: record.outboxId, error: err.message });
        return { outboxId: record.outboxId, status: 'failed', error: err.message };
      }
      await this.outbox.markUnknown({ outboxId: record.outboxId });
      this._log('warn', 'Outbox 发送结果未知，等待对账', { outboxId: record.outboxId, error: err.message });
      return { outboxId: record.outboxId, status: 'unknown', error: err.message };
    }
    const remoteMessageId =
      typeof sent === 'string' ? sent : (sent?.messageId || sent?.remoteMessageId || sent?.id);
    if (typeof remoteMessageId !== 'string' || !remoteMessageId.trim()) {
      await this.outbox.markUnknown({ outboxId: record.outboxId });
      return { outboxId: record.outboxId, status: 'unknown', error: '发送结果缺少消息 ID' };
    }
    const confirmed = await this.outbox.markConfirmed({
      outboxId: record.outboxId,
      remoteMessageId: remoteMessageId.trim(),
    });
    const delivered = await this._maybeDelivered(confirmed);
    return {
      outboxId: record.outboxId,
      status: 'confirmed',
      remoteMessageId: confirmed.remoteMessageId,
      projectDelivered: delivered,
    };
  }

  async recoverConfirmed() {
    const rows = await this.db.all(`SELECT p.project_id FROM projects p
      JOIN outbox o ON o.project_id = p.project_id AND o.event_type = 'project.accepted'
      WHERE p.status = 'ACCEPTED' GROUP BY p.project_id
      HAVING COUNT(*) = MAX(o.chunk_count) AND SUM(o.status <> 'confirmed') = 0`);
    for (const row of rows) await this.workflow.markProjectDelivered(row.project_id);
  }

  async _maybeDelivered(record) {
    if (!record.projectId || record.eventType !== 'project.accepted') return false;
    const remaining = await this.db.get(
      `SELECT count(*) AS count FROM outbox
       WHERE dedupe_key = ? AND status <> 'confirmed'`,
      [record.dedupeKey],
    );
    if (Number(remaining.count) > 0) return false;
    let delivered;
    try {
      delivered = await this.workflow.markProjectDelivered(record.projectId);
    } catch (err) {
      if (err?.code === 'invalid_state') return false;
      throw err;
    }
    try {
      await this.onDelivered?.(delivered);
    } catch (err) {
      this._log('warn', '交付后回调失败', { projectId: record.projectId, error: err.message });
    }
    return true;
  }
}
