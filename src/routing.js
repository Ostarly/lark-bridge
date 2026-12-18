/**
 * 消息路由：
 * - 群聊回复一律以「话题（thread）」形式挂在用户消息下（replyInThread），不在群主聊天流里直接回。
 * - 会话范围按话题根消息隔离：顶层消息用自身 messageId 作为根；话题内后续消息用 rootId（缺省用 threadId），
 *   从而在群里开启话题后，同话题后续对话仍落到同一个 session。
 * - 本人 / 访客 scope 继续隔离（访客追加 :guest:<senderId>）。
 */
export function buildScope(msg, { isOwner }) {
  const base =
    msg.chatType === 'group'
      ? `${msg.chatId}:${msg.rootId || msg.threadId || msg.messageId}`
      : msg.chatId;
  return isOwner ? base : `${base}:guest:${msg.senderId}`;
}

export function buildSendOpts(msg) {
  return {
    replyTo: msg.messageId,
    ...(msg.chatType === 'group' ? { replyInThread: true } : {}),
  };
}

/** 另一个 bot 发来的协作请求：每条（群 + 话题 + 请求方 bot）独立会话。 */
export function buildPeerScope(msg) {
  const base =
    msg.chatType === 'group'
      ? `${msg.chatId}:${msg.rootId || msg.threadId || msg.messageId}`
      : msg.chatId;
  return `${base}:peer:${msg.senderId}`;
}

/** 飞书 sender_type 文档为 user/bot；兼容 SDK 的历史取值 app。 */
export function isBotSender(msg) {
  return Boolean(msg?.senderIsBot) || msg?.senderType === 'bot' || msg?.senderType === 'app';
}

/** 停止按钮权限：本人任何时候都可以停；访客任务允许发起该任务的访客停。 */
export function canStopRun(run, operatorOpenId, ownerOpenId) {
  if (!operatorOpenId) return false;
  if (ownerOpenId && operatorOpenId === ownerOpenId) return true;
  return run?.role === 'guest' && Boolean(run.guest?.openId) && operatorOpenId === run.guest.openId;
}
