const DEFAULT_TIMEZONE = 'Asia/Shanghai';
const DEFAULT_WORK_DAYS = [1, 2, 3, 4, 5];
const DEFAULT_WORK_START = 9 * 60 + 30;
const DEFAULT_WORK_END = 19 * 60;
const DEFAULT_REPORT_TIME = 18 * 60 + 30;
const WEEKDAY_MAP = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const MAX_EPOCH_MS = 8_640_000_000_000_000;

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

export function getTimeConfig(group) {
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

export function getZonedParts(nowMs, timeZone) {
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

export function addDays(dateStr, days) {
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

export function parseStrictTimestampMs(value) {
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

export function inQuietHours(minutes, ranges) {
  for (const range of ranges) {
    if (range.start <= range.end) {
      if (minutes >= range.start && minutes <= range.end) return true;
    } else if (minutes >= range.start || minutes <= range.end) {
      return true;
    }
  }
  return false;
}

export function getReportConfig(group, chatId, timing, timeConfig, chat, isWorkday, quiet) {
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
