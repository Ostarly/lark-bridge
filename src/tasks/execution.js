import { applyDshEvent, applyExit, applyTimeout } from '../card.js';
import { errorMessage } from '../log.js';
import { checkTimeout, timeoutMs, timeoutText } from '../timeouts.js';

/** final 是模型的回答，不是进程退出。等待 done 时继续计时，不提前发布终态。 */
export async function executeTask({ active, timeouts, start, onStarted, log, label, scope }) {
  const { state } = active;
  if (active.stopping) {
    applyExit(state, null, { stopping: true, label });
    return;
  }
  const limits = timeoutMs(timeouts);
  let finalEvent;
  let exit;
  let finished = false;
  function onEvent(event) {
    if (finished || active.timeoutKind || active.stopping) return;
    active.lastActivityAt = Date.now();
    if (event.type === 'final' || event.type === 'error') {
      if (finalEvent?.type !== 'error') finalEvent = event;
      return;
    }
    applyDshEvent(state, event);
    active.updateCard?.();
  }

  const timer = setInterval(() => {
    const kind = checkTimeout({
      now: Date.now(), startedAt: state.startedAt, lastActivityAt: active.lastActivityAt,
      approvalPending: Boolean(state.approvalPending), peerPending: Boolean(state.peerPending),
      stopping: active.stopping, timeoutKind: active.timeoutKind, ...limits,
    });
    if (kind) {
      active.timeoutKind = kind;
      active.stop?.();
    }
    if (!active.timeoutKind) active.updateCard?.();
  }, 1000);

  try {
    const run = start(onEvent);
    active.stop = () => {
      active.pluginAbort?.abort();
      run.stop();
    };
    if (active.stopping) active.stop();
    try {
      if (run.pid) onStarted(run);
    } catch (err) {
      active.stop();
      await run.done;
      throw err;
    }
    exit = await run.done;
  } catch (err) {
    exit = { code: null, spawnError: errorMessage(err) };
  } finally {
    finished = true;
    active.pluginAbort?.abort();
    clearInterval(timer);
    active.stop = null;
  }

  if (active.timeoutKind) {
    applyTimeout(state, { kind: active.timeoutKind, text: timeoutText(active.timeoutKind, timeouts) });
  } else if (!active.stopping) {
    if (exit.spawnError || exit.signal) {
      applyDshEvent(state, { type: 'error', message: exit.spawnError || `${label} 收到 ${exit.signal}` });
    } else if (finalEvent) {
      applyDshEvent(state, finalEvent);
    }
    if (typeof exit.code === 'number' && exit.code !== 0) {
      log.warn(`${label} 非零退出`, { scope, code: exit.code });
    }
  }
  applyExit(state, exit, { stopping: active.stopping, timeoutKind: active.timeoutKind, label });
}
