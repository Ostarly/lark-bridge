import { execFileSync } from 'node:child_process';
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const GITHUB_TOKEN_FILE = 'github-tokens.json';
const NAME_PART = /^[A-Za-z0-9_.-]+$/;

export function defaultStateDir(env = process.env, homeDir = homedir()) {
  return env.LARK_DSH_BRIDGE_HOME || join(homeDir, '.lark-dsh-bridge');
}

export function tokenConfigPath(stateDir = defaultStateDir()) {
  return join(stateDir, GITHUB_TOKEN_FILE);
}

/** 规则格式：owner/repo、owner/* 或 *；比较时不区分大小写。 */
export function normalizePattern(pattern) {
  const raw = String(pattern ?? '').trim();
  if (raw === '*') return '*';
  const parts = raw.split('/');
  if (
    parts.length !== 2 ||
    !NAME_PART.test(parts[0]) ||
    !(parts[1] === '*' || NAME_PART.test(parts[1]))
  ) {
    throw new Error('仓库规则需为 <owner>/<repo>、<owner>/* 或 *');
  }
  return `${parts[0]}/${parts[1]}`.toLowerCase();
}

export function normalizeRepo(input) {
  let value = String(input ?? '').trim();
  if (!value) throw new Error('缺少仓库名（owner/repo）');
  value = value
    .replace(/^git@github\.com:/i, '')
    .replace(/^ssh:\/\/git@github\.com\//i, '')
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '');
  const [owner, repo] = value.split('/');
  if (!NAME_PART.test(owner ?? '') || !NAME_PART.test(repo ?? '')) {
    throw new Error(`无法识别 GitHub 仓库名：${input}`);
  }
  return `${owner}/${repo}`;
}

export function normalizeToken(token) {
  const value = String(token ?? '').trim();
  if (!value) throw new Error('token 不能为空');
  if (/[\r\n\s]/.test(value)) throw new Error('token 不能包含空白或换行');
  if (value.length < 20) throw new Error('token 长度异常');
  return value;
}

export function loadTokenConfig(stateDir = defaultStateDir()) {
  const file = tokenConfigPath(stateDir);
  if (!existsSync(file)) return { version: 1, patterns: {} };
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`读取 GitHub 凭据配置失败：${err?.message || String(err)}`);
  }
  const raw = parsed?.patterns;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`GitHub 凭据配置格式不正确：${file}`);
  }
  const patterns = {};
  for (const [pattern, token] of Object.entries(raw)) {
    if (typeof token !== 'string' || !token.trim()) {
      throw new Error(`GitHub 凭据规则 ${pattern} 的 token 为空`);
    }
    patterns[normalizePattern(pattern)] = token.trim();
  }
  return { version: 1, patterns };
}

export function saveTokenConfig(stateDir, config) {
  const file = tokenConfigPath(stateDir);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(
    tmp,
    `${JSON.stringify({ version: 1, patterns: config?.patterns ?? {} }, null, 2)}\n`,
    { mode: 0o600 },
  );
  renameSync(tmp, file);
  try {
    chmodSync(file, 0o600);
  } catch {
    // 权限收紧失败不阻塞写入。
  }
  return file;
}

/** 优先级：精确 owner/repo > owner/* > *。 */
export function resolveGithubToken(config, repo) {
  if (!repo) return null;
  const normalized = normalizeRepo(repo).toLowerCase();
  const owner = normalized.split('/')[0];
  const patterns = config?.patterns ?? {};
  for (const candidate of [normalized, `${owner}/*`, '*']) {
    const entry = Object.entries(patterns).find(
      ([pattern]) => pattern.toLowerCase() === candidate,
    );
    if (entry) return { pattern: entry[0], token: entry[1] };
  }
  return null;
}

export function gitOriginRepo(cwd = process.cwd(), exec = execFileSync) {
  const url = String(
    exec('git', ['remote', 'get-url', 'origin'], { cwd, encoding: 'utf8' }),
  ).trim();
  return normalizeRepo(url);
}

export function findGhBinary({
  stateDir = defaultStateDir(),
  env = process.env,
  homeDir = homedir(),
} = {}) {
  const candidates = [];
  if (env.LARK_BRIDGE_GH) candidates.push(env.LARK_BRIDGE_GH);
  candidates.push(
    join(stateDir, 'bin', 'gh'),
    join(homeDir, '.local', 'bin', 'gh'),
    '/opt/homebrew/bin/gh',
    '/usr/local/bin/gh',
  );
  for (const dir of String(env.PATH || '').split(':')) {
    if (dir) candidates.push(join(dir, 'gh'));
  }
  for (const file of candidates) {
    try {
      accessSync(file, constants.X_OK);
      return file;
    } catch {
      // 试下一个候选。
    }
  }
  return null;
}
