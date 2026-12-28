import { log } from '../log.js';
import { isBotSender } from '../routing.js';
import { acceptPluginTools } from '../plugins/tool-list.js';

function trustedText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function buildTrustedMentions(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const mention = {};
    if (typeof item.openId === 'string' && item.openId) mention.openId = item.openId;
    if (typeof item.name === 'string' && item.name) mention.name = item.name;
    mention.isBot = Boolean(item.isBot);
    if (mention.openId || mention.name) out.push(Object.freeze(mention));
  }
  return Object.freeze(out);
}

/** 仅真实直接用户群消息生成插件可信上下文（字段白名单，不含 token/凭据）。 */
export function buildPluginRunContext(ctx) {
  const msg = ctx?.msg;
  if (!ctx?.pluginSource || ctx.pluginSource !== 'user') return null;
  if (ctx.source === 'cron' || ctx.source === 'relay' || ctx.peer) return null;
  if (!msg || msg.chatType !== 'group' || msg.senderType !== 'user' || isBotSender(msg)) {
    return null;
  }
  const chatId = trustedText(ctx.chatId) ? ctx.chatId : msg.chatId;
  const senderId = trustedText(ctx.senderId) ? ctx.senderId : msg.senderId;
  const messageId = trustedText(msg.messageId) ? msg.messageId : '';
  if (!trustedText(chatId) || !trustedText(senderId) || !messageId) return null;
  const rootId = trustedText(msg.rootId) ? msg.rootId : messageId;
  const threadId = trustedText(msg.threadId) ? msg.threadId : null;
  const text = typeof msg.content === 'string' ? msg.content : '';
  return Object.freeze({
    source: 'user',
    chatType: 'group',
    chatId,
    senderId,
    messageId,
    rootId,
    threadId,
    text,
    mentions: buildTrustedMentions(msg.mentions),
    role: ctx.isOwner ? 'owner' : 'guest',
  });
}

// 路由明确指定的无参数工具可以直接执行，无需把业务正文交给模型。
export function startDirectTool({ runCtx, pluginRegistry, onEvent, route }) {
  let stopped = false;
  const guest = runCtx.role === 'guest';
  const allowed = () => !stopped && !runCtx.pluginSignal?.aborted && (!guest || runCtx.guestAccessCheck());
  const done = (async () => {
    try {
      if (allowed() && runCtx.pluginTools.some((tool) => tool.name === route.direct)) {
        const context = Object.freeze({ ...runCtx.pluginContext, signal: runCtx.pluginSignal, guestAccessCheck: allowed });
        const result = guest ? await pluginRegistry.handleGuestTool(context, route.direct, {})
          : await pluginRegistry.handleTool(context, route.direct, {});
        if (allowed() && result?.ok && typeof result.text === 'string' && result.text.trim()) {
          onEvent({ type: 'final', text: result.text, reason: { kind: 'completed' } });
          return { code: 0 };
        }
      }
    } catch {
      // 不向群聊透传接口响应或插件异常。
    }
    return { spawnError: route.unavailable ?? '插件暂不可用或未授权。' };
  })();
  return { done, stop() { stopped = true; } };
}

export function toolsForRun({ ctx, pluginContext, pluginRegistry, access }) {
  let pluginTools = [];
  if (
    pluginContext?.role === 'owner' &&
    pluginRegistry &&
    typeof pluginRegistry.toolsForRun === 'function'
  ) {
    try {
      pluginTools = acceptPluginTools(pluginRegistry.toolsForRun(pluginContext));
    } catch {
      log.warn('获取插件工具描述失败', { scope: ctx.scope });
      pluginTools = [];
    }
  } else if (
    pluginContext?.role === 'guest' &&
    pluginContext.source === 'user' &&
    pluginContext.chatType === 'group' &&
    ctx.msg?.chatType === 'group' &&
    ctx.msg?.senderType === 'user' &&
    !isBotSender(ctx.msg) &&
    typeof access?.isGroupEnabled === 'function' &&
    access.isGroupEnabled(ctx.chatId) === true &&
    pluginRegistry &&
    typeof pluginRegistry.guestToolsForRun === 'function'
  ) {
    try {
      pluginTools = acceptPluginTools(pluginRegistry.guestToolsForRun(pluginContext));
    } catch {
      log.warn('获取成员插件工具描述失败', { scope: ctx.scope });
      pluginTools = [];
    }
  }
  if (!ctx.pluginRoute) return pluginTools;
  return pluginTools.filter(({ name }) => ctx.pluginRoute.tools?.includes(name));
}
