import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const MAX_PER_CHAT = 20;
const MAX_TEXT_LEN = 12_000;
const TTL_MS = 7 * 24 * 60 * 60 * 1000;

function noticeDir(stateDir) {
  return join(stateDir, 'cron-notices');
}

function noticeFile(stateDir, chatId) {
  const safe = String(chatId ?? '').replace(/[^A-Za-z0-9_-]/g, '_');
  return join(noticeDir(stateDir), `${safe}.json`);
}

function readAll(stateDir, chatId) {
  if (!stateDir || !chatId) return [];
  try {
    const data = JSON.parse(readFileSync(noticeFile(stateDir, chatId), 'utf8'));
    return Array.isArray(data?.entries) ? data.entries : [];
  } catch {
    return [];
  }
}

/**
 * 保存一次定时任务推送到聊天的正文。每个聊天只留最近 20 条、7 天内的记录。
 * 写入失败只抛给调用方（调用方负责记录日志，不影响推送本身）。
 */
export function appendNotice(stateDir, { chatId, jobId, jobName, text, sentAt = Date.now() }) {
  const content = String(text ?? '').trim();
  if (!stateDir || !chatId || !content) return;
  const cutoff = sentAt - TTL_MS;
  const entries = readAll(stateDir, chatId).filter((item) => Number(item?.sentAt) > cutoff);
  entries.push({
    jobId: jobId ?? '',
    jobName: jobName ?? '',
    text: content.length > MAX_TEXT_LEN ? `${content.slice(0, MAX_TEXT_LEN)}…` : content,
    sentAt,
  });
  const kept = entries.slice(-MAX_PER_CHAT);
  mkdirSync(noticeDir(stateDir), { recursive: true });
  const file = noticeFile(stateDir, chatId);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ version: 1, entries: kept }), 'utf8');
  renameSync(tmp, file);
}

/** 业务核对按任务检索，不受聊天上下文条数限制。 */
export function latestNoticeForJob(stateDir, chatId, jobId, ttlMs = TTL_MS) {
  const cutoff = Date.now() - ttlMs;
  return readAll(stateDir, chatId).findLast(item => item?.jobId === jobId && Number(item.sentAt) > cutoff);
}

/** 读取当前聊天最近的定时通报（新→旧）。 */
export function listRecentNotices(stateDir, chatId, { limit = 3, now = Date.now(), ttlMs = TTL_MS } = {}) {
  const max = Math.min(3, Math.max(1, Number.parseInt(String(limit), 10) || 3));
  const cutoff = now - ttlMs;
  return readAll(stateDir, chatId)
    .filter((item) => Number(item?.sentAt) > cutoff)
    .slice(-max)
    .reverse();
}
