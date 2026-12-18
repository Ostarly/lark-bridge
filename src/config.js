import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { normalizeTimeouts } from './timeouts.js';

export const PERMISSION_MODES = ['read-only', 'workspace-write', 'danger-full-access'];

export function resolveStateDir() {
  return process.env.LARK_DSH_BRIDGE_HOME
    ? resolve(process.env.LARK_DSH_BRIDGE_HOME)
    : join(homedir(), '.lark-dsh-bridge');
}

export function expandHome(p) {
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return join(homedir(), p.slice(2));
  return p;
}

export function isDirectory(p) {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export function loadConfig(stateDir) {
  const configPath = process.env.LARK_DSH_BRIDGE_CONFIG || join(stateDir, 'config.json');
  let raw;
  try {
    raw = JSON.parse(readFileSync(configPath, 'utf8'));
  } catch (err) {
    throw new Error(`无法读取配置 ${configPath}: ${err.message}`);
  }
  const appId = raw.appId || process.env.LARK_DSH_APP_ID;
  const appSecret = raw.appSecret || process.env.LARK_DSH_APP_SECRET;
  if (!appId) throw new Error('config 缺少 appId（或设置 LARK_DSH_APP_ID）');
  if (!appSecret) throw new Error('config 缺少 appSecret（或设置 LARK_DSH_APP_SECRET）');

  const domain = raw.domain === 'lark' ? 'lark' : 'feishu';
  const permissionMode = PERMISSION_MODES.includes(raw.permissionMode)
    ? raw.permissionMode
    : 'workspace-write';
  const workspace = resolve(expandHome(raw.workspace || process.cwd()));
  if (!isDirectory(workspace)) {
    throw new Error(`workspace 不存在或不是目录: ${workspace}`);
  }

  const guestRaw = raw.guest && typeof raw.guest === 'object' ? raw.guest : {};
  const approvalTimeoutMs = Number(guestRaw.approvalTimeoutMs);
  const guest = {
    approvalTimeoutMs:
      Number.isFinite(approvalTimeoutMs) && approvalTimeoutMs > 0 ? approvalTimeoutMs : 120_000,
  };

  return {
    path: configPath,
    appId,
    appSecret,
    domain,
    permissionMode,
    workspace,
    ownerOpenId:
      typeof raw.ownerOpenId === 'string' && raw.ownerOpenId.startsWith('ou_')
        ? raw.ownerOpenId
        : undefined,
    larkCli: typeof raw.larkCli === 'string' && raw.larkCli ? raw.larkCli : undefined,
    guest,
    dsh: raw.dsh && typeof raw.dsh === 'object' ? raw.dsh : {},
    timeouts: normalizeTimeouts(raw.timeouts),
  };
}
