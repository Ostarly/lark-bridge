const DEFAULT_TIMEZONE = 'Asia/Shanghai';
const DEFAULT_WORK_DAYS = [1, 2, 3, 4, 5];
const DEFAULT_WORK_START = 9 * 60 + 30;
const DEFAULT_WORK_END = 19 * 60;
const DEFAULT_REPORT_TIME = 18 * 60 + 30;
const WEEKDAY_MAP = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const MAX_EPOCH_MS = 8_640_000_000_000_000;
const VALID_TASK_STATUSES = new Set(['todo', 'done']);

function parseClock(value, fallback = null) {
  if (typeof value !== 'string') return fallback;
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match) return fallback;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return fallback;
  return hour * 60 + minute;
}

function parseWorkDays(value) {
  if (!Array.isArray(value) || value.length === 0) return DEFAULT_WORK_DAYS;
  const days = [];
  for (const item of value) {
    if (Number.isInteger(item) && item >= 0 && item <= 6) {
      if (!days.includes(item)) days.push(item);
    } else if (typeof item === 'string') {
      const key = item.trim().slice(0, 3);
      const mapped = Object.entries(WEEKDAY_MAP).find(
        ([name]) => name.toLowerCase() === key.toLowerCase(),
      )?.[1];
      if (mapped !== undefined && !days.includes(mapped)) days.push(mapped);
    }
  }
  return days.length > 0 ? days : DEFAULT_WORK_DAYS;
}

function parseQuietRanges(value) {
  if (!value) return [];
  const list = Array.isArray(value) ? value : [value];
  const ranges = [];
  for (const item of list) {
    let start;
    let end;
    if (typeof item === 'string') {
      const parts = item.split(/[-~—]/).map((part) => part.trim());
      if (parts.length !== 2) continue;
      start = parseClock(parts[0], null);
      end = parseClock(parts[1], null);
    } else if (item && typeof item === 'object') {
      start = parseClock(item.start, null);
      end = parseClock(item.end, null);
    }
    if (start === null || start === undefined || end === null || end === undefined) continue;
    ranges.push({ start, end });
  }
  return ranges;
}

function isValidTimeZone(value) {
  if (typeof value !== 'string' || !value.trim()) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value.trim() }).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

function getTimeConfig(group) {
  let timezone = DEFAULT_TIMEZONE;
  let invalidTimezone = false;
  const rawTimezone = group && typeof group === 'object' ? group.timezone : undefined;
  if (rawTimezone !== undefined && rawTimezone !== null) {
    if (typeof rawTimezone !== 'string') {
      invalidTimezone = true;
    } else if (rawTimezone.trim()) {
      const trimmed = rawTimezone.trim();
      if (isValidTimeZone(trimmed)) timezone = trimmed;
      else invalidTimezone = true;
    }
  }
  let start = DEFAULT_WORK_START;
  let end = DEFAULT_WORK_END;
  const workHours = group?.workHours;
  if (Array.isArray(workHours) && workHours.length === 2) {
    start = parseClock(workHours[0], start);
    end = parseClock(workHours[1], end);
  } else if (typeof workHours === 'string') {
    const parts = workHours.split(/[-~—]/).map((part) => part.trim());
    if (parts.length === 2) {
      start = parseClock(parts[0], start);
      end = parseClock(parts[1], end);
    }
  } else if (workHours && typeof workHours === 'object') {
    start = parseClock(workHours.start, start);
    end = parseClock(workHours.end, end);
  }
  start = parseClock(group?.workStart, start);
  end = parseClock(group?.workEnd, end);
  return {
    timezone,
    invalidTimezone,
    workStart: start,
    workEnd: end,
    workdays: parseWorkDays(group?.workdays ?? group?.workWeekdays),
    quietHours: parseQuietRanges(group?.quietHours ?? group?.quiet),
  };
}

function getZonedParts(nowMs, timeZone) {
  const tz = typeof timeZone === 'string' && timeZone ? timeZone : DEFAULT_TIMEZONE;
  try {
    const formatter = new Intl.DateTimeFormat('en-US', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      weekday: 'short',
      hourCycle: 'h23',
    });
    const parts = {};
    for (const part of formatter.formatToParts(new Date(nowMs))) {
      if (part.type !== 'literal') parts[part.type] = part.value;
    }
    const year = Number(parts.year);
    const month = Number(parts.month);
    const day = Number(parts.day);
    let hour = Number(parts.hour);
    if (hour === 24) hour = 0;
    const minute = Number(parts.minute);
    const second = Number(parts.second);
    return {
      date: `${parts.year}-${parts.month}-${parts.day}`,
      year,
      month,
      day,
      hour,
      minute,
      second,
      minutes: hour * 60 + minute,
      weekday:
        WEEKDAY_MAP[parts.weekday] ??
        new Date(Date.UTC(year, month - 1, day)).getUTCDay(),
    };
  } catch {
    if (tz !== DEFAULT_TIMEZONE) return getZonedParts(nowMs, DEFAULT_TIMEZONE);
    throw new Error('invalid timezone');
  }
}

