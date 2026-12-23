import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { isDirectory } from '../config.js';
import { resolveModelState } from '../sessions.js';

const FORBIDDEN_DIRS = new Set([
  '/',
  '/tmp',
  '/private/tmp',
  '/var',
  '/private/var',
  '/System',
  '/Library',
  '/Applications',
  '/etc',
  '/usr',
  '/bin',
  '/sbin',
  '/Users',
]);

function isAllowedWorkspace(path) {
  const resolved = resolve(path);
  if (FORBIDDEN_DIRS.has(resolved)) return false;
  if (resolved === homedir()) return false;
  return isDirectory(resolved);
}

export async function handleStatus(ctx, _arg, deps) {
  const { store, config, runtime, access, timeoutCfg, getScope, reply } = deps;
  const st = getScope(ctx.scope);
  const saved = store.get(ctx.scope) ?? {};
  const cwd = saved.cwd || config.workspace;
  const sessionMatches = Boolean(saved.sessionId) && (saved.agentType || 'dsh') === runtime.type;
  const modelState = resolveModelState(store, {
    scope: ctx.scope,
    chatId: ctx.chatId,
    isGroup: ctx.msg.chatType === 'group',
    runtimeDefault: runtime.model || runtime.modelLabel,
    includeSession: ctx.isOwner,
  });
  const sourceLabel = {
    session: '当前会话单独设置',
    group: '跟随本群默认',
    global: '跟随全局默认',
    runtime: '运行时默认',
  }[modelState.source];
  const lines = [
    '**状态**',
    `- 角色：${ctx.isOwner ? '本人（读写）' : '访客（只读，访问数据需本人授权）'}`,
    `- 会话：${sessionMatches ? `\`${saved.sessionId}\`` : '新会话（下一条消息创建）'}`,
    `- 工作目录：\`${cwd}\``,
    `- Agent：\`${runtime.label}\``,
    `- 模型：\`${modelState.model}\`（${sourceLabel}）`,
    `- 权限：\`${ctx.isOwner ? runtime.ownerPermissionLabel || config.permissionMode : 'read-only'}\``,
    `- 超时：空闲 ${timeoutCfg.idleMinutes} 分钟 / 整轮 ${timeoutCfg.maxTurnMinutes} 分钟（0 = 关闭）`,
  ];
  if (ctx.msg.chatType === 'group') {
    lines.push(`- 本群访客：${access.isGroupEnabled(ctx.chatId) ? '已开启' : '未开启'}`);
  }
  lines.push(`- 运行中：${st.active || st.prepQueue.length > 0 ? '是' : '否'}`);
  lines.push(`- 排队消息：${st.queue.length + st.prepQueue.length}`);
  await reply(ctx, lines.join('\n'));
  return true;
}

export async function handleNew(ctx, _arg, deps) {
  const { st, store, runtime, reply } = deps;
  if (st.active || st.prepQueue.length > 0) {
    await reply(ctx, '当前有任务在运行，先发 `/stop` 再 `/new`。');
    return true;
  }
  store.clearSession(ctx.scope);
  await reply(ctx, `✅ 已重置会话：下一条消息会开启一个新的 ${runtime.label} 会话（工作目录不变）。`);
  return true;
}

export async function handleCd(ctx, arg, deps) {
  const { st, store, config, log, reply } = deps;
  if (st.active || st.prepQueue.length > 0) {
    await reply(ctx, '当前有任务在运行，先发 `/stop` 再 `/cd`。');
    return true;
  }
  if (!arg) {
    await reply(ctx, '用法：`/cd <目录>`，例如 `/cd ~/Documents/Presence`');
    return true;
  }
  const saved = store.get(ctx.scope) ?? {};
  const base = saved.cwd || config.workspace;
  const expanded =
    arg === '~' ? homedir() : arg.startsWith('~/') ? join(homedir(), arg.slice(2)) : arg;
  const target = resolve(isAbsolute(expanded) ? expanded : join(base, expanded));
  if (!isAllowedWorkspace(target)) {
    await reply(ctx, `❌ 不可用目录：\`${target}\`（不存在、不是目录，或范围过大）`);
    return true;
  }
  store.patch(ctx.scope, { cwd: target });
  store.clearSession(ctx.scope);
  log.info('切换工作目录', { scope: ctx.scope, cwd: target });
  await reply(ctx, `📁 工作目录已切换为 \`${target}\`，会话已重置。`);
  return true;
}

export async function handleStop(ctx, _arg, deps) {
  const { st, cancelPending, stopActiveRun, log, reply } = deps;
  const hasPendingPreparation = st.prepQueue.length > 0;
  if (!st.active && !hasPendingPreparation) {
    await reply(ctx, '当前没有运行中的任务。');
    return true;
  }
  cancelPending(st);
  if (st.active) stopActiveRun(st.active);
  log.info('用户请求停止', { scope: ctx.scope });
  await reply(ctx, '⏹ 正在停止…');
  return true;
}
