import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * 群聊访客开关（默认全部关闭：群里只有本人可触发）。
 * 数据：{ version: 1, enabledGroups: { [chatId]: { enabled, enabledAt, enabledBy, disabledAt? } } }
 */
export class AccessStore {
  constructor(file, { defaultEnabled = false } = {}) {
    this.file = file;
    this.defaultEnabled = Boolean(defaultEnabled);
    this.data = { version: 1, enabledGroups: {} };
    try {
      if (existsSync(file)) {
        const parsed = JSON.parse(readFileSync(file, 'utf8'));
        if (parsed && typeof parsed === 'object' && parsed.enabledGroups && typeof parsed.enabledGroups === 'object') {
          this.data = parsed;
        }
      }
    } catch {
      this.data = { version: 1, enabledGroups: {} };
    }
  }

  isGroupEnabled(chatId) {
    const entry = this.data.enabledGroups[chatId];
    if (entry) return Boolean(entry.enabled);
    return this.defaultEnabled;
  }

  enableGroup(chatId, enabledBy) {
    this.data.enabledGroups[chatId] = {
      ...(this.data.enabledGroups[chatId] ?? {}),
      enabled: true,
      enabledAt: Date.now(),
      enabledBy,
    };
    delete this.data.enabledGroups[chatId].disabledAt;
    this.save();
  }

  disableGroup(chatId) {
    this.data.enabledGroups[chatId] = {
      ...(this.data.enabledGroups[chatId] ?? {}),
      enabled: false,
      disabledAt: Date.now(),
    };
    this.save();
  }

  save() {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(this.data, null, 2) + '\n', { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.file);
  }
}