function addDays(dateStr, days) {
  const [year, month, day] = dateStr.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + days));
  return [
    date.getUTCFullYear(),
    String(date.getUTCMonth() + 1).padStart(2, '0'),
    String(date.getUTCDate()).padStart(2, '0'),
  ].join('-');
}

function validEpochMs(ms) {
  if (!Number.isFinite(ms) || !Number.isInteger(ms)) return null;
  if (ms <= 0 || ms > MAX_EPOCH_MS) return null;
  return ms;
}

function parseStrictZonedIso(value) {
  if (typeof value !== 'string') return null;
  const match =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|([+-])(\d{2}):(\d{2}))$/.exec(
      value.trim(),
    );
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6] ?? 0);
  const millisecond = match[7] ? Number(match[7].padEnd(3, '0')) : 0;
  if (month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) {
    return null;
  }
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const maxDay = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  if (day > maxDay) return null;
  let tzOffset = 0;
  if (match[8] !== 'Z') {
    const offsetHour = Number(match[10]);
    const offsetMinute = Number(match[11]);
    if (offsetHour > 23 || offsetMinute > 59) return null;
    const offset = (offsetHour * 60 + offsetMinute) * 60000;
    tzOffset = match[9] === '+' ? offset : -offset;
  }
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(hour, minute, second, millisecond);
  const localMs = date.getTime();
  if (!Number.isFinite(localMs)) return null;
  return validEpochMs(localMs - tzOffset);
}

function parseStrictTimestampMs(value) {
  if (typeof value === 'number') return validEpochMs(value);
  if (typeof value !== 'string') return null;
  const text = value.trim();
  if (!text) return null;
  if (/^-?\d+$/.test(text)) {
    if (text.startsWith('-')) return null;
    return validEpochMs(Number(text));
  }
  return parseStrictZonedIso(text);
}

function parseTask(raw, expectedGuid) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.guid !== 'string' || raw.guid !== expectedGuid) return null;
  if (typeof raw.summary !== 'string' || !raw.summary.trim()) return null;
  if (!raw.due || typeof raw.due !== 'object' || Array.isArray(raw.due)) return null;
  const dueMs = parseStrictTimestampMs(raw.due.timestamp);
  if (dueMs === null) return null;
  const hasStatus = raw.status !== undefined;
  let statusDone = false;
  if (hasStatus) {
    if (typeof raw.status !== 'string' || !VALID_TASK_STATUSES.has(raw.status)) return null;
    statusDone = raw.status === 'done';
  }
  let completedAt = null;
  if (raw.completed_at === undefined || raw.completed_at === null) {
    if (!statusDone) return null;
  } else if (raw.completed_at !== '0' && raw.completed_at !== 0 && raw.completed_at !== '') {
    completedAt = parseStrictTimestampMs(raw.completed_at);
    if (completedAt === null) return null;
  } else if (raw.completed_at === '' && !statusDone) {
    return null;
  }
  if (!Array.isArray(raw.members)) return null;
  const assignees = new Map();
  for (const member of raw.members) {
    if (!member || typeof member !== 'object' || member.role !== 'assignee') continue;
    if (member.type !== 'user') continue;
    if (typeof member.id !== 'string' || !/^ou_/.test(member.id)) continue;
    assignees.set(member.id, {
      openId: member.id,
      name: typeof member.name === 'string' ? member.name : '',
    });
  }
  return {
    guid: raw.guid,
    summary: raw.summary.trim(),
    dueMs,
    isAllDay: raw.due.is_all_day === true,
    completed: statusDone || completedAt !== null,
    completedAt,
    assignees: [...assignees.values()],
    updatedAt: raw.updated_at ?? raw.updatedAt ?? null,
  };
}

function getEtaValues(association) {
  const local =
    association.local && typeof association.local === 'object' && !Array.isArray(association.local)
      ? association.local
      : {};
  return [
    local.eta,
    local.etaMs,
    local.etaAt,
    association.eta,
    association.etaAt,
    association.etaMs,
  ].filter((value) => value !== undefined && value !== null && value !== '');
}

