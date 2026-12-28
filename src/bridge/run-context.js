export function createRunContext({
  ctx, token, stopId, state, active, cwd, pluginContext, pluginTools, access, queues, stopActiveRun, getRelay,
}) {
  const runCtx = {
    taskOnly: ctx.taskOnly,
    token,
    stopId,
    role: ctx.isOwner ? 'owner' : 'guest',
    scope: ctx.scope,
    chatId: ctx.chatId,
    threadId: ctx.msg.threadId,
    guest: { openId: ctx.senderId, name: ctx.senderName || '' },
    groupName: state.subtitle,
    chatType: ctx.msg.chatType,
    cwd,
    sendOpts: ctx.sendOpts,
    attachments: ctx.attachments ?? [],
    attachmentDir: ctx.attachmentDir ?? null,
    relayChain: ctx.peer?.chain ?? [],
    requester: ctx.originalRequester ?? {
      openId: ctx.senderId,
      name: ctx.senderName || '',
    },
    peerWaiters: new Map(),
    relayAsk: null,
    listPeers: null,
    linear: ctx.linear ?? null,
    directOwnerMessageId: ctx.directOwnerMessageId,
    requestText: (ctx.taskText ?? ctx.msg.content ?? '').trim().slice(0, 20000),
    pluginSignal: active.pluginAbort?.signal,
    pluginContext,
    pluginTools,
    guestAccessCheck: () => {
      try {
        return Boolean(
          access &&
            typeof access.isGroupEnabled === 'function' &&
            access.isGroupEnabled(ctx.chatId) === true,
        );
      } catch {
        return false;
      }
    },
    roundAllowed: new Set(),
    updateCard: null,
    requestStop: () => {
      const scopeState = queues.get(ctx.scope);
      queues.cancelPending(scopeState);
      stopActiveRun(active);
    },
    onPendingChange: (pending) => {
      state.approvalPending = pending;
      if (!pending) active.lastActivityAt = Date.now();
      runCtx.updateCard?.();
    },
    onPeerPendingChange: () => {
      const names = [...new Set(runCtx.peerWaiters.values())];
      state.peerPending = names.length > 0 ? names : null;
      if (names.length === 0) active.lastActivityAt = Date.now();
      runCtx.updateCard?.();
    },
  };
  if (!ctx.noRelay) {
    runCtx.relayAsk = (asks, timeoutSec) => getRelay().askPeers(runCtx, asks, timeoutSec);
    runCtx.listPeers = () => getRelay().listPeersForChat(runCtx.chatId);
  }
  return runCtx;
}
