import { accessSync, constants, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

function expandHome(p) {
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return join(homedir(), p.slice(2));
  return p;
}

function isExecutable(file) {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** 找到 agent CLI 可执行文件：显式配置 > 环境变量 > PATH > 常见安装位置。 */
export function findExecutable({ configured, name, envNames = [], candidates = [] } = {}) {
  if (configured) {
    const file = expandHome(configured);
    if (!isExecutable(file)) throw new Error(`${name} 可执行文件不可用：${file}`);
    return file;
  }
  for (const envName of envNames) {
    const value = process.env[envName];
    if (value && isExecutable(expandHome(value))) return expandHome(value);
  }
  const pathDirs = String(process.env.PATH || '').split(':').filter(Boolean);
  for (const dir of pathDirs) {
    const file = join(dir, name);
    if (isExecutable(file)) return file;
  }
  for (const candidate of candidates) {
    const file = expandHome(candidate);
    if (existsSync(file) && isExecutable(file)) return file;
  }
  throw new Error(`找不到 ${name} CLI；请在 config.json 配置路径`);
}

export function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}
