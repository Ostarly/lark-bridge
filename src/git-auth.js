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

export const GIT_TOKEN_FILE = 'git-tokens.json';
const LEGACY_GITHUB_TOKEN_FILE = 'github-tokens.json';
const NAME_PART = /^[A-Za-z0-9_.-]+$/;
const HOST_PART = /^[A-Za-z0-9.-]+$/;

export function defaultStateDir(env = process.env, homeDir = homedir()) {
  return env.LARK_DSH_BRIDGE_HOME || join(homeDir, '.lark-dsh-bridge');
}

export function tokenConfigPath(stateDir = defaultStateDir()) {
  return join(stateDir, GIT_TOKEN_FILE);
}

/** 规则：host/path（精确）、host/* 或 host/group/*（前缀），也可用 * 兜底。 */
export function normalizeRulePattern(pattern) {
  const raw = String(pattern ?? '').trim();
  if (raw === '*') return '*';
  if (/^(?:https?:\/\/|ssh:\/\/|git@)/i.test(raw)) {
    const ref = parseRepoRef(raw);
    return `${ref.host}/${ref.path}`.toLowerCase();
  }
  const parts = raw.replace(/\.git$/i, '').replace(/\/+$/, '').split('/').filter(Boolean);
  if (parts.length < 2) throw new Error('规则需包含主机和仓库路径，例如 github.com/owner/repo');
  if (!parts[0].includes('.')) {
    // 兼容旧写法 owner/repo：默认 github.com。
    if (parts.length !== 2 || !parts.every((part) => part === '*' || NAME_PART.test(part))) {
      throw new Error('规则需包含主机和仓库路径，例如 github.com/owner/repo');
    }
    return `github.com/${parts.join('/')}`.toLowerCase();
  }
  const host = parts[0].toLowerCase();
  if (!HOST_PART.test(host)) throw new Error(`主机名不合法：${parts[0]}`);
  const rest = parts.slice(1);
  if (rest.length === 1 && rest[0] === '*') {
    return `${host}/*`;
  }
  if (rest[rest.length - 1] === '*') {
    const prefix = rest.slice(0, -1);
    if (prefix.length < 1 || !prefix.every((part) => NAME_PART.test(part))) {
      throw new Error('通配规则需为 host/* 或 host/group/*');
    }
    return `${host}/${prefix.join('/')}/*`.toLowerCase();
  }
  if (!rest.every((part) => NAME_PART.test(part))) {
    throw new Error(`仓库路径不合法：${raw}`);
  }
  return `${host}/${rest.join('/')}`.toLowerCase();
}

/**
 * 解析仓库引用：支持 https/ssh 地址、host/group/project，或省略 host 的 owner/repo（默认 github.com）。
 */
export function parseRepoRef(input, { defaultHost = 'github.com' } = {}) {
  let value = String(input ?? '').trim();
  if (!value) throw new Error('缺少仓库（owner/repo 或 host/owner/repo）');
  let host;
  let path;
  if (/^git@/i.test(value)) {
    const match = value.match(/^git@([^:]+):(.+)$/i);
    if (!match) throw new Error(`无法识别仓库地址：${input}`);
    host = match[1];
    path = match[2];
  } else if (/^(?:https?|ssh):\/\//i.test(value)) {
    let url;
    try {
      url = new URL(value);
    } catch {
      throw new Error(`无法识别仓库地址：${input}`);
    }
    host = url.host;
    path = url.pathname.replace(/^\/+/, '');
  } else {
    const parts = value.split('/').filter(Boolean);
    if (parts.length < 2) throw new Error(`无法识别仓库引用：${input}`);
    if (parts[0].includes('.')) {
      host = parts[0];
      path = parts.slice(1).join('/');
    } else {
      if (parts.length !== 2) throw new Error(`无法识别仓库引用：${input}`);
      host = defaultHost;
      path = parts.join('/');
    }
  }
  path = String(path).replace(/\.git$/i, '').replace(/\/+$/, '');
  const segments = path.split('/').filter(Boolean);
  if (segments.length < 2 || !segments.every((part) => NAME_PART.test(part))) {
    throw new Error(`无法识别仓库路径：${input}`);
  }
  const cleanHost = host.toLowerCase();
  if (!HOST_PART.test(cleanHost)) throw new Error(`主机名不合法：${host}`);
  return { host: cleanHost, path: segments.join('/') };
}

export function repoKey(ref) {
  return `${ref.host}/${ref.path}`.toLowerCase();
}

