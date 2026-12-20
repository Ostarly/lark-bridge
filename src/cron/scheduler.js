import { errorMessage, log as defaultLog } from '../log.js';
import { latestDueAt, MAX_LOOKBACK_MS } from './expression.js';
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
  const pending = new Map();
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
    promise.finally(() => background.delete(promise));
    return promise;
  }

  async function notifyFailure(job, message) {
    if (typeof sendText !== 'function') return;
    try {
      await sendText(job.chatId, `❌ 定时任务「${job.name}」执行失败：${truncate(message, 2000)}`);
    } catch (sendErr) {
      log.warn('发送定时任务失败通知失败', {
        profile,
        job: job.id,
        error: errorMessage(sendErr),
      });
    }
  }

  function checkDependencies(job, jobs, { scheduledAt, prevDue, manual = false }) {
    for (const depId of job.dependsOn ?? []) {
      const depJob = jobs.find((item) => item.id === depId);
      if (!depJob) return { status: 'blocked', reason: `依赖任务 ${depId} 不存在` };
      if (!depJob.enabled) return { status: 'blocked', reason: `依赖任务 ${depId} 已停用` };
      if (running.has(depId)) return { status: 'wait', reason: `依赖任务 ${depId} 正在运行` };
      const depState = store.getJobState(depId);
      if (manual) {
        if (depState.lastStatus !== 'ok') {
          const detail = depState.lastError ? `（${depState.lastError}）` : '';
          return { status: 'blocked', reason: `依赖任务 ${depId} 最近未成功${detail}` };
        }
        continue;
      }
      const rangeStart = Number.isFinite(prevDue)
        ? prevDue
        : scheduledAt - MAX_LOOKBACK_MS - 1;
      let depDue = null;
      try {
        depDue = latestDueAt(depJob.schedule, rangeStart, scheduledAt);
      } catch {
        depDue = null;
      }
      const matched =
        depState.lastStatus === 'ok' &&
        (depDue !== null
          ? Number(depState.lastScheduledAt) >= depDue
          : !Number.isFinite(prevDue) || Number(depState.lastFinishedAt) > prevDue);
      if (matched) continue;
      const depPending =
        depState.lastDueAt !== undefined &&
        depState.lastDueAt !== null &&
        latestDueAt(depJob.schedule, depState.lastDueAt, scheduledAt) !== null;
      if (depPending) return { status: 'wait', reason: `依赖任务 ${depId} 待执行` };
      const detail =
        depState.lastStatus === 'error' && depState.lastError
          ? `（${depState.lastError}）`
          : '';
      return { status: 'blocked', reason: `依赖任务 ${depId} 本轮尚未成功${detail}` };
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
      lastSkippedAt: at,
      lastSkippedDueAt: due,
    });
    appendHistory(job, {
      status: 'skipped',
      scheduledAt: due,
      startedAt: at,
      finishedAt: at,
      durationMs: 0,
      catchUp: true,
      manual: false,
      error: reason,
    });
    log.warn('定时任务错过触发，按策略跳过', { profile, job: job.id, name: job.name, reason });
  }

  async function handleBlocked(job, { due, at }, reason) {
    const finishedAt = now();
    store.patchJobState(job.id, {
      lastDueAt: due,
      lastScheduledAt: due,
      lastRunAt: at,
      lastFinishedAt: finishedAt,
      lastStatus: 'error',
      lastError: truncate(reason, 500),
    });
    appendHistory(job, {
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
    await notifyFailure(job, reason);
  }

  async function runJob(job, { scheduledAt, manual = false, catchUp = false } = {}) {
    const startedAt = now();
    store.patchJobState(job.id, {
      lastRunAt: startedAt,
      lastStatus: 'running',
      lastError: undefined,
      ...(manual ? {} : { lastScheduledAt: scheduledAt ?? startedAt }),
    });
    log.info('定时任务开始', {
      profile,
      job: job.id,
      name: job.name,
      action: job.action,
      manual,
      catchUp,
    });
    try {
      if (job.action === 'prompt') {
        if (typeof runPrompt !== 'function') throw new Error('未配置 prompt 执行器');
        const result = await runPrompt(job);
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
          if (typeof sendText !== 'function') throw new Error('未配置消息发送器');
          await sendText(job.chatId, truncate(result.stdout || '（无输出）'));
        }
      }
      const finishedAt = now();
      store.patchJobState(job.id, {
        lastStatus: 'ok',
        lastFinishedAt: finishedAt,
        lastError: undefined,
      });
      appendHistory(job, {
        status: 'ok',
        scheduledAt,
        startedAt,
        finishedAt,
        durationMs: Math.max(0, finishedAt - startedAt),
        manual,
        catchUp,
      });
      log.info('定时任务完成', {
        profile,
        job: job.id,
        name: job.name,
        durationMs: finishedAt - startedAt,
      });
    } catch (err) {
      const message = errorMessage(err);
      const finishedAt = now();
      store.patchJobState(job.id, {
        lastStatus: 'error',
        lastFinishedAt: finishedAt,
        lastError: message.slice(0, 500),
      });
      appendHistory(job, {
        status: 'error',
        scheduledAt,
        startedAt,
        finishedAt,
        durationMs: Math.max(0, finishedAt - startedAt),
        manual,
        catchUp,
        error: message.slice(0, 500),
      });
      log.error('定时任务失败', { profile, job: job.id, name: job.name, error: message });
      await notifyFailure(job, message);
    }
  }

  function trigger(job, meta = {}) {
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
    const { jobs } = store.readJobs(log);
    for (const job of jobs) {
      if (pending.has(job.id)) {
        if (!job.enabled) {
          pending.delete(job.id);
          continue;
        }
        if (running.has(job.id)) continue;
        const p = pending.get(job.id);
        const deps = checkDependencies(job, jobs, {
          scheduledAt: p.due,
          prevDue: p.prevDue,
          manual: false,
        });
        if (deps.status === 'wait') continue;
        pending.delete(job.id);
        if (deps.status === 'blocked') {
          trackBackground(handleBlocked(job, p, deps.reason));
          continue;
        }
        if (running.size >= maxConcurrent) {
          pending.set(job.id, p);
          log.warn('定时任务并发已满，依赖已就绪的任务等待下一轮', {
            profile,
            job: job.id,
            maxConcurrent,
          });
          continue;
        }
        const catchUp = at - p.due > MAX_CATCHUP_LAG_MS;
        triggerFromTick(job, { scheduledAt: p.due, catchUp });
        continue;
      }
      if (running.has(job.id)) continue;
      const st = store.getJobState(job.id);
      if (st.lastDueAt === undefined || st.lastDueAt === null) {
        store.patchJobState(job.id, { lastDueAt: at });
        continue;
      }
      const due = latestDueAt(job.schedule, st.lastDueAt, at);
      if (due === null) continue;
      if (!job.enabled) {
        store.patchJobState(job.id, { lastDueAt: due });
        continue;
      }
      const misfire = misfireDecision(job, due, at);
      if (misfire.skip) {
        handleSkipped(job, due, at, misfire.reason);
        continue;
      }
      if (running.size >= maxConcurrent) {
        log.warn('定时任务并发已满，本轮跳过', { profile, job: job.id, maxConcurrent });
        continue;
      }
      const deps = checkDependencies(job, jobs, {
        scheduledAt: due,
        prevDue: st.lastDueAt,
        manual: false,
      });
      if (deps.status === 'wait') {
        store.patchJobState(job.id, { lastDueAt: due });
        pending.set(job.id, { due, prevDue: st.lastDueAt, at });
        log.info('定时任务等待依赖', { profile, job: job.id, reason: deps.reason });
        continue;
      }
      store.patchJobState(job.id, { lastDueAt: due });
      if (deps.status === 'blocked') {
        trackBackground(handleBlocked(job, { due, at }, deps.reason));
        continue;
      }
      const catchUp = at - due > MAX_CATCHUP_LAG_MS;
      triggerFromTick(job, { scheduledAt: due, catchUp });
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
    if (job.enabled) store.patchJobState(id, { lastDueAt: now() });
    else pending.delete(id);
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
