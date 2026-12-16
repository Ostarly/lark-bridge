import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

let logFile = null;

export function initLog(dir) {
  mkdirSync(dir, { recursive: true });
  const d = new Date();
  const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  logFile = join(dir, `bridge-${day}.log`);
}

export function errorMessage(err) {
  return err instanceof Error ? err.message : String(err);
}

function write(level, msg, fields) {
  const time = new Date().toISOString();
  let suffix = '';
  if (fields !== undefined) {
    try {
      suffix = ' ' + JSON.stringify(fields, (key, value) => (key === 'appSecret' ? '<redacted>' : value));
    } catch {
      suffix = ' [unserializable fields]';
    }
  }
  const line = `${time} ${level.toUpperCase()} ${msg}${suffix}`;
  if (level === 'error') console.error(line);
  else if (level === 'warn') console.warn(line);
  else console.log(line);
  if (logFile) {
    try {
      appendFileSync(logFile, line + '\n');
    } catch {
      // 日志写失败不能拖垮桥。
    }
  }
}

export const log = {
  info: (msg, fields) => write('info', msg, fields),
  warn: (msg, fields) => write('warn', msg, fields),
  error: (msg, fields) => write('error', msg, fields),
  debug: (msg, fields) => write('debug', msg, fields),
};
