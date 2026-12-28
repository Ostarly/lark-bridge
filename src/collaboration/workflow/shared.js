import { randomBytes } from 'node:crypto';
import { CollabError } from '../errors.js';

export const PROJECT_TERMINAL = new Set(['ACCEPTED', 'DELIVERED', 'CANCELLED', 'FAILED']);
export const ACTIVE_JOB_STATUSES = "('claimed', 'acked', 'running')";

export function newId(prefix) {
  return `${prefix}_${randomBytes(8).toString('hex')}`;
}

export function required(value, label) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new CollabError(`${label} 不能为空`, 'invalid_input');
  }
  return value.trim();
}

export function money(value, label) {
  if (!Number.isFinite(value) || value < 0) {
    throw new CollabError(`${label} 必须是非负数字`, 'invalid_input');
  }
  return value;
}

export function jsonList(value, label) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new CollabError(`${label} 必须是数组`, 'invalid_input');
  const out = [];
  for (const item of value) {
    const text = required(item, `${label} 项`);
    if (!out.includes(text)) out.push(text);
  }
  return out;
}

export function parseJson(value, fallback) {
  if (typeof value !== 'string') return value ?? fallback;
  try { return JSON.parse(value); } catch { return fallback; }
}

export function eventOp({
  teamId, projectId = null, workItemId = null, attemptId = null,
  type, actorType, actorId, reason = null, version = null,
  idempotencyKey = null, payload = {}, now,
}) {
  return {
    method: 'run',
    sql: `INSERT OR IGNORE INTO events (
      event_id, team_id, project_id, work_item_id, attempt_id, type,
      actor_type, actor_id, reason, version, idempotency_key, payload_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    params: [
      newId('evt'), teamId, projectId, workItemId, attemptId, type,
      actorType, actorId, reason, version, idempotencyKey,
      JSON.stringify(payload), now,
    ],
  };
}

// 一个任务已失败但另一个还在执行时不能冻结整队；最后一项完成后再判定项目是否停滞。
export function blockIfStalled(projectId, at) {
  return {
    method: 'run',
    sql: `UPDATE projects SET status='BLOCKED', status_version=status_version+1, updated_at=?,
      blocked_reason=(SELECT blocked_reason FROM work_items WHERE project_id=? AND status='BLOCKED' ORDER BY updated_at DESC LIMIT 1)
      WHERE project_id=? AND status IN ('PLANNING','RUNNING','REVIEWING')
      AND EXISTS (SELECT 1 FROM work_items WHERE project_id=? AND status='BLOCKED')
      AND NOT EXISTS (SELECT 1 FROM work_items WHERE project_id=? AND status IN ('READY','RUNNING','REVIEWING'))`,
    params: [at, projectId, projectId, projectId, projectId],
  };
}
