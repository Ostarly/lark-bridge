// 兼容旧模块名：GitHub/GitLab 共用逻辑已移到 git-auth.js。
export * from './git-auth.js';
import { findBinary, normalizeRulePattern, parseRepoRef, resolveToken } from './git-auth.js';

/** 旧接口：owner/repo、owner/*（默认 github.com）→ 新规则格式。 */
export function normalizePattern(pattern) {
  return normalizeRulePattern(pattern).replace(/^github\.com\//, '');
}

/** 旧接口：只接受 GitHub 仓库引用，返回 owner/repo。 */
export function normalizeRepo(input) {
  const ref = parseRepoRef(input);
  if (ref.host !== 'github.com') throw new Error(`不是 GitHub 仓库：${input}`);
  if (ref.path.split('/').length !== 2) throw new Error(`无法识别 GitHub 仓库名：${input}`);
  return ref.path;
}

/** 旧接口：兼容 { patterns } 配置，返回原样 pattern。 */
export function resolveGithubToken(config, repo) {
  if (!repo) return null;
  const rules = { ...(config?.rules ?? {}) };
  for (const [pattern, token] of Object.entries(config?.patterns ?? {})) {
    rules[normalizeRulePattern(pattern)] = token;
  }
  const match = resolveToken({ rules }, parseRepoRef(repo, { defaultHost: 'github.com' }));
  if (!match) return null;
  return {
    pattern: match.pattern.replace(/^github\.com\//, ''),
    token: match.token,
  };
}

export function findGhBinary(options) {
  return findBinary('gh', options);
}
