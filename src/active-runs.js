import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * 正在执行的 run 记录：进程崩溃/重启后用于清理孤儿进程、把旧卡片标为已中止。
 * 只存运行元数据，不存消息内容/密钥。
 */
export class ActiveRunStore {
  constructor(file) {
    this.file = file;
    this.data = { version: 1, runs: {} };
    try {
      if (existsSync(file)) {
        const parsed = JSON.parse(readFileSync(file, 'utf8'));
        if (parsed && typeof parsed === 'object' && parsed.runs && typeof parsed.runs === 'object') {
          this.data = parsed;
        }
      }
    } catch {
      this.data = { version: 1, runs: {} };
    }
  }

  list() {
    return Object.values(this.data.runs);
  }

  add(run) {
    if (!run?.runId) return;
    this.data.runs[run.runId] = { ...run };
    this.save();
  }

  update(runId, patch) {
    const cur = this.data.runs[runId];
    if (!cur) return;
    this.data.runs[runId] = { ...cur, ...patch };
    this.save();
  }

  remove(runId) {
    if (!(runId in this.data.runs)) return;
    delete this.data.runs[runId];
    this.save();
  }

  save() {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp-${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify(this.data, null, 2)}\n`, { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.file);
  }
}
