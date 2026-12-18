export const DEFAULT_TIMEOUTS = Object.freeze({ idleMinutes: 30, maxTurnMinutes: 240 });

function pickMinutes(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return n;
}

export function normalizeTimeouts(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  return {
    idleMinutes: pickMinutes(source.idleMinutes, DEFAULT_TIMEOUTS.idleMinutes),
    maxTurnMinutes: pickMinutes(source.maxTurnMinutes, DEFAULT_TIMEOUTS.maxTurnMinutes),
  };
}

export function timeoutMs(timeouts) {
  const cfg = normalizeTimeouts(timeouts);
  return {
    idleMs: cfg.idleMinutes * 60_000,
    maxTurnMs: cfg.maxTurnMinutes * 60_000,
  };
}

export function timeoutText(kind, timeouts) {
  const cfg = normalizeTimeouts(timeouts);
  if (kind === 'maxTurn') return `整轮超时（${cfg.maxTurnMinutes} 分钟）`;
  return `空闲超时（${cfg.idleMinutes} 分钟无输出）`;
}

/**
 * 轮询用纯函数：返回 'idle' | 'maxTurn' | null。
 * - 用户已发起停止、或已有超时标记时不再触发；
 * - 等待本人授权 / 等待其它 bot 协作时暂停空闲计时；
 * - 整轮计时从 run 开始算总时长（等待也计入）。
 */
export function checkTimeout({
  now,
  startedAt,
  lastActivityAt,
  approvalPending = false,
  peerPending = false,
  stopping = false,
  timeoutKind = null,
  idleMs = 0,
  maxTurnMs = 0,
}) {
  if (timeoutKind || stopping) return null;
  if (idleMs > 0 && !approvalPending && !peerPending && now - lastActivityAt > idleMs) {
    return 'idle';
  }
  if (maxTurnMs > 0 && now - startedAt > maxTurnMs) return 'maxTurn';
  return null;
}
