/**
 * 会话级任务队列：同一 scope 串行、不同 scope 并行；准备阶段（附件/Linear/peers）也串行。
 */
export function createTaskQueueManager({ log, isClosed, prepare, run }) {
  const scopeStates = new Map();

  function get(scope) {
    let st = scopeStates.get(scope);
    if (!st) {
      st = {
        scope,
        queue: [],
        running: false,
        active: null,
        prepQueue: [],
        prepChain: Promise.resolve(),
      };
      scopeStates.set(scope, st);
    }
    return st;
  }

  function schedulePreparation(scope, ctx) {
    const st = get(scope);
    ctx.cancelRequested ??= false;
    st.prepQueue.push(ctx);
    const task = async () => {
      let failure;
      try {
        if (ctx.cancelRequested || isClosed()) return;
        await prepare(ctx, st);
      } catch (err) {
        log.error('准备消息失败', { scope: ctx.scope, error: err instanceof Error ? err.message : String(err) });
        failure = err;
      } finally {
        st.prepQueue = st.prepQueue.filter((item) => item !== ctx);
        if (!ctx.enqueued && !ctx.cancelSettled) {
          ctx.onTaskReject?.(failure ?? new Error('任务未进入执行队列'));
        }
      }
    };
    st.prepChain = st.prepChain.then(task);
  }

  function clearQueue(st) {
    return st.queue.splice(0);
  }

  function cancelPending(st) {
    const preparing = st.prepQueue.filter((ctx) => !ctx.enqueued && !ctx.cancelSettled);
    for (const ctx of [...clearQueue(st), ...preparing]) {
      ctx.cancelRequested = true;
      ctx.cancelSettled = true;
      try {
        ctx.linear?.cancel?.('排队中被停止');
      } catch (err) {
        log.warn('取消排队任务的 Linear 状态失败', { error: String(err) });
      }
      ctx.onTaskReject?.(new Error('排队任务已取消'));
    }
  }

  function enqueue(ctx) {
    if (ctx.cancelRequested || isClosed()) return;
    ctx.enqueued = true;
    const st = get(ctx.scope);
    st.queue.push(ctx);
    if (!st.running) {
      st.running = true;
      void drain(st);
    }
  }

  async function drain(st) {
    try {
      while (st.queue.length > 0 && !isClosed()) {
        const ctx = st.queue.shift();
        if (!ctx) continue;
        let result;
        try {
          result = await run(ctx, st);
        } catch (err) {
          log.error('任务执行异常', { scope: ctx.scope, error: err instanceof Error ? err.message : String(err) });
          ctx.onTaskReject?.(err);
          continue;
        }
        ctx.onTaskDone?.(result);
      }
    } catch (err) {
      log.error('队列处理异常', {
        scope: st.scope,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      st.active = null;
      st.running = false;
      if (st.queue.length > 0 && !isClosed()) {
        st.running = true;
        void drain(st);
      }
    }
  }

  return {
    get,
    schedulePreparation,
    enqueue,
    states: () => scopeStates.values(),
    clearQueue,
    cancelPending,
  };
}
