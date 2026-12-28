import { resolve, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BRIDGE_BIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin');
const BRIDGE_CLI = join(BRIDGE_BIN_DIR, 'lark-bridge');

function serializePluginTools(pluginTools) {
  if (!Array.isArray(pluginTools) || pluginTools.length === 0) return '[]';
  try {
    const json = JSON.stringify(pluginTools);
    return typeof json === 'string' ? json : '[]';
  } catch {
    return '[]';
  }
}

/** 构造 agent 进程参数（不含卡片/队列依赖），便于独立测试与复用。 */
export function buildInvocation({
  runtime,
  ctx,
  cwd,
  agentCwd,
  sessionId,
  role,
  model,
  permissionMode,
  approvalPolicy,
  guardUrl,
  token,
  profile,
  pluginTools,
  task,
  onEvent,
  onStderr,
  log,
}) {
  const serializedPluginTools = serializePluginTools(pluginTools);
  const guestToolsTrusted =
    role === 'guest' && serializedPluginTools !== '[]' ? 'guest' : '';
  return {
    task,
    cwd: agentCwd ?? cwd,
    sessionId,
    role,
    model,
    permissionMode,
    approvalPolicy,
    guard: { role, url: guardUrl, token },
    runEnv: {
      LARK_BRIDGE_RUN_URL: guardUrl,
      LARK_BRIDGE_RUN_TOKEN: token,
      LARK_BRIDGE_BIN: BRIDGE_CLI,
      LARK_BRIDGE_PROFILE: profile ?? 'default',
      LARK_BRIDGE_CWD: cwd,
      LARK_BRIDGE_AGENT: runtime.type,
      LARK_BRIDGE_NO_ORCA: ctx?.msg?.chatType === 'group' ? '1' : '',
      LARK_BRIDGE_TASK_ONLY: ctx?.taskOnly ? '1' : '',
      LARK_BRIDGE_PLUGIN_TOOLS: serializedPluginTools,
      LARK_BRIDGE_PLUGIN_TOOLS_TRUSTED: guestToolsTrusted,
    },
    pathPrepend: BRIDGE_BIN_DIR,
    onEvent,
    onStderr,
    log,
  };
}

/**
 * 任务执行器：负责启动 agent、转发事件、持久化 session。
 * 不关心飞书卡片、队列或通知。
 */
export function createTaskRunner({ runtime, store, log }) {
  function startTask({
    ctx,
    cwd,
    agentCwd,
    sessionId,
    role,
    model,
    permissionMode,
    approvalPolicy,
    guardUrl,
    token,
    profile,
    pluginTools,
    task,
    onEvent,
    onStderr,
  }) {
    const recordSession = (id) => store.patch(ctx.scope, {
      sessionId: id, cwd, agentType: runtime.type,
      ...(ctx.taskOnly || store.get?.(ctx.scope)?.taskOnly ? { taskOnly: Boolean(ctx.taskOnly), pluginId: ctx.pluginRoute?.id ?? null } : {}),
    });
    const handleEvent = (evt) => {
      if (evt?.type === 'session' && evt.sessionId) {
        recordSession(evt.sessionId);
      }
      if (evt?.type === 'final' && evt.sessionId && evt.sessionId !== sessionId) {
        recordSession(evt.sessionId);
      }
      onEvent?.(evt);
    };
    const invocation = buildInvocation({
      runtime,
      ctx,
      cwd,
      agentCwd,
      sessionId,
      role,
      model,
      permissionMode,
      approvalPolicy,
      guardUrl,
      token,
      profile,
      pluginTools,
      task,
      onEvent: handleEvent,
      onStderr:
        onStderr ??
        ((line) => log.debug(`${runtime.type} stderr`, { line: line.slice(0, 300) })),
      log,
    });
    const run = runtime.runTask(invocation);
    return {
      pid: run.pid,
      cmdHint: runtime.cmdHint,
      stop: (graceMs) => run.stop?.(graceMs),
      done: run.done,
    };
  }

  return { startTask, buildInvocation };
}