function getEtaMs(association) {
  const values = getEtaValues(association);
  if (values.length === 0) return null;
  for (const raw of values) {
    const ms = parseStrictTimestampMs(raw);
    if (ms !== null) return ms;
  }
  return NaN;
}

function getProgress(association) {
  const local =
    association.local && typeof association.local === 'object' && !Array.isArray(association.local)
      ? association.local
      : {};
  const raw = local.progress ?? association.progress;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
}

function getBlockedReason(association) {
  const local =
    association.local && typeof association.local === 'object' && !Array.isArray(association.local)
      ? association.local
      : {};
  const raw = local.blockedReason ?? local.reason;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
}

function isBlocked(association) {
  const local =
    association.local && typeof association.local === 'object' && !Array.isArray(association.local)
      ? association.local
      : {};
  if (local.blocked === true || association.blocked === true) return true;
  if (local.blocked === false) return false;
  const status = local.status ?? association.status;
  if (typeof status === 'string' && /blocked|阻塞/i.test(status)) return true;
  const progress = local.progress ?? association.progress;
  return typeof progress === 'string' && /blocked|阻塞/i.test(progress);
}

function inQuietHours(minutes, ranges) {
  for (const range of ranges) {
    if (range.start <= range.end) {
      if (minutes >= range.start && minutes <= range.end) return true;
    } else if (minutes >= range.start || minutes <= range.end) {
      return true;
    }
  }
  return false;
}

function getReportConfig(group, chatId, timing, timeConfig, chat, isWorkday, quiet) {
  const report = group?.report;
  if (!report || typeof report !== 'object' || Array.isArray(report)) return null;
  if (report.chatId !== chatId) return null;
  if (typeof report.rootMessageId !== 'string' || !/^om_/.test(report.rootMessageId)) {
    return null;
  }
  const reportMinutes =
    report.time === undefined ? DEFAULT_REPORT_TIME : parseClock(report.time, null);
  if (reportMinutes === null) return null;
  if (!isWorkday || quiet) return null;
  if (timing.minutes < timeConfig.workStart || timing.minutes > timeConfig.workEnd) {
    return null;
  }
  if (timing.minutes < reportMinutes) return null;
  const deadline = Math.max(reportMinutes, timeConfig.workEnd);
  if (timing.minutes > deadline) return null;
  const plans =
    chat && chat.plans && typeof chat.plans === 'object' && !Array.isArray(chat.plans)
      ? chat.plans
      : null;
  const claimKey = `__daily_report__:${timing.date}`;
  if (plans && plans[claimKey]) return null;
  return {
    chatId: report.chatId,
    rootMessageId: report.rootMessageId,
    claimKey,
  };
}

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

function unverifiedLabel(raw, guid) {
  if (raw && typeof raw.summary === 'string' && raw.summary.trim()) return raw.summary.trim();
  return guid;
}

function invalidateStaleFeedback(association, task) {
  const local =
    association.local &&
    typeof association.local === 'object' &&
    !Array.isArray(association.local)
      ? association.local
      : null;
  if (!local) return false;
  const feedbackBy = typeof local.feedbackBy === 'string' ? local.feedbackBy : null;
  if (!feedbackBy) return false;
  if (task.assignees.some((assignee) => assignee.openId === feedbackBy)) return false;
  let changed = false;
  for (const key of [
    'progress',
    'eta',
    'etaMs',
    'blocked',
    'blockedReason',
    'reason',
    'feedbackBy',
    'feedbackAt',
  ]) {
    if (key in local) {
      delete local[key];
      changed = true;
    }
  }
  if (Object.keys(local).length === 0) delete association.local;
  return changed;
}

function activeAssociations(chat = {}) {
  const associations =
    chat.associations && typeof chat.associations === 'object' && !Array.isArray(chat.associations)
      ? chat.associations
      : {};
  const byGuid = new Map();
  for (const association of Object.values(associations)) {
    if (!association || typeof association !== 'object') continue;
    if (association.cancelled === true) continue;
    if (typeof association.taskGuid !== 'string' || !association.taskGuid) continue;
    if (!byGuid.has(association.taskGuid)) byGuid.set(association.taskGuid, association);
  }
  return byGuid;
}

