import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expandHome } from '../config.js';
import { errorMessage } from '../log.js';
import { parseCronExpr } from './expression.js';

const HISTORY_LIMIT = 200;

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

function normalizeDependsOn(raw, selfId) {
  if (raw === undefined || raw === null) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  const out = [];
  for (const item of list) {
    const id = String(item ?? '').trim();
    if (!id) continue;
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(id)) {
      throw new Error(`dependsOn 任务 id 非法：${id}`);
    }
    if (id === selfId) throw new Error('dependsOn 不能依赖自身');
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

function normalizeExpectPattern(raw) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string') throw new Error('expectPattern 必须是字符串');
  try {
    new RegExp(raw);
  } catch (err) {
    throw new Error(`expectPattern 正则非法：${errorMessage(err)}`);
  }
  return raw;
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
    dependsOn: normalizeDependsOn(raw.dependsOn, id),
    misfirePolicy: ['latest', 'skip', 'withinWindow'].includes(raw.misfirePolicy)
      ? raw.misfirePolicy
      : 'latest',
    maxDelayMinutes: positiveNumber(raw.maxDelayMinutes, 30),
    expectPattern: action === 'prompt' ? normalizeExpectPattern(raw.expectPattern) : undefined,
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
    this.historyFile = join(stateDir, 'cron-history.json');
    this.state = { version: 1, jobs: {} };
    this.history = [];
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
    try {
      if (existsSync(this.historyFile)) {
        const parsed = JSON.parse(readFileSync(this.historyFile, 'utf8'));
        const entries = Array.isArray(parsed) ? parsed : parsed?.entries;
        if (Array.isArray(entries)) this.history = entries.slice(-HISTORY_LIMIT);
      }
    } catch {
      // 损坏的历史文件按空历史处理。
    }
    this.cache = null;
  }

  saveState() {
    atomicWriteJson(this.stateFile, this.state);
  }

  saveHistory() {
    atomicWriteJson(this.historyFile, { version: 1, entries: this.history });
  }

  appendHistory(entry, limit = HISTORY_LIMIT) {
    this.history.push({ ...entry, recordedAt: entry.finishedAt ?? Date.now() });
    if (this.history.length > limit) this.history = this.history.slice(-limit);
    this.saveHistory();
    return entry;
  }

  readHistory({ jobId, limit = 20 } = {}) {
    let list = jobId ? this.history.filter((entry) => entry.jobId === jobId) : this.history;
    const n = Number(limit);
    if (Number.isFinite(n) && n > 0) list = list.slice(-n);
    return list.map((entry) => ({ ...entry }));
  }

  /** 启动恢复：上次进程退出时还在 running 的任务标记为中断，不自动重跑。 */
  recoverInterrupted(now = Date.now()) {
    const recovered = [];
    for (const [id, raw] of Object.entries(this.state.jobs)) {
      if (raw?.lastStatus !== 'running') continue;
      const startedAt = raw.lastRunAt ?? now;
      this.patchJobState(id, {
        lastStatus: 'error',
        ...(raw.lastAutoStatus === 'running' ? { lastAutoStatus: 'interrupted' } : {}),
        lastFinishedAt: now,
        lastError: '进程重启，任务中断',
      });
      this.appendHistory({
        jobId: id,
        status: 'interrupted',
        startedAt,
        finishedAt: now,
        durationMs: Math.max(0, now - startedAt),
        error: '进程重启，任务中断',
      });
      recovered.push(id);
    }
    return recovered;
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
