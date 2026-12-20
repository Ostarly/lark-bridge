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
    ctx.cancelRequested = false;
    st.prepQueue.push(ctx);
    const task = async () => {
      try {
        if (ctx.cancelRequested || isClosed()) return;
        await prepare(ctx, st);
      } catch (err) {
        log.error('准备消息失败', { scope: ctx.scope, error: err instanceof Error ? err.message : String(err) });
        ctx.onTaskReject?.(err);
      } finally {
        st.prepQueue = st.prepQueue.filter((item) => item !== ctx);
        if (!ctx.enqueued) ctx.onTaskReject?.(new Error('任务未进入执行队列'));
      }
    };
    st.prepChain = st.prepChain.then(task);
  }

  function enqueue(ctx) {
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
        } finally {
          ctx.onTaskDone?.(result);
        }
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
    clearQueue(st) {
      st.queue.length = 0;
    },
  };
}
