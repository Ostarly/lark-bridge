import { computeCost } from '../pricing.js';

export function statusFromTerminal(terminal) {
  switch (terminal) {
    case 'done':
      return 'succeeded';
    case 'timeout':
      return 'timed_out';
    case 'interrupted':
      return 'cancelled';
    case 'error':
    default:
      return 'failed';
  }
}

/**
 * 标准任务结果：与卡片展示解耦；通知失败只记录在 notificationErrors，不改变任务本身状态。
 */
export function buildTaskResult({
  state,
  taskId,
  source = 'chat',
  startedAt,
  finishedAt,
  error,
  notificationErrors = [],
}) {
  const start = startedAt ?? state?.startedAt ?? Date.now();
  const end = finishedAt ?? state?.finishedAt ?? Date.now();
  let costUsd = null;
  if (state?.usageTotals && state?.pricing) {
    try {
      const cost = computeCost(state.usageTotals, state.pricing);
      if (Number.isFinite(cost)) costUsd = cost;
    } catch {
      costUsd = null;
    }
  }
  const status = statusFromTerminal(state?.terminal);
  return {
    taskId,
    source,
    status,
    terminal: state?.terminal ?? 'error',
    durationMs: Math.max(0, end - start),
    output: state?.finalText ?? '',
    error: error ?? state?.error ?? (status === 'failed' ? '任务失败' : null),
    errorDetail: status === 'failed' ? error ?? state?.error ?? null : null,
    timeoutKind: state?.timeoutKind ?? null,
    sessionId: state?.sessionId ?? null,
    usage: {
      tokens: state?.usageTotals ?? null,
      costUsd,
    },
    notificationErrors,
  };
}
