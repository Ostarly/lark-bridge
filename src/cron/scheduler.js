import { errorMessage, log as defaultLog } from '../log.js';
import { latestDueAt, matchCron, MAX_LOOKBACK_MS } from './expression.js';
import { CronStore } from './store.js';
import { runExecJob } from './exec.js';

const MAX_CATCHUP_LAG_MS = 90_000;
const MESSAGE_LIMIT = 12_000;

function truncate(text, limit = MESSAGE_LIMIT) {
  const source = String(text ?? '');
  if (source.length <= limit) return source;
  return `${source.slice(0, limit)}\n…（已截断，共 ${source.length} 字）`;
}

export function createCronScheduler({
  stateDir,
  profile = 'default',
  workspace,
  log = defaultLog,
  runPrompt,
  sendText,
  now = () => Date.now(),
  intervalMs = 20_000,
  maxConcurrent = 3,
}) {
  const store = new CronStore(stateDir);
  const running = new Map();
  const background = new Set();
  const recovered = store.recoverInterrupted(now());
  if (recovered.length > 0) {
    log.warn('上次进程中断的定时任务已标记失败，不自动重跑', { profile, jobs: recovered });
  }

  function listJobs() {
    return store.readJobs(log).jobs;
  }

  function getJob(id) {
    return listJobs().find((job) => job.id === id) ?? null;
  }

  function getJobState(id) {
    return store.getJobState(id);
  }

  function isRunning(id) {
    return running.has(id);
  }

  function isAtCapacity() {
    return running.size >= maxConcurrent;
  }

  function appendHistory(job, fields) {
    return store.appendHistory({
      jobId: job.id,
      name: job.name,
      action: job.action,
      ...fields,
    });
  }

  function trackBackground(promise) {
    background.add(promise);
    promise.then(() => background.delete(promise), (err) => {
      background.delete(promise);
      log.error('记录定时任务阻塞状态失败', { error: errorMessage(err) });
    });
    return promise;
  }

  async function deliver(job, text, errors) {
    try {
      if (typeof sendText !== 'function') throw new Error('未配置消息发送器');
      await sendText(job.chatId, text, job);
    } catch (err) {
      errors.push(errorMessage(err).slice(0, 500));
      log.warn('定时任务通知失败', { profile, job: job.id });
    }
  }

  function notifyFailure(job, message, errors) {
    return deliver(job, `❌ 定时任务「${job.name}」执行失败：${truncate(message, 2000)}`, errors);
  }

  function hasCycle(job, jobs, path = new Set(), checked = new Set()) {
    if (path.has(job.id)) return true;
    if (checked.has(job.id)) return false;
    path.add(job.id);
    for (const id of job.dependsOn) {
      const dep = jobs.find((item) => item.id === id);
      if (dep && hasCycle(dep, jobs, path, checked)) return true;
    }
    path.delete(job.id);
    checked.add(job.id);
    return false;
  }

  function checkDependencies(job, jobs, { scheduledAt, manual = false }) {
    if (!job.dependsOn.length) return { status: 'ok' };
    if (hasCycle(job, jobs)) return { status: 'blocked', reason: '任务存在循环依赖' };
    // 按下游两个计划时刻之间的区间匹配上游，不使用首次启动时间或实际完成时间。
    const floor = scheduledAt - MAX_LOOKBACK_MS - 1;
    const previous = latestDueAt(job.schedule, floor, scheduledAt - 1) ?? floor;
    for (const depId of job.dependsOn) {
      const dep = jobs.find((item) => item.id === depId);
      if (!dep) return { status: 'blocked', reason: `依赖任务 ${depId} 不存在` };
      if (!dep.enabled) return { status: 'blocked', reason: `依赖任务 ${depId} 已停用` };
      const st = store.getJobState(depId);
      const wait = { status: 'wait', reason: `依赖任务 ${depId} 等待执行或运行中` };
      if (manual) {
        if (running.has(depId) || st.pendingDueAt != null) return wait;
        if (st.lastStatus !== 'ok') return { status: 'blocked', reason: `依赖任务 ${depId} 最近未成功` };
        continue;
      }
      const due = latestDueAt(dep.schedule, previous, scheduledAt);
      if (due !== null) {
        if (st.pendingDueAt === due || (st.lastDueAt != null && st.lastDueAt < due)) return wait;
        // 手动运行只更新 lastStatus，不能为计划批次背书。历史用于跨批次补跑。
        const status = st.lastScheduledAt === due ? st.lastAutoStatus : undefined;
        if (status === 'running') return wait;
        const recorded = status ?? store.history.findLast((item) =>
          item.jobId === depId && !item.manual && item.scheduledAt === due)?.status;
        if (recorded === 'ok') continue;
      }
      return { status: 'blocked', reason: `依赖任务 ${depId} 本轮尚未成功` };
    }
    return { status: 'ok' };
  }

  function misfireDecision(job, due, at) {
    const lag = at - due;
    if (job.misfirePolicy === 'skip') {
      if (lag > MAX_CATCHUP_LAG_MS) {
        return { skip: true, reason: `错过触发 ${Math.round(lag / 1000)} 秒（skip）` };
      }
      return { skip: false };
    }
    if (job.misfirePolicy === 'withinWindow') {
      const limitMs = job.maxDelayMinutes * 60_000;
      if (lag > limitMs) {
        return { skip: true, reason: `超出允许延迟 ${job.maxDelayMinutes} 分钟` };
      }
      return { skip: false };
    }
    return { skip: false };
  }

  function handleSkipped(job, due, at, reason) {
    store.patchJobState(job.id, {
      lastDueAt: due,
      pendingDueAt: undefined,
      lastSkippedAt: at,
      lastSkippedDueAt: due,
    });
    appendHistory(job, {
      status: 'skipped',
      scheduledAt: due,
      startedAt: at,
      finishedAt: at,
      durationMs: 0,
      catchUp: at - due > MAX_CATCHUP_LAG_MS,
      manual: false,
      error: reason,
    });
    log.warn('定时任务错过触发，按策略跳过', { profile, job: job.id, name: job.name, reason });
  }

  async function handleBlocked(job, { due, at }, reason) {
    const finishedAt = now();
    store.patchJobState(job.id, {
      lastDueAt: due,
      pendingDueAt: undefined,
      lastAutoStatus: 'blocked',
      lastScheduledAt: due,
      lastRunAt: at,
      lastFinishedAt: finishedAt,
      lastStatus: 'error',
      lastError: truncate(reason, 500),
    });
    const notificationErrors = [];
    await notifyFailure(job, reason, notificationErrors);
    appendHistory(job, {
      notificationErrors,
      status: 'blocked',
      scheduledAt: due,
      startedAt: at,
      finishedAt,
      durationMs: Math.max(0, finishedAt - at),
      manual: false,
      catchUp: at - due > MAX_CATCHUP_LAG_MS,
      error: reason.slice(0, 500),
    });
    log.error('定时任务依赖未满足', { profile, job: job.id, name: job.name, error: reason });
  }

  async function runJob(job, { scheduledAt, manual = false, catchUp = false } = {}) {
    const startedAt = now();
    store.patchJobState(job.id, {
      lastRunAt: startedAt,
      lastStatus: 'running',
      lastError: undefined,
      // 接管等待批次和标记 running 必须在同一次原子写入中完成。
      ...(manual ? {} : {
        lastDueAt: scheduledAt, lastScheduledAt: scheduledAt,
        pendingDueAt: undefined, lastAutoStatus: 'running',
      }),
    });
    log.info('定时任务开始', {
      profile,
      job: job.id,
      name: job.name,
      action: job.action,
      manual,
      catchUp,
    });
    const notificationErrors = [];
    let failure;
    try {
      if (job.action === 'prompt') {
        if (typeof runPrompt !== 'function') throw new Error('未配置 prompt 执行器');
        const result = await runPrompt(job);
        if (Array.isArray(result?.notificationErrors)) {
          notificationErrors.push(...result.notificationErrors.slice(0, 10).map((e) => String(e).slice(0, 500)));
        }
        if (result && result.status && result.status !== 'succeeded') {
          throw new Error(result.error || `任务未成功（${result.status}）`);
        }
        if (job.expectPattern) {
          const output = typeof result?.output === 'string' ? result.output : '';
          const matched = new RegExp(job.expectPattern).test(output);
          if (!matched) {
            throw new Error(`任务输出不符合期望 /${job.expectPattern}/`);
          }
        }
      } else {
        const result = await runExecJob(job, { workspace, profile });
        if (job.notify === 'always' || (job.notify === 'output' && result.stdout)) {
          await deliver(job, truncate(result.stdout || '（无输出）'), notificationErrors);
        }
      }
    } catch (err) {
      failure = errorMessage(err) || '任务失败';
    }
    const finishedAt = now();
    const status = failure ? 'error' : 'ok';
    const durationMs = Math.max(0, finishedAt - startedAt);
    store.patchJobState(job.id, {
      lastStatus: status,
      ...(manual ? {} : { lastAutoStatus: status }),
      lastFinishedAt: finishedAt,
      lastError: failure?.slice(0, 500),
    });
    if (failure) {
      log.error('定时任务失败', { profile, job: job.id, name: job.name, error: failure });
      await notifyFailure(job, failure, notificationErrors);
    } else {
      log.info('定时任务完成', { profile, job: job.id, name: job.name, durationMs });
    }
    appendHistory(job, {
      status, scheduledAt, startedAt, finishedAt, durationMs, manual, catchUp,
      error: failure?.slice(0, 500), notificationErrors,
    });
  }

  function trigger(job, meta = {}) {
    if (meta.manual && store.getJobState(job.id).pendingDueAt != null) {
      throw new Error(`定时任务 ${job.id} 正在等待执行`);
    }
    if (running.has(job.id)) {
      throw new Error(`定时任务 ${job.id} 正在运行`);
    }
    if (running.size >= maxConcurrent) {
      throw new Error(`定时任务并发已满（${running.size}/${maxConcurrent}）`);
    }
    const promise = runJob(job, meta).finally(() => {
      running.delete(job.id);
    });
    running.set(job.id, promise);
    return promise;
  }

  function triggerFromTick(job, meta) {
    try {
      void trigger(job, meta).catch((err) => {
        log.warn('触发定时任务失败', { profile, job: job.id, error: errorMessage(err) });
      });
    } catch (err) {
      log.warn('触发定时任务失败', { profile, job: job.id, error: errorMessage(err) });
    }
  }

  function tick(at = now()) {
    const jobs = listJobs();
    for (const job of jobs) {
      if (running.has(job.id)) continue;
      const st = store.getJobState(job.id);
      if (st.lastDueAt == null) {
        store.patchJobState(job.id, { lastDueAt: at });
        continue;
      }
      const latest = latestDueAt(job.schedule, st.lastDueAt, at);
      const pending = st.pendingDueAt;
      if (pending == null && latest === null) continue;
      if (!job.enabled) {
        store.patchJobState(job.id, { lastDueAt: latest ?? pending, pendingDueAt: undefined });
        continue;
      }
      // 先淘汰不再有效的等待项，再用同一轮检查处理最新批次。
      if (pending != null) {
        let reason;
        if (!matchCron(job.schedule, new Date(pending))) reason = '计划已变更，原等待时刻不再有效';
        else if (at - pending > MAX_LOOKBACK_MS) reason = '等待已超过 7 天回看范围';
        else if (latest !== null) reason = '已有更新的计划批次';
        if (reason) {
          handleSkipped(job, pending, at, reason);
          if (latest === null) continue;
        }
      }
      const due = latest ?? pending;
      if (due > at) continue;
      const misfire = misfireDecision(job, due, at);
      if (misfire.skip) {
        handleSkipped(job, due, at, misfire.reason);
        continue;
      }
      const deps = checkDependencies(job, jobs, { scheduledAt: due });
      if (deps.status === 'blocked') {
        trackBackground(handleBlocked(job, { due, at }, deps.reason));
        continue;
      }
      if (deps.status === 'wait' || isAtCapacity()) {
        if (pending !== due) {
          store.patchJobState(job.id, { lastDueAt: due, pendingDueAt: due });
        }
        continue;
      }
      triggerFromTick(job, { scheduledAt: due, catchUp: at - due > MAX_CATCHUP_LAG_MS });
    }
  }

  function runNow(id) {
    const job = getJob(id);
    if (!job) throw new Error(`找不到定时任务 ${id}`);
    const deps = checkDependencies(job, listJobs(), {
      scheduledAt: now(),
      manual: true,
    });
    if (deps.status !== 'ok') throw new Error(deps.reason || '依赖未满足');
    return trigger(job, { manual: true });
  }

  function setEnabled(id, enabled) {
    const job = store.setJobEnabled(id, enabled);
    if (!job) return null;
    if (job.enabled && store.getJobState(id).pendingDueAt == null) store.patchJobState(id, { lastDueAt: now() });
    if (!job.enabled) store.patchJobState(id, { pendingDueAt: undefined });
    return job;
  }

  let timer = null;
  let stopped = false;

  function start() {
    if (timer || stopped) return;
    tick();
    timer = setInterval(() => {
      tick();
    }, intervalMs);
    timer.unref?.();
  }

  function stop() {
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  async function idle() {
    while (running.size > 0 || background.size > 0) {
      await Promise.allSettled([...running.values(), ...background]);
    }
  }

  function getHistory(jobId, limit = 20) {
    return store.readHistory({ jobId, limit });
  }

  return {
    start,
    stop,
    tick,
    idle,
    listJobs,
    getJob,
    getJobState,
    getHistory,
    isRunning,
    isAtCapacity,
    runNow,
    setEnabled,
    store,
  };
}