export function providerForHost(host) {
  const value = String(host ?? '').toLowerCase();
  if (value.includes('github')) return 'github';
  if (value.includes('gitlab')) return 'gitlab';
  return 'git';
}

export function normalizeToken(token) {
  const value = String(token ?? '').trim();
  if (!value) throw new Error('token 不能为空');
  if (/[\r\n\s]/.test(value)) throw new Error('token 不能包含空白或换行');
  if (value.length < 20) throw new Error('token 长度异常');
  return value;
}

function readRulesFromFile(file, { legacy = false } = {}) {
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`读取 Git 凭据配置失败（${file}）：${err?.message || String(err)}`);
  }
  const raw = parsed?.rules ?? (legacy ? parsed?.patterns : undefined);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Git 凭据配置格式不正确：${file}`);
  }
  const rules = {};
  for (const [pattern, token] of Object.entries(raw)) {
    if (typeof token !== 'string' || !token.trim()) {
      throw new Error(`Git 凭据规则 ${pattern} 的 token 为空`);
    }
    const key = legacy ? normalizeRulePattern(pattern.replace(/^\*$/, '*')) : normalizeRulePattern(pattern);
    rules[key] = token.trim();
  }
  return rules;
}

export function loadTokenConfig(stateDir = defaultStateDir()) {
  const rules = {};
  const legacyFile = join(stateDir, LEGACY_GITHUB_TOKEN_FILE);
  if (existsSync(legacyFile)) {
    Object.assign(rules, readRulesFromFile(legacyFile, { legacy: true }));
  }
  const file = tokenConfigPath(stateDir);
  if (existsSync(file)) {
    Object.assign(rules, readRulesFromFile(file));
  }
  return { version: 1, rules };
}

export function saveTokenConfig(stateDir, config) {
  const file = tokenConfigPath(stateDir);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(
    tmp,
    `${JSON.stringify({ version: 1, rules: config?.rules ?? {} }, null, 2)}\n`,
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

/** 精确规则优先；其次最长的前缀通配（host/group/* > host/*）；最后 *。 */
export function resolveToken(config, repoInput) {
  const ref = typeof repoInput === 'string' ? parseRepoRef(repoInput) : repoInput;
  const key = repoKey(ref);
  const rules = config?.rules ?? {};
  const exact = Object.keys(rules).find((pattern) => pattern.toLowerCase() === key);
  if (exact) {
    return {
      pattern: exact,
      token: rules[exact],
      provider: providerForHost(ref.host),
      ref,
    };
  }
  const wildcard = Object.entries(rules)
    .filter(([pattern]) => pattern.endsWith('/*'))
    .map(([pattern, token]) => ({ prefix: pattern.slice(0, -1), pattern, token }))
    .filter(({ prefix }) => key.startsWith(prefix))
    .sort((a, b) => b.prefix.length - a.prefix.length)[0];
  if (wildcard) {
    return {
      pattern: wildcard.pattern,
      token: wildcard.token,
      provider: providerForHost(ref.host),
      ref,
    };
  }
  if (typeof rules['*'] === 'string') {
    return {
      pattern: '*',
      token: rules['*'],
      provider: providerForHost(ref.host),
      ref,
    };
  }
  return null;
}

export function gitOriginRef(cwd = process.cwd(), exec = execFileSync) {
  const url = String(
    exec('git', ['remote', 'get-url', 'origin'], { cwd, encoding: 'utf8' }),
  ).trim();
  return parseRepoRef(url);
}

export function findBinary(
  name,
  { stateDir = defaultStateDir(), env = process.env, homeDir = homedir() } = {},
) {
  const envName = name === 'gh'
    ? 'LARK_BRIDGE_GH'
    : name === 'glab'
      ? 'LARK_BRIDGE_GLAB'
      : `LARK_BRIDGE_${String(name).toUpperCase()}`;
  const candidates = [];
  if (env[envName]) candidates.push(env[envName]);
  candidates.push(
    join(stateDir, 'bin', name),
    join(homeDir, '.local', 'bin', name),
    `/opt/homebrew/bin/${name}`,
    `/usr/local/bin/${name}`,
  );
  for (const dir of String(env.PATH || '').split(':')) {
    if (dir) candidates.push(join(dir, name));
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

export function apiBase(host, provider) {
  return provider === 'github' ? 'https://api.github.com' : `https://${host}/api/v4`;
}

export function apiHeaders(provider, token) {
  if (provider === 'github') {
    return {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
      'user-agent': 'lark-bridge-git',
    };
  }
  return {
    'PRIVATE-TOKEN': token,
    accept: 'application/json',
    'user-agent': 'lark-bridge-git',
  };
}
