import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';

const SENSITIVE_SEGMENTS = new Set([
  '.git',
  '.ssh',
  '.gnupg',
  '.aws',
  '.kube',
  '.claude',
  '.cc-connect',
  '.dsh-plugins',
  '.lark-dsh-bridge',
  '.dsh',
  '.config',
  'secrets',
  'credentials',
]);

const SENSITIVE_NAME_RE =
  /(^\.env(\.|$)|^\.npmrc$|^\.netrc$|^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$|\.(pem|key|p12|pfx|keystore|jks|ppk)$|(^|[._-])(secret|secrets|token|tokens|credential|credentials|password|passwd|apikey|api_key|keychain)([._-]|$))/i;

export function isPathInside(parent, child) {
  const rel = relative(resolve(parent), resolve(child));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export function expandRiskPath(raw, base) {
  let p = String(raw ?? '').trim();
  if (!p) return null;
  if (p === '~') p = homedir();
  else if (p.startsWith('~/')) p = join(homedir(), p.slice(2));
  const resolved = isAbsolute(p) ? resolve(p) : resolve(base, p);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function isSensitivePath(path) {
  const parts = String(path ?? '')
    .split(/[\\/]+/)
    .filter(Boolean);
  if (parts.some((part) => SENSITIVE_SEGMENTS.has(part.toLowerCase()))) return true;
  const base = parts[parts.length - 1] || '';
  return SENSITIVE_NAME_RE.test(base);
}

/**
 * 访客本地文件请求的风险分流：
 * - 只读工具、路径落在本人 workspace 内且不命中敏感路径 → 低风险自动通过；
 * - 原生 glob/grep 无法在输出层过滤敏感文件，统一按高风险处理（走授权）；
 * - 其余一律高风险。
 */
export function evaluateGuestReadRisk({ tool, input, baseCwd, workspace, native = false }) {
  if (!['read', 'read_image', 'glob', 'grep'].includes(tool)) {
    return { low: false, reason: '非只读文件工具' };
  }
  if (!workspace) return { low: false, reason: '未配置工作区' };
  const base = baseCwd || workspace;
  const ws = expandRiskPath(workspace, base) || resolve(workspace);
  if (tool === 'read' || tool === 'read_image') {
    const raw =
      typeof input === 'string'
        ? input
        : input && typeof input === 'object'
          ? (input.path ?? input.file_path ?? input.filePath)
          : undefined;
    if (typeof raw !== 'string' || !raw.trim()) {
      return { low: false, reason: '缺少文件路径' };
    }
    const target = expandRiskPath(raw, base);
    if (!target || !isPathInside(ws, target)) return { low: false, reason: '路径不在工作区内' };
    if (isSensitivePath(target)) return { low: false, reason: '命中敏感路径' };
    return { low: true };
  }
  if (native) return { low: false, reason: '原生搜索无法过滤敏感文件' };
  const rawRoot =
    input && typeof input === 'object'
      ? (input.path ?? input.dir ?? input.directory ?? '.')
      : '.';
  if (typeof rawRoot !== 'string' || !rawRoot.trim()) {
    return { low: false, reason: '缺少搜索目录' };
  }
  const root = expandRiskPath(rawRoot, base);
  if (!root || !isPathInside(ws, root)) return { low: false, reason: '路径不在工作区内' };
  if (isSensitivePath(root)) return { low: false, reason: '命中敏感路径' };
  return { low: true };
}
