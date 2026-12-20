import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expandHome } from './config.js';
import { errorMessage, log as defaultLog } from './log.js';

const FIELD_DEFS = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'dayOfMonth', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12 },
  { name: 'dayOfWeek', min: 0, max: 7 },
];

const MAX_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_CATCHUP_LAG_MS = 90_000;
const EXEC_OUTPUT_LIMIT = 64 * 1024;
const MESSAGE_LIMIT = 12_000;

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

function positiveNumber(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function buildEnv(rawEnv) {
  if (!rawEnv || typeof rawEnv !== 'object' || Array.isArray(rawEnv)) return undefined;
  const out = {};
  for (const [key, value] of Object.entries(rawEnv)) {
    if (typeof key === 'string' && typeof value === 'string') out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export function normalizeCronJob(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('任务配置必须是对象');
  }
  const id = String(raw.id ?? '').trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id)) {
    throw new Error(`id 非法（字母/数字/-/_，最长 64）：${id || '(空)'}`);
  }
  const schedule = String(raw.schedule ?? '').trim();
  parseCronExpr(schedule);
  const action = raw.action;
  if (action !== 'prompt' && action !== 'exec') {
    throw new Error(`action 必须是 prompt 或 exec`);
  }
  const chatId = String(raw.chatId ?? '').trim();
  if (!/^(oc|ou)_[A-Za-z0-9_-]+$/.test(chatId)) {
    throw new Error(`chatId 非法（需要飞书会话 ID，如 oc_xxx）：${chatId || '(空)'}`);
  }
  const prompt = typeof raw.prompt === 'string' ? raw.prompt.trim() : '';
  const command = typeof raw.command === 'string' ? raw.command.trim() : '';
  if (action === 'prompt' && !prompt) throw new Error('prompt 任务缺少 prompt');
  if (action === 'exec' && !command) throw new Error('exec 任务缺少 command');
  const notify = ['output', 'always', 'error'].includes(raw.notify) ? raw.notify : 'output';
  const cwd =
    typeof raw.cwd === 'string' && raw.cwd.trim() ? expandHome(raw.cwd.trim()) : undefined;
  return {
    id,
    name:
      typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : id,
    enabled: raw.enabled !== false,
    schedule,
    action,
    chatId,
    chatType: raw.chatType === 'group' ? 'group' : 'p2p',
    prompt: action === 'prompt' ? prompt : undefined,
    command: action === 'exec' ? command : undefined,
    cwd,
    env: buildEnv(raw.env),
    timeoutMinutes: positiveNumber(raw.timeoutMinutes, 30),
    notify,
  };
}

function atomicWriteJson(file, data) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

export class CronStore {
  constructor(stateDir) {
    this.jobsFile = join(stateDir, 'cron-jobs.json');
    this.stateFile = join(stateDir, 'cron-state.json');
    this.state = { version: 1, jobs: {} };
    try {
      if (existsSync(this.stateFile)) {
        const parsed = JSON.parse(readFileSync(this.stateFile, 'utf8'));
        if (parsed && typeof parsed === 'object' && parsed.jobs && typeof parsed.jobs === 'object') {
          this.state = { version: 1, jobs: parsed.jobs };
        }
      }
    } catch {
      // 损坏的状态文件按空状态处理，避免起不来。
    }
    this.cache = null;
  }

  saveState() {
    atomicWriteJson(this.stateFile, this.state);
  }

  getJobState(id) {
    return { ...(this.state.jobs[id] ?? {}) };
  }

  patchJobState(id, patch) {
    const next = { ...(this.state.jobs[id] ?? {}) };
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) delete next[key];
      else next[key] = value;
    }
    this.state.jobs[id] = next;
    this.saveState();
    return next;
  }

  readJobs(log) {
    let stat;
    try {
      stat = statSync(this.jobsFile);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        this.cache = { key: 'missing', jobs: [], error: null };
        return this.cache;
      }
      return { jobs: this.cache?.jobs ?? [], error: errorMessage(err) };
    }
    const key = `${stat.mtimeMs}:${stat.size}`;
    if (this.cache && this.cache.key === key) return this.cache;
    let jobs = [];
    let error = null;
    try {
      const parsed = JSON.parse(readFileSync(this.jobsFile, 'utf8'));
      const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.jobs) ? parsed.jobs : null;
      if (!list) throw new Error('cron-jobs.json 需要是数组或 { "jobs": [...] }');
      const seen = new Set();
      for (const raw of list) {
        try {
          const job = normalizeCronJob(raw);
          if (seen.has(job.id)) throw new Error(`重复 id：${job.id}`);
          seen.add(job.id);
          jobs.push(job);
        } catch (err) {
          log?.warn('忽略非法定时任务配置', { id: raw?.id, error: errorMessage(err) });
        }
      }
    } catch (err) {
      error = errorMessage(err);
      log?.warn('读取 cron-jobs.json 失败', { error });
      jobs = this.cache?.jobs ?? [];
    }
    this.cache = { key, jobs, error };
    return this.cache;
  }

  setJobEnabled(id, enabled) {
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(this.jobsFile, 'utf8'));
    } catch (err) {
      throw new Error(`读取 cron-jobs.json 失败：${errorMessage(err)}`);
    }
    const list = Array.isArray(parsed) ? parsed : parsed?.jobs;
    if (!Array.isArray(list)) throw new Error('cron-jobs.json 格式不对');
    const target = list.find((raw) => raw && raw.id === id);
    if (!target) return null;
    target.enabled = Boolean(enabled);
    atomicWriteJson(this.jobsFile, parsed);
    this.cache = null;
    return normalizeCronJob(target);
  }
}

