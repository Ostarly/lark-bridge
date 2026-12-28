import { log, errorMessage } from '../log.js';
import { classifyIntent, isProgressQuery } from '../collaboration/intent.js';
import { fetchQuotedMessage } from '../quoted.js';
import { buildScope, buildSendOpts, isBotSender } from '../routing.js';

export function maskId(id) {
  if (!id) return '?';
  return id.length > 10 ? `${id.slice(0, 6)}…${id.slice(-4)}` : id;
}

export function createMessageHandler({
  getOwnerId, isClosed, getRelay, access, business, queues, channel, handleCommand, config, intake, reply,
}) {
  return async function handleMessage(msg) {
    if (isClosed()) return;
    const ownerId = getOwnerId();
    try {
      log.debug('收到消息事件', {
        chatId: msg.chatId,
        sender: maskId(msg.senderId),
        senderIsBot: msg.senderIsBot,
        textLen: (msg.content ?? '').length,
        resources: msg.resources?.length ?? 0,
        threadId: msg.threadId,
      });
      if (isBotSender(msg)) {
        await getRelay().handleBotMessage(msg);
        return;
      }
      if (!ownerId) {
        log.info('忽略消息（owner 未确定，记录发送者供配置 ownerOpenId）', {
          senderId: msg.senderId,
          chatId: msg.chatId,
        });
        return;
      }

      const isOwner = msg.senderId === ownerId;
      if (!isOwner) {
        if (msg.chatType !== 'group') {
          log.debug('忽略非本人私聊消息', { sender: maskId(msg.senderId) });
          return;
        }
        if (!access.isGroupEnabled(msg.chatId)) {
          log.info('忽略未开启群的访客消息', { chatId: msg.chatId, sender: maskId(msg.senderId) });
          return;
        }
      }

      const scope = buildScope(msg, { isOwner });
      const sendOpts = buildSendOpts(msg);
      const ctx = {
        msg,
        scope,
        chatId: msg.chatId,
        sendOpts,
        isOwner,
        guest: !isOwner,
        senderId: msg.senderId,
        senderName: msg.senderName,
      };
      if (msg.chatType === 'group' && msg.senderType === 'user' && !isBotSender(msg)) {
        ctx.pluginSource = 'user';
      }
      const text = (msg.content ?? '').trim();
      ctx.text = text;
      // 定时任务和 Bot 协作也可能以 owner 运行，只有本人直接发来的消息能绑定原话题。
      if (isOwner && msg.chatType === 'group' && msg.messageId) {
        ctx.directOwnerMessageId = msg.messageId;
      }

      if (await business.handle(ctx)) return;
      if (ctx.namingOnly) {
        queues.schedulePreparation(ctx.scope, ctx);
        return;
      }
      const quotedId =
        msg.replyToMessageId ||
        (msg.rootId && msg.rootId !== msg.messageId ? msg.rootId : undefined);
      if (quotedId && channel) {
        try {
          const quoted = await fetchQuotedMessage({ channel, messageId: quotedId });
          if (quoted) ctx.quotedMessage = quoted;
        } catch (err) {
          log.debug('读取被回复消息失败', { messageId: quotedId, error: errorMessage(err) });
        }
      }

      if (text.startsWith('/') && (await handleCommand(ctx, text))) return;

      const cfg = config.collaboration;
      if (!intake && cfg?.enabled && msg.chatType === 'group' &&
          [msg.chatId, '*', `${cfg.tenantId || 'default'}:${msg.chatId}`].some(id => cfg.allowedChats?.includes(id))) {
        ctx.noRelay = true;
        const intent = classifyIntent(text);
        // 服务不可用时无法做语义判断；只拦截明确操作或带协作、复杂任务信号的消息。
        const needsTeam = intent === 'assess' ? /协作|分工|团队|复杂|独立审|多人|交叉审/.test(text) : intent !== 'ordinary';
        if (needsTeam || isProgressQuery(text)) {
          await reply(ctx, '协作服务暂不可用，未派单。请稍后重试。');
          return;
        }
      }
      if (intake && msg.chatType === 'group' && text && !text.startsWith('/')) {
        try {
          if (await intake.handle(ctx)) return;
        } catch (err) {
          log.warn('协作入口未完成', { code: err.code });
          await reply(ctx, '未能处理协作请求。请核对本群 Manager、Owner 和团队状态，未切换到普通会话。');
          return;
        }
      }
      if (!text && !(msg.resources?.length > 0)) {
        await reply(ctx, '在的～直接说你要做什么，或者发 `/help` 看命令。');
        return;
      }

      log.info(isOwner ? '收到消息，等待准备' : '收到访客消息，等待准备', {
        scope,
        textLen: text.length,
        resources: msg.resources?.length ?? 0,
        sender: maskId(msg.senderId),
      });
      queues.schedulePreparation(ctx.scope, ctx);
    } catch (err) {
      log.error('处理消息失败', { error: errorMessage(err) });
    }
  };
}
