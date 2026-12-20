const FIELD_DEFS = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'dayOfMonth', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12 },
  { name: 'dayOfWeek', min: 0, max: 7 },
];

export const MAX_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;

function parseFieldNumber(text, def) {
  if (!/^\d+$/.test(text)) {
    throw new Error(`${def.name} 字段非法：${text || '(空)'}`);
  }
  const value = Number(text);
  if (value < def.min || value > def.max) {
    throw new Error(`${def.name} 超出范围 ${def.min}-${def.max}：${value}`);
  }
  return value;
}

function parseCronField(text, def) {
  if (!text) throw new Error(`${def.name} 字段为空`);
  const values = new Set();
  for (const part of text.split(',')) {
    if (!part) throw new Error(`${def.name} 字段非法：${text}`);
    let range = part;
    let step = 1;
    const slash = part.indexOf('/');
    if (slash !== -1) {
      range = part.slice(0, slash);
      const stepText = part.slice(slash + 1);
      step = Number(stepText);
      if (!Number.isInteger(step) || step <= 0) {
        throw new Error(`${def.name} 步骤非法：${part}`);
      }
    }
    let start;
    let end;
    if (range === '*') {
      start = def.min;
      end = def.max;
    } else if (range.includes('-')) {
      const [a, b] = range.split('-');
      if (b === undefined || b.includes('-')) throw new Error(`${def.name} 范围非法：${range}`);
      start = parseFieldNumber(a, def);
      end = parseFieldNumber(b, def);
      if (start > end) throw new Error(`${def.name} 范围倒序：${range}`);
    } else {
      start = parseFieldNumber(range, def);
      end = slash === -1 ? start : def.max;
    }
    for (let v = start; v <= end; v += step) {
      values.add(def.name === 'dayOfWeek' && v === 7 ? 0 : v);
    }
  }
  return { values, any: text === '*' };
}

/** 解析标准 5 段 cron 表达式（分 时 日 月 周），周字段 0/7 都表示周日。 */
export function parseCronExpr(expr) {
  const source = String(expr ?? '').trim();
  const parts = source.split(/\s+/).filter(Boolean);
  if (parts.length !== 5) {
    throw new Error(`cron 表达式需要 5 段（分 时 日 月 周）：${source || '(空)'}`);
  }
  const parsed = {};
  FIELD_DEFS.forEach((def, index) => {
    parsed[def.name] = parseCronField(parts[index], def);
  });
  return parsed;
}

export function matchCron(expr, date) {
  const c = typeof expr === 'string' ? parseCronExpr(expr) : expr;
  if (!c.minute.values.has(date.getMinutes())) return false;
  if (!c.hour.values.has(date.getHours())) return false;
  if (!c.month.values.has(date.getMonth() + 1)) return false;
  const domMatch = c.dayOfMonth.values.has(date.getDate());
  const dowMatch = c.dayOfWeek.values.has(date.getDay());
  if (c.dayOfMonth.any && c.dayOfWeek.any) return true;
  if (c.dayOfMonth.any) return dowMatch;
  if (c.dayOfWeek.any) return domMatch;
  // 标准 cron 语义：日、周都限定时满足其一即可。
  return domMatch || dowMatch;
}

/**
 * 返回 (afterMs, nowMs] 内最近一次应触发的时刻（毫秒）；没有则返回 null。
 * 最多回看 7 天，避免休眠/停机很久后逐分钟扫描过久。
 */
export function latestDueAt(expr, afterMs, nowMs, maxLookbackMs = MAX_LOOKBACK_MS) {
  const compiled = parseCronExpr(expr);
  if (!(nowMs > afterMs)) return null;
  const floor = Math.max(afterMs + 1, nowMs - maxLookbackMs);
  let t = Math.ceil(floor / 60_000) * 60_000;
  let latest = null;
  for (; t <= nowMs; t += 60_000) {
    if (matchCron(compiled, new Date(t))) latest = t;
  }
  return latest;
}