// 只并发 GET；按原顺序消费一批后再开始下一批，撤权时等在途请求结束。
export async function* readAssociations(chat, readTask, allowed, include = () => true) {
  const entries = [...activeAssociations(chat)].filter(([guid, association]) => include(guid, association));
  const limit = 4;
  for (let i = 0; i < entries.length; i += limit) {
    const batch = entries.slice(i, i + limit);
    const results = await Promise.allSettled(batch.map(async ([guid]) => {
      if (!allowed()) throw new Error('disabled');
      return readTask(guid);
    }));
    for (const [index, [guid, association]] of batch.entries()) {
      if (!allowed()) return;
      yield { guid, association, result: results[index], prefetched: batch.length > 1 };
    }
  }
}

function reportBuckets() {
  return {
    completedToday: [], overdueOpen: [], blockedProgress: [], tomorrowDue: [], unverified: [],
    createdToday: [], dueToday: [], estimated: [],
  };
}

function classifyTask(buckets, task, association, now, today, timezone) {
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
export async function summarizeTasks({ group, chat, readTask, canSend, mine, byPerson, getMembers, now = Date.now() }) {
  const { timezone, invalidTimezone } = getTimeConfig(group);
  if (invalidTimezone) return { ok: false, code: 'invalid_timezone' };
  const today = getZonedParts(now, timezone).date;
  const buckets = reportBuckets();
  const open = [];
  let unknown = 0;
  const disabled = { ok: false, code: 'disabled' };
  for await (const { guid, association, result } of readAssociations(chat, readTask, canSend)) {
    if (!canSend()) return disabled;
    const task = parseTask(result.value, guid);
    if (!task || (task.completed && task.completedAt === null)) {
      unknown++;
      continue;
    }
    if (mine && !task.assignees.some((person) => person.openId === mine)) continue;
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
  if (unknown) lines.push(mine ? '部分数据未核实，仅展示已确认结果。' : `${unknown} 项未核实，未计入以下统计。`);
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
    rows.push(owners.length ? `${owners.join('、')}：${label}` : label);
  }
  if (byPerson) rows.sort((a, b) => a.localeCompare(b, 'zh-CN'));
  if (rows.length) lines.push('', byPerson ? '**截至今日到期未完**' : '**待完成**');
  lines.push(...rows.slice(0, 20).map((r) => `- ${r}`));
  if (rows.length > 20) lines.push(`另有 ${rows.length - 20} 项未展开。`);
  return { ok: true, partial: unknown > 0, text: lines.join('\n') };
}

function buildReportText({ buckets, today, timeZone }) {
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

export async function checkGroup({
  chatId,
  group,
  chat,
  now,
  canSend,
  save,
  readTask,
  sendThread,
  history = new Map(),
}) {
  const allowed = () => (typeof canSend === 'function' ? Boolean(canSend()) : false);
  const result = { chatId, checked: 0, followups: [], reportSent: false };
  if (!chatId || !chat || typeof chat !== 'object') return result;
  if (group && group.enabled === false) return result;
  if (!Number.isFinite(now)) return result;
  if (!allowed()) return result;
  const timeConfig = getTimeConfig(group);
  if (timeConfig.invalidTimezone) return result;
  const timing = getZonedParts(now, timeConfig.timezone);
  const isWorkday = timeConfig.workdays.includes(timing.weekday);
  const quiet = inQuietHours(timing.minutes, timeConfig.quietHours);
  const inWorkHours =
    timing.minutes >= timeConfig.workStart && timing.minutes <= timeConfig.workEnd;
  const followupWindow = isWorkday && !quiet && inWorkHours;
  const reportConfig = getReportConfig(
    group,
    chatId,
    timing,
    timeConfig,
    chat,
    isWorkday,
    quiet,
  );
  if (!followupWindow && !reportConfig) return result;

  const buckets = reportBuckets();
  let disabled = false;
  const include = (guid, association) => {
    if (reportConfig || association.local?.feedbackBy) return true;
    if (association.followupStopped || association.lastFollowupWorkday === timing.date ||
        association.followupClaims?.[timing.date]) return false;
    const last = history.get(guid);
    return last === undefined || now < last || now - last >= 15 * 60_000;
  };

  for await (const { guid, association, result: read, prefetched } of readAssociations(chat, readTask, allowed, include)) {
    if (!allowed()) return result;
    let raw = read.value;
    let task = parseTask(raw, guid);
    result.checked += 1;
    // 同批慢请求和前一条发送都可能让预读过期。重新读取后再判断改派、阻塞和截止时间。
    if (prefetched && followupWindow && task && !task.completed && !task.isAllDay &&
        now > task.dueMs && !association.followupStopped && association.lastFollowupWorkday !== timing.date) {
      try {
        raw = await readTask(guid);
      } catch {
        raw = null;
      }
      if (!allowed()) return result;
      task = parseTask(raw, guid);
    }
    if (task?.completedAt && getZonedParts(task.completedAt, timeConfig.timezone).date < timing.date) {
      history.set(guid, now);
    } else {
      history.delete(guid);
    }
    if (!task) {
      if (reportConfig) buckets.unverified.push(unverifiedLabel(raw, guid));
      continue;
    }
    if (invalidateStaleFeedback(association, task)) {
      try {
        save();
      } catch {
        // 本地状态保存失败时仍按失效后的内存反馈判定本次跟进。
      }
    }
    if (reportConfig) classifyTask(buckets, task, association, now, timing.date, timeConfig.timezone);
    if (!followupWindow) continue;
    if (task.completed || task.isAllDay) continue;
    if (association.followupStopped === true) continue;
    if (isBlocked(association)) continue;
    if (association.lastFollowupWorkday === timing.date) continue;
    if (association.followupClaims && association.followupClaims[timing.date]) continue;
    if (!(now > task.dueMs)) continue;
    const eta = getEtaMs(association);
    if (Number.isNaN(eta)) continue;
    if (eta !== null && !(now > eta)) continue;
    if (task.assignees.length !== 1) continue;
    const rootId = association.rootId;
    if (typeof rootId !== 'string' || !/^om_/.test(rootId)) continue;
    if (!allowed()) {
      disabled = true;
      break;
    }
    const previous = {
      lastFollowupWorkday: association.lastFollowupWorkday,
      lastFollowupAt: association.lastFollowupAt,
      lastFollowupStatus: association.lastFollowupStatus,
    };
    association.lastFollowupWorkday = timing.date;
    association.lastFollowupAt = now;
    association.lastFollowupStatus = 'sending';
    try {
      save();
    } catch {
      Object.assign(association, previous);
      continue;
    }
    if (!allowed()) {
      disabled = true;
      break;
    }
    const assignee = task.assignees[0];
    const text = `逾期提醒：任务「${task.summary}」已超过截止时间，请负责人反馈进度或预计完成时间（ETA）。`;
    try {
      const sent = await sendThread({
        chatId,
        rootId,
        text,
        mentions: [{ openId: assignee.openId, name: assignee.name || '' }],
      });
      if (sent === false || (sent && typeof sent === 'object' && sent.ok === false)) {
        throw new Error('send failed');
      }
      association.lastFollowupStatus = 'sent';
      association.lastFollowupSentAt = now;
      if (sent && typeof sent === 'object' && typeof sent.messageId === 'string') {
        association.lastFollowupMessageId = sent.messageId;
      }
      try {
        save();
      } catch {
        // 已发送；保留去重记录。
      }
      result.followups.push(guid);
    } catch {
      association.lastFollowupStatus = 'failed';
      try {
        save();
      } catch {
        // 保留去重记录，失败不重发。
      }
    }
    if (!allowed()) {
      disabled = true;
      break;
    }
  }
  if (disabled || !reportConfig) return result;
  if (!allowed()) return result;
  const reportText = buildReportText({
    buckets,
    today: timing.date,
    timeZone: timeConfig.timezone,
  });
  if (!reportText) return result;
  if (!chat.plans || typeof chat.plans !== 'object' || Array.isArray(chat.plans)) {
    chat.plans = {};
  }
  const plans = chat.plans;
  if (plans[reportConfig.claimKey]) return result;
  const claim = {
    messageId: reportConfig.claimKey,
    items: [],
    reportWorkday: timing.date,
    reportChatId: chatId,
    reportRootMessageId: reportConfig.rootMessageId,
    reportStatus: 'sending',
    claimedAt: now,
  };
  plans[reportConfig.claimKey] = claim;
  try {
    save();
  } catch {
    delete plans[reportConfig.claimKey];
    return result;
  }
  if (!allowed()) return result;
  try {
    const sent = await sendThread({
      chatId,
      rootId: reportConfig.rootMessageId,
      text: reportText,
      mentions: [],
    });
    if (sent === false || (sent && typeof sent === 'object' && sent.ok === false)) {
      throw new Error('send failed');
    }
    claim.reportStatus = 'sent';
    claim.reportSentAt = now;
    if (sent && typeof sent === 'object' && typeof sent.messageId === 'string') {
      claim.reportMessageId = sent.messageId;
    }
    try {
      save();
    } catch {
      // 已发送。
    }
    result.reportSent = true;
  } catch {
    claim.reportStatus = 'failed';
    try {
      save();
    } catch {
      // 保留去重记录，失败不重发。
    }
  }
  return result;
}
