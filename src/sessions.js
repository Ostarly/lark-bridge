import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/** sessions.json 里保存全局默认模型的保留键（不是真实会话 scope）。 */
export const GLOBAL_MODEL_SCOPE = '__global__';

export function getGlobalModel(store) {
  const model = store?.get?.(GLOBAL_MODEL_SCOPE)?.model;
  return typeof model === 'string' && model ? model : undefined;
}

/**
 * 每个飞书 scope（私聊/群，群话题再按 threadId 隔离）一条记录：
 * { sessionId?, cwd?, updatedAt }
 */
export class SessionStore {
  constructor(file) {
    this.file = file;
    this.data = { version: 1, scopes: {} };
    try {
      if (existsSync(file)) {
        const parsed = JSON.parse(readFileSync(file, 'utf8'));
        if (parsed && typeof parsed === 'object' && parsed.scopes && typeof parsed.scopes === 'object') {
          this.data = parsed;
        }
      }
    } catch {
      // 损坏的状态文件按空状态处理，避免起不来。
      this.data = { version: 1, scopes: {} };
    }
  }

  get(scope) {
    return this.data.scopes[scope];
  }

  patch(scope, patch) {
    const next = { ...(this.data.scopes[scope] ?? {}), ...patch, updatedAt: Date.now() };
    this.data.scopes[scope] = next;
    this.save();
    return next;
  }

  clearSession(scope) {
    const cur = this.data.scopes[scope];
    if (!cur) return;
    delete cur.sessionId;
    cur.updatedAt = Date.now();
    this.save();
  }

  remove(scope) {
    if (scope in this.data.scopes) {
      delete this.data.scopes[scope];
      this.save();
    }
  }

  save() {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 2) + '\n', { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.file);
  }
}
