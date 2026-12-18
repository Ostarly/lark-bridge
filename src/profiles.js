import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export const DEFAULT_PROFILE = 'default';
const PROFILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** 状态根目录：~/.lark-dsh-bridge，可用 LARK_DSH_BRIDGE_HOME 覆盖。 */
export function resolveRootDir(env = process.env) {
  return env.LARK_DSH_BRIDGE_HOME
    ? resolve(env.LARK_DSH_BRIDGE_HOME)
    : join(homedir(), '.lark-dsh-bridge');
}

export function resolveProfileName(explicit, env = process.env) {
  const raw = explicit ?? env.LARK_BRIDGE_PROFILE ?? DEFAULT_PROFILE;
  const name = String(raw).trim();
  if (name === DEFAULT_PROFILE) return name;
  if (!PROFILE_RE.test(name)) {
    throw new Error(`无效的 profile 名称：${raw}（只允许字母、数字、. _ -，最长 64 字符）`);
  }
  return name;
}

/**
 * profile 解析：
 * - default 沿用现有根目录状态（向后兼容，不迁移）
 * - 其它 profile 使用 <root>/profiles/<name>/
 */
export function resolveProfile(nameOrOptions = {}, env = process.env) {
  const options =
    typeof nameOrOptions === 'string' ? { name: nameOrOptions } : (nameOrOptions ?? {});
  const name = resolveProfileName(options.name, env);
  const rootDir = options.rootDir ? resolve(options.rootDir) : resolveRootDir(env);
  const stateDir = name === DEFAULT_PROFILE ? rootDir : join(rootDir, 'profiles', name);
  return { name, rootDir, stateDir, isDefault: name === DEFAULT_PROFILE };
}