function truncate(text, limit = MESSAGE_LIMIT) {
  const source = String(text ?? '');
  if (source.length <= limit) return source;
  return `${source.slice(0, limit)}\n…（已截断，共 ${source.length} 字）`;
}

function runExecJob(job, { workspace, profile }) {
  return new Promise((resolve, reject) => {
    const timeoutMs = job.timeoutMinutes * 60 * 1000;
    const cwd = job.cwd || workspace;
    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutLen = 0;
    let stderrLen = 0;
    let timedOut = false;
    let child;
    try {
      child = spawn('/bin/zsh', ['-lc', job.command], {
        cwd,
        env: {
          ...process.env,
          ...(job.env ?? {}),
          LARK_BRIDGE_CRON_JOB: job.id,
          LARK_BRIDGE_PROFILE: profile,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      reject(new Error(`启动命令失败：${errorMessage(err)}`));
      return;
    }
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGTERM');
      } catch {
        // 已退出。
      }
      const killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // 已退出。
        }
      }, 2000);
      killTimer.unref?.();
    }, timeoutMs);
    timer.unref?.();
    child.stdout.on('data', (chunk) => {
      if (stdoutLen >= EXEC_OUTPUT_LIMIT) return;
      const text = chunk.toString();
      stdoutChunks.push(text);
      stdoutLen += text.length;
    });
    child.stderr.on('data', (chunk) => {
      if (stderrLen >= EXEC_OUTPUT_LIMIT) return;
      const text = chunk.toString();
      stderrChunks.push(text);
      stderrLen += text.length;
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(new Error(`启动命令失败：${errorMessage(err)}`));
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const stdout = stdoutChunks.join('').trim();
      const stderr = stderrChunks.join('').trim();
      if (timedOut) {
        reject(new Error(`执行超时（${job.timeoutMinutes} 分钟）`));
        return;
      }
      if (code !== 0) {
        const detail = stderr ? `：${stderr.slice(-1000)}` : '';
        reject(new Error(`退出码 ${code ?? signal ?? '未知'}${detail}`));
        return;
      }
      resolve({ stdout, stderr });
    });
  });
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
      } else {
        const result = await runExecJob(job, { workspace, profile });
        if (job.notify === 'always' || (job.notify === 'output' && result.stdout)) {
          if (typeof sendText !== 'function') throw new Error('未配置消息发送器');
          await sendText(job.chatId, truncate(result.stdout || '（无输出）'));
        }
      }
      store.patchJobState(job.id, {
        lastStatus: 'ok',
        lastFinishedAt: now(),
        lastError: undefined,
      });
      log.info('定时任务完成', {
        profile,
        job: job.id,
        name: job.name,
        durationMs: now() - startedAt,
      });
    } catch (err) {
      const message = errorMessage(err);
      store.patchJobState(job.id, {
        lastStatus: 'error',
        lastFinishedAt: now(),
        lastError: message.slice(0, 500),
      });
      log.error('定时任务失败', { profile, job: job.id, name: job.name, error: message });
      if (typeof sendText === 'function') {
        try {
          await sendText(
            job.chatId,
            `❌ 定时任务「${job.name}」执行失败：${truncate(message, 2000)}`,
          );
        } catch (sendErr) {
          log.warn('发送定时任务失败通知失败', {
            profile,
            job: job.id,
            error: errorMessage(sendErr),
          });
        }
      }
    }
  }

  function trigger(job, meta = {}) {
    if (running.has(job.id)) {
      return Promise.reject(new Error(`定时任务 ${job.id} 正在运行`));
    }
    const promise = runJob(job, meta).finally(() => {
      running.delete(job.id);
    });
    running.set(job.id, promise);
    return promise;
  }

  function tick(at = now()) {
    const { jobs } = store.readJobs(log);
    for (const job of jobs) {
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
      if (running.size >= maxConcurrent) {
        log.warn('定时任务并发已满，本轮跳过', { profile, job: job.id, maxConcurrent });
        continue;
      }
      store.patchJobState(job.id, { lastDueAt: due });
      const catchUp = at - due > MAX_CATCHUP_LAG_MS;
      void trigger(job, { scheduledAt: due, catchUp }).catch((err) => {
        log.warn('触发定时任务失败', { profile, job: job.id, error: errorMessage(err) });
      });
    }
  }

  async function runNow(id) {
    const job = getJob(id);
    if (!job) throw new Error(`找不到定时任务 ${id}`);
    await trigger(job, { manual: true });
  }

  function setEnabled(id, enabled) {
    const job = store.setJobEnabled(id, enabled);
    if (!job) return null;
    if (job.enabled) store.patchJobState(id, { lastDueAt: now() });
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
    await Promise.allSettled([...running.values()]);
  }

  return {
    start,
    stop,
    tick,
    idle,
    listJobs,
    getJob,
    getJobState,
    isRunning,
    runNow,
    setEnabled,
    store,
  };
}
