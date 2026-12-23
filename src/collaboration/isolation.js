/**
 * 协作隔离评估：只读审查只要求受限只读运行就绪；Worker 写入还要求显式开启
 * allowWrites 且提供独立的隔离工作根目录。隔离不达标时 Runner 不传递任务输入。
 */
export function resolveIsolation({ config, runtime, guardUrl } = {}) {
  const collaboration = config?.collaboration && typeof config.collaboration === 'object'
    ? config.collaboration
    : {};
  const allowWrites = collaboration.allowWrites === true;
  const isolatedWorkspaceRoot =
    typeof collaboration.isolatedWorkspaceRoot === 'string' &&
    collaboration.isolatedWorkspaceRoot.trim()
      ? collaboration.isolatedWorkspaceRoot.trim()
      : null;
  const type = runtime?.type || config?.agent || 'dsh';
  let readOnlyReady = false;
  let writeReady = false;
  let reason = null;

  if (type === 'claude') {
    readOnlyReady = Boolean(runtime?.guestCwd) && typeof runtime?.runTask === 'function';
    writeReady = readOnlyReady && allowWrites && Boolean(isolatedWorkspaceRoot);
    if (!readOnlyReady) reason = 'Claude 受限只读配置未就绪';
    else if (!writeReady && allowWrites) reason = '未配置独立隔离工作根目录';
  } else if (type === 'dsh') {
    readOnlyReady = Boolean(guardUrl && runtime?.runTask) && Boolean(runtime?.dsh?.installDir);
    writeReady = readOnlyReady && allowWrites && Boolean(isolatedWorkspaceRoot);
    if (!readOnlyReady) reason = 'DSH 守卫未就绪';
    else if (!writeReady && allowWrites) reason = '未配置独立隔离工作根目录';
  } else {
    reason = `未知 Runtime：${type}`;
  }

  return {
    type,
    allowWrites,
    isolatedWorkspaceRoot,
    readOnlyReady,
    writeReady,
    reason,
  };
}

export function isolationForRole(isolation, role) {
  if (!isolation || isolation.readOnlyReady !== true) {
    return {
      ok: false,
      reason: isolation?.reason || '受限执行环境未就绪',
      permissionMode: 'read-only',
      approvalPolicy: 'never',
    };
  }
  if (role === 'worker' && isolation.writeReady !== true) {
    return {
      ok: false,
      reason: isolation.reason || '写入隔离未就绪',
      permissionMode: 'read-only',
      approvalPolicy: 'never',
    };
  }
  return {
    ok: true,
    reason: null,
    permissionMode: role === 'worker' ? 'workspace-write' : 'read-only',
    approvalPolicy: 'never',
  };
}
