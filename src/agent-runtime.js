import { join } from 'node:path';
import { prepareClaudeAgent } from './claude.js';
import { listDshModels, prepareDshHome, resolveDsh, runDshTask } from './dsh.js';

/** 构造一个 agent runtime（DSH / Claude Code），由 profile 的 agent 配置决定。 */
export function resolveAgentRuntime({ config, stateDir }) {
  const type = config.agent || 'dsh';
  if (type === 'claude') return prepareClaudeAgent({ config, stateDir });

  const dsh = resolveDsh(config, stateDir);
  prepareDshHome(dsh);
  return {
    type: 'dsh',
    label: 'DSH',
    provider: dsh.provider,
    model: dsh.model,
    modelLabel: `${dsh.provider}/${dsh.model}`,
    supportsModelSwitch: true,
    listModels: () => listDshModels(dsh),
    ownerPermissionLabel: config.permissionMode,
    guestCwd: null,
    cmdHint: join(dsh.installDir, 'lib', 'bin.js'),
    executable: dsh.executable,
    dsh,
    runTask: (opts) => runDshTask(dsh, opts),
  };
}

/** 兼容旧调用方（测试/直接 createBridge）：把 dsh 对象包成 runtime。 */
export function legacyDshRuntime(dsh, config) {
  return {
    type: 'dsh',
    label: 'DSH',
    provider: dsh.provider,
    model: dsh.model,
    modelLabel: `${dsh.provider}/${dsh.model}`,
    supportsModelSwitch: true,
    listModels: () => listDshModels(dsh),
    ownerPermissionLabel: config?.permissionMode,
    guestCwd: null,
    cmdHint: join(dsh.installDir, 'lib', 'bin.js'),
    executable: dsh.executable,
    dsh,
    runTask: (opts) => runDshTask(dsh, opts),
  };
}
