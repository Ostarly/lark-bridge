import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { normalizeTimeouts } from './timeouts.js';

export const PERMISSION_MODES = ['read-only', 'workspace-write', 'danger-full-access'];
export const AGENT_TYPES = ['dsh', 'claude'];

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
  const agentTypeRaw = typeof raw.agent === 'string' ? raw.agent.trim().toLowerCase() : 'dsh';
  if (!AGENT_TYPES.includes(agentTypeRaw)) {
    throw new Error(`agent 必须是 ${AGENT_TYPES.join(' / ')} 之一`);
  }
  const agentType = agentTypeRaw;
  const permissionMode = PERMISSION_MODES.includes(raw.permissionMode)
    ? raw.permissionMode
    : 'workspace-write';
  const workspace = resolve(expandHome(raw.workspace || process.cwd()));
  if (!isDirectory(workspace)) {
    throw new Error(`workspace 不存在或不是目录: ${workspace}`);
  }

  const guestRaw = raw.guest && typeof raw.guest === 'object' ? raw.guest : {};
  const approvalTimeoutMs = Number(guestRaw.approvalTimeoutMs);
  const autoApproveRaw = Array.isArray(guestRaw.autoApprove) ? guestRaw.autoApprove : [];
  const autoApprove = autoApproveRaw
    .filter((item) => item && typeof item === 'object')
    .map((item) => ({
      chatId: typeof item.chatId === 'string' ? item.chatId.trim() : '',
      openId: typeof item.openId === 'string' ? item.openId.trim() : '',
      label: typeof item.label === 'string' ? item.label.trim() : '',
    }))
    .filter((item) => item.chatId && item.openId);
  const guest = {
    approvalTimeoutMs:
      Number.isFinite(approvalTimeoutMs) && approvalTimeoutMs > 0 ? approvalTimeoutMs : 120_000,
    // 默认所有群允许访客只读使用（新 profile 也默认开放）；显式设 false 时恢复逐群开关，
    // 单个群始终可用 /revoke group 加入不可读例外。
    openAllGroups: guestRaw.openAllGroups !== false,
    autoApprove,
  };

  const attachmentsRaw = raw.attachments && typeof raw.attachments === 'object' ? raw.attachments : {};
  const nonNegative = (value, fallback) => {
    if (value === undefined || value === null || value === '') return fallback;
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  };
  const positiveInt = (value, fallback) => {
    if (value === undefined || value === null || value === '') return fallback;
    const n = Number(value);
    return Number.isInteger(n) && n > 0 ? n : fallback;
  };
  const attachments = {
    maxInboundMb: nonNegative(attachmentsRaw.maxInboundMb, 50),
    maxOutboundMb: nonNegative(attachmentsRaw.maxOutboundMb, 50),
    maxTotalMb: nonNegative(attachmentsRaw.maxTotalMb, 100),
    maxPerMessage: positiveInt(attachmentsRaw.maxPerMessage, 10),
    ttlDays: nonNegative(attachmentsRaw.ttlDays, 7),
  };
  const notifyRaw = raw.notify && typeof raw.notify === 'object' ? raw.notify : {};
  const groupOnFinish = ['all', 'success', 'off'].includes(notifyRaw.groupOnFinish)
    ? notifyRaw.groupOnFinish
    : 'all';

  const relayRaw = raw.relay && typeof raw.relay === 'object' ? raw.relay : {};
  const positiveNumber = (value, fallback) => {
    if (value === undefined || value === null || value === '') return fallback;
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  const linearRaw = raw.linear && typeof raw.linear === 'object' ? raw.linear : null;
  const linearStatesRaw =
    linearRaw && linearRaw.states && typeof linearRaw.states === 'object' ? linearRaw.states : {};
  const linearStates = Object.fromEntries(
    Object.entries(linearStatesRaw).filter(
      ([key, value]) => typeof key === 'string' && typeof value === 'string' && value.trim(),
    ),
  );
  const linear = linearRaw
    ? {
        configured: true,
        enabled: linearRaw.enabled !== false,
        apiKeyFile:
          typeof linearRaw.apiKeyFile === 'string' && linearRaw.apiKeyFile.trim()
            ? linearRaw.apiKeyFile.trim()
            : undefined,
        apiKeyEnv:
          typeof linearRaw.apiKeyEnv === 'string' && linearRaw.apiKeyEnv.trim()
            ? linearRaw.apiKeyEnv.trim()
            : 'LINEAR_API_KEY',
        team: typeof linearRaw.team === 'string' && linearRaw.team.trim() ? linearRaw.team.trim() : undefined,
        project:
          typeof linearRaw.project === 'string' && linearRaw.project.trim()
            ? linearRaw.project.trim()
            : undefined,
        states: linearStates,
        labels: Array.isArray(linearRaw.labels)
          ? [
              ...new Set(
                linearRaw.labels
                  .map((item) => (typeof item === 'string' ? item.trim() : ''))
                  .filter(Boolean),
              ),
            ]
          : [],
        assignee:
          typeof linearRaw.assignee === 'string' && linearRaw.assignee.trim()
            ? linearRaw.assignee.trim()
            : 'none',
        resultExcerptChars: positiveInt(linearRaw.resultExcerptChars, 1500),
        endpoint:
          typeof linearRaw.endpoint === 'string' && linearRaw.endpoint.trim()
            ? linearRaw.endpoint.trim()
            : 'https://api.linear.app/graphql',
      }
    : {
        configured: false,
        enabled: false,
        apiKeyFile: undefined,
        apiKeyEnv: 'LINEAR_API_KEY',
        team: undefined,
        project: undefined,
        states: {},
        labels: [],
        assignee: 'none',
        resultExcerptChars: 1500,
        endpoint: 'https://api.linear.app/graphql',
      };

  const relay = {
    enabled: relayRaw.enabled !== false,
    secretFile:
      typeof relayRaw.secretFile === 'string' && relayRaw.secretFile.trim()
        ? relayRaw.secretFile.trim()
        : undefined,
    peers: Array.isArray(relayRaw.peers)
      ? [
          ...new Set(
            relayRaw.peers
              .map((item) => (typeof item === 'string' ? item.trim() : ''))
              .filter(Boolean),
          ),
        ]
      : undefined,
    timeoutMs: positiveNumber(relayRaw.timeoutMs, 300_000),
    maxDepth: positiveInt(relayRaw.maxDepth, 2),
    maxResponseChars: positiveInt(relayRaw.maxResponseChars, 12_000),
    maxTaskChars: positiveInt(relayRaw.maxTaskChars, 1_500),
  };

  const collabRaw = raw.collaboration && typeof raw.collaboration === 'object' ? raw.collaboration : {};
  const stringList = (value) =>
    Array.isArray(value)
      ? [...new Set(value.map((item) => (typeof item === 'string' ? item.trim() : '')).filter(Boolean))]
      : [];
  const optionalPath = (value) =>
    typeof value === 'string' && value.trim() ? expandHome(value.trim()) : undefined;
  const optionalText = (value) =>
    typeof value === 'string' && value.trim() ? value.trim() : undefined;
  const identityMap = (value) => Object.fromEntries(Object.entries(value ?? {})
    .filter(([key, id]) => key && typeof id === 'string' && id.trim())
    .map(([key, id]) => [key, id.trim()]));
  const collaboration = {
    enabled: collabRaw.enabled === true,
    tenantId: optionalText(collabRaw.tenantId) || 'default',
    botId: optionalText(collabRaw.botId),
    displayName: optionalText(collabRaw.displayName),
    dbPath: optionalPath(collabRaw.dbPath),
    artifactsDir: optionalPath(collabRaw.artifactsDir),
    allowedUsers: stringList(collabRaw.allowedUsers),
    userIdentities: identityMap(collabRaw.userIdentities),
    botOpenIds: identityMap(collabRaw.botOpenIds),
    allowedChats: stringList(collabRaw.allowedChats),
    allowedBotIds: stringList(collabRaw.allowedBotIds),
    maxConcurrency: positiveInt(collabRaw.maxConcurrency, 2),
    allowWrites: collabRaw.allowWrites === true,
    isolatedWorkspaceRoot: optionalPath(collabRaw.isolatedWorkspaceRoot),
    pollIntervalMs: positiveInt(collabRaw.pollIntervalMs, 2000),
    capabilities: stringList(collabRaw.capabilities),
  };

  const claudeRaw = raw.claude && typeof raw.claude === 'object' ? raw.claude : {};
  const claude = {
    executable:
      typeof claudeRaw.executable === 'string' && claudeRaw.executable.trim()
        ? expandHome(claudeRaw.executable.trim())
        : undefined,
    configDir:
      typeof claudeRaw.configDir === 'string' && claudeRaw.configDir.trim()
        ? expandHome(claudeRaw.configDir.trim())
        : undefined,
    model:
      typeof claudeRaw.model === 'string' && claudeRaw.model.trim()
        ? claudeRaw.model.trim()
        : undefined,
  };
  return {
    path: configPath,
    appId,
    agent: agentType,
    claude,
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
    attachments,
    notify: { groupOnFinish },
    relay,
    linear,
    collaboration,
    dsh: raw.dsh && typeof raw.dsh === 'object' ? raw.dsh : {},
    timeouts: normalizeTimeouts(raw.timeouts),
  };
}
