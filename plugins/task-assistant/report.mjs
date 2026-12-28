import { getTimeConfig, getZonedParts, addDays, parseStrictTimestampMs } from './schedule.mjs';
import {
  getEtaValues,
  parseTask,
  getProgress,
  getBlockedReason,
  isBlocked,
  invalidateStaleFeedback,
  readAssociations,
} from './observations.mjs';

function formatZonedDateTime(ms, timeZone) {
  try {
    const parts = getZonedParts(ms, timeZone);
    return `${parts.date} ${String(parts.hour).padStart(2, '0')}:${String(parts.minute).padStart(2, '0')}`;
  } catch {
    return null;
  }
}

function formatEtaForReport(association, timeZone) {
  for (const raw of getEtaValues(association)) {
    const ms = parseStrictTimestampMs(raw);
    if (ms === null) continue;
    const formatted = formatZonedDateTime(ms, timeZone);
    if (formatted) return formatted;
  }
  return null;
}

function labelBlocked(task, association) {
  const parts = [];
  const progress = getProgress(association);
  const reason = getBlockedReason(association);
  if (progress) parts.push(`进度：${progress}`);
  if (reason && reason !== progress) parts.push(`原因：${reason}`);
  return parts.length > 0 ? `${task.summary}（${parts.join('；')}）` : `${task.summary}（阻塞）`;
}

function labelOverdue(task, association, timeZone) {
  const parts = [];
  const progress = getProgress(association);
  const eta = formatEtaForReport(association, timeZone);
  const reason = isBlocked(association) ? getBlockedReason(association) : null;
  if (progress) parts.push(`进度：${progress}`);
  if (eta !== null) parts.push(`ETA：${eta}（${timeZone}）`);
  if (reason && reason !== progress && !progress) parts.push(`原因：${reason}`);
  return parts.length > 0 ? `${task.summary}（${parts.join('；')}）` : task.summary;
}

export function unverifiedLabel(raw, guid) {
  if (raw && typeof raw.summary === 'string' && raw.summary.trim()) return raw.summary.trim();
  return guid;
}

export function reportBuckets() {
  return {
    completedToday: [], overdueOpen: [], blockedProgress: [], tomorrowDue: [], unverified: [],
    createdToday: [], dueToday: [], estimated: [],
  };
}

export function classifyTask(buckets, task, association, now, today, timezone) {
  const day = (ms) => getZonedParts(ms, timezone).date;
  const created = parseStrictTimestampMs(association.createdAt);
  if (created !== null && day(created) === today) buckets.createdToday.push(task.summary);
  if (task.completed) {
    if (task.completedAt !== null && day(task.completedAt) === today) buckets.completedToday.push(task.summary);
    return;
  }
  if (isBlocked(association)) buckets.blockedProgress.push(labelBlocked(task, association));
  if (now > task.dueMs) buckets.overdueOpen.push(labelOverdue(task, association, timezone));
  const due = day(task.dueMs);
  if (due === today) buckets.dueToday.push(task.summary);
  if (due === addDays(today, 1)) buckets.tomorrowDue.push(task.summary);
  if (formatEtaForReport(association, timezone)) buckets.estimated.push(task.summary);
}

// 手动汇总不运行定时检查器，不写入催办、反馈或日报发送状态。
export async function summarizeTasks({ group, chat, readTask, canSend, mine, byPerson, getMembers, partial = false, now = Date.now() }) {
  const { timezone, invalidTimezone } = getTimeConfig(group);
  if (invalidTimezone) return { ok: false, code: 'invalid_timezone' };
  const today = getZonedParts(now, timezone).date;
  const buckets = reportBuckets();
  const open = [];
  let unknown = 0;
  let verified = 0;
  const disabled = { ok: false, code: 'disabled' };
  for await (const { guid, association, result } of readAssociations(chat, readTask, canSend)) {
    if (!canSend()) return disabled;
    const task = parseTask(result.value, guid);
    if (!task || (task.completed && task.completedAt === null)) {
      unknown++;
      continue;
    }
    if (mine && !task.assignees.some((person) => person.openId === mine)) continue;
    verified++;
    invalidateStaleFeedback(association, task);
    classifyTask(buckets, task, association, now, today, timezone);
    if (!task.completed) open.push({ task, association });
  }
  if (!canSend()) return disabled;
  const safe = (text) => String(text).replace(/[\r\n<>@`*\[\]()_~|#\\]/g, ' ').slice(0, 96);
  const names = new Map();
  if (!mine && open.length && getMembers) {
    let members;
    try {
      members = await getMembers();
    } catch {
      members = [];
    }
    if (!canSend()) return disabled;
    for (const m of Array.isArray(members) ? members : []) {
      if (m && !m.isBot && m.name) names.set(m.id ?? m.openId ?? m.open_id, safe(m.name));
    }
  }
  const b = buckets;
  const lines = [`**${mine ? '我负责的任务' : '本群任务概览'} · ${today}**（${timezone}）`];
  if (partial) lines.push('本群任务关联或创建回执未全部核实，仅统计已确认的任务。');
  if (unknown) lines.push(mine ? '部分数据未核实，仅展示已确认结果。' : `${unknown} 项未核实，未计入以下统计。`);
  if (!verified && (partial || unknown)) return { ok: true, partial: true, text: lines.join('\n') };
  lines.push(`今日新增 ${b.createdToday.length} · 今日完成 ${b.completedToday.length}`,
    `今日到期未完 ${b.dueToday.length} · 逾期未完 ${b.overdueOpen.length} · 明日到期 ${b.tomorrowDue.length}`);
  if (b.blockedProgress.length || b.estimated.length) {
    lines.push(`阻塞 ${b.blockedProgress.length} · 已反馈预计完成 ${b.estimated.length}`);
  }
  const rows = [];
  open.sort((a, b) => a.task.dueMs - b.task.dueMs);
  for (const { task, association } of open) {
    const due = formatZonedDateTime(task.dueMs, timezone);
    const date = due.slice(0, 10);
    if (byPerson && date > today) continue;
    const eta = formatEtaForReport(association, timezone);
    const deadline = task.isAllDay ? `${date} 全天` : date === today ? due.slice(11) : due;
    const label = `${safe(task.summary)} · ${deadline} 到期${eta ? ` · 预计 ${eta}` : ''}${isBlocked(association) ? ' · 阻塞' : ''}`;
    const owners = mine ? [] : task.assignees.map((a) => names.get(a.openId) || '负责人未解析');
    if (!mine && association.receipt && association.unresolvedOwners) {
      owners.push(`${association.unresolvedOwners} 位负责人未解析`);
    }
    rows.push(owners.length ? `${owners.join('、')}：${label}` : label);
  }
  if (byPerson) rows.sort((a, b) => a.localeCompare(b, 'zh-CN'));
  if (rows.length) lines.push('', byPerson ? '**截至今日到期未完**' : '**待完成**');
  lines.push(...rows.slice(0, 20).map((r) => `- ${r}`));
  if (rows.length > 20) lines.push(`另有 ${rows.length - 20} 项未展开。`);
  return { ok: true, partial: partial || unknown > 0, text: lines.join('\n') };
}

export function buildReportText({ buckets, today, timeZone }) {
  const {
    completedToday,
    overdueOpen,
    blockedProgress,
    tomorrowDue,
    unverified,
  } = buckets;
  if (
    completedToday.length === 0 &&
    overdueOpen.length === 0 &&
    blockedProgress.length === 0 &&
    tomorrowDue.length === 0
  ) {
    return null;
  }
  const line = (title, items) => `${title}（${items.length}）：${items.join('；')}`;
  const lines = [`任务日报（${today}，${timeZone}）`];
  if (completedToday.length > 0) lines.push(line('今日完成', completedToday));
  if (overdueOpen.length > 0) lines.push(line('逾期未完', overdueOpen));
  if (blockedProgress.length > 0) lines.push(line('阻塞进度', blockedProgress));
  if (tomorrowDue.length > 0) lines.push(line('明日到期', tomorrowDue));
  if (unverified.length > 0) {
    lines.push(`未核实（${unverified.length}）：${unverified.join('；')}（未计入统计）`);
  }
  return lines.join('\n');
}
