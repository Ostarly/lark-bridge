import { randomBytes } from 'node:crypto';
import { log, errorMessage } from '../log.js';
import { buildTaskPrompt } from '../prompt.js';
import { buildTaskResult } from '../tasks/result.js';
import { executeTask } from '../tasks/execution.js';
import { createCardSession } from '../card-session.js';
import { resolveModelState } from '../sessions.js';
import { createRunState, deliverableText, renderCard, renderCardPages, renderDeliveryFallbackCard } from '../card.js';
import { deliverCardPages, deliverFallbackText } from '../delivery/sender.js';
import { buildPluginRunContext, startDirectTool, toolsForRun } from './tools.js';
import { createRunContext } from './run-context.js';

export function groupFinishText(state) {
  if (state.terminal === 'done') return '✅ 这轮跑完了';
  if (state.terminal === 'error') return '⚠️ 这轮出错了，详情见卡片';
  if (state.terminal === 'timeout') return '⏱ 这轮超时了，详情见卡片';
  if (state.terminal === 'interrupted') return '⏹ 这轮已中止';
  return '这轮结束了';
}

export function shouldNotifyGroup(config, state) {
  if (!state.terminal) return false;
  const mode = config.notify?.groupOnFinish ?? 'all';
  if (mode === 'off') return false;
  if (mode === 'success') return state.terminal === 'done';
  return true;
}

export async function sendGroupFinishNotification({ channel, ctx, state }) {
  await channel.send(
    ctx.chatId,
    { text: groupFinishText(state) },
    {
      ...ctx.sendOpts,
      mentions: [{ openId: ctx.senderId, name: ctx.senderName ?? '' }],
    },
  );
}

export function createRunHandler({
  config, channel, store, business, runtime, taskRunner, access, approvals, guardUrl, pricing,
  pricingSnapshot, activeRuns, profile, pluginRegistry, timeoutCfg, stopRuns, queues, getRelay,
  runtimeDefaultModel, stopActiveRun, reply, isClosed,
}) {
  const chatNameCache = new Map();

  async function subtitleFor(ctx) {
    // 私聊不展示副标题；群聊展示群名。
    if (ctx.msg.chatType !== 'group') return undefined;
    const chatId = ctx.msg.chatId;
    if (chatNameCache.has(chatId)) return chatNameCache.get(chatId);
    try {
      const info = await channel.getChatInfo(chatId);
      const name = info?.name?.trim() || undefined;
      chatNameCache.set(chatId, name);
      return name;
    } catch (err) {
      log.warn('获取群名称失败', { chatId, error: errorMessage(err) });
      return undefined;
    }
  }

  return async function runOne(ctx, st) {
    const effectiveTimeoutCfg = ctx.timeoutMinutes
      ? { ...timeoutCfg, maxTurnMinutes: ctx.timeoutMinutes }
      : timeoutCfg;
    const notificationErrors = [];
    let runError = null;
    const saved = store.get(ctx.scope) ?? {};
    const cwd = saved.cwd || config.workspace;
    if (ctx.namingOnly && !business.namingAllowed(ctx)) {
      await reply(ctx, '命名授权已失效，未执行。');
      return;
    }
    const direct = ctx.namingOnly ? null : buildPluginRunContext(ctx);
    const route = direct && pluginRegistry?.routeForRun?.(direct, saved);
    const pluginContext = route ? Object.freeze({ ...direct, pluginId: route.id }) : direct;
    ctx.pluginRoute = route;
    ctx.taskOnly = Boolean(route || ctx.namingOnly);
    const resumeSession = !ctx.namingOnly && Boolean(saved.taskOnly) === ctx.taskOnly &&
      (!route || saved.pluginId === route.id) && (saved.agentType || 'dsh') === runtime.type
      ? saved.sessionId : undefined;
    const agentCwd = ctx.guest && runtime.guestCwd ? runtime.guestCwd : cwd;
    const modelState = resolveModelState(store, {
      scope: ctx.scope,
      chatId: ctx.chatId,
      isGroup: ctx.msg?.chatType === 'group',
      runtimeDefault: runtimeDefaultModel(),
      includeSession: ctx.isOwner,
    });
    const runModel = modelState.model;
    const stopId = randomBytes(8).toString('hex');
    const state = createRunState({
      cwd,
      model: runModel,
      guest: ctx.guest,
      peer: Boolean(ctx.peer),
      pricing,
      stopId,
      agentLabel: ctx.namingOnly ? '项目命名' : route?.label ?? runtime.label,
      taskOnly: ctx.taskOnly,
    });
    const active = { pluginAbort: new AbortController(), stopping: false, stop: null, state, updateCard: null, timeoutKind: null };
    st.active = active;
    if (route?.direct) {
      state.pricing = null;
      state.model = null;
    } else if (pricingSnapshot) {
      state.priceForModel = await pricingSnapshot();
      state.pricing = state.priceForModel(state.model);
    } else if (runModel && runModel !== (runtime.model || runtime.modelLabel)) {
      state.pricing = null;
    }
    state.subtitle = await subtitleFor(ctx);
    if (active.stopping || isClosed()) {
      st.active = null;
      ctx.linear?.cancel?.('启动前被停止');
      return buildTaskResult({
        state: { ...state, terminal: 'interrupted' }, taskId: stopId, source: ctx.source ?? 'chat',
      });
    }
    let resultCardUpdated = false;
    let finalPages = [];
    let planError = null;
    active.lastActivityAt = Date.now();
    const token = randomBytes(16).toString('hex');
    const pluginTools = toolsForRun({ ctx, pluginContext, pluginRegistry, access });
    const runCtx = createRunContext({
      ctx, token, stopId, state, active, cwd, pluginContext, pluginTools, access, queues, stopActiveRun, getRelay,
    });
    if (ctx.linear) {
      try {
        ctx.linear.started?.();
      } catch (err) {
        log.warn('Linear 状态更新失败', { error: errorMessage(err) });
      }
    }
    log.info(`开始运行 ${runtime.label}`, {
      scope: ctx.scope,
      role: runCtx.role,
      cwd: agentCwd,
      sessionId: resumeSession ?? null,
    });

    const cardSession = createCardSession({
      channel,
      chatId: ctx.chatId,
      sendOpts: ctx.sendOpts,
      log,
      onMessage: (messageId) => {
        activeRuns?.update(stopId, { cardMessageId: messageId });
      },
    });
    try {
      approvals.registerRun(token, runCtx);
      stopRuns.set(stopId, runCtx);
      activeRuns?.add({
        runId: stopId,
        pid: null,
        cmdHint: null,
        chatId: ctx.chatId,
        cardMessageId: null,
        startedAt: state.startedAt,
        agentLabel: state.agentLabel,
      });
      await cardSession.run(renderCard(state), async ({ update, finish }) => {
        const updateCard = () => {
          if (!state.terminal) update(renderCard(state));
        };
        runCtx.updateCard = updateCard;
        active.updateCard = updateCard;
        await executeTask({
          active,
          timeouts: effectiveTimeoutCfg,
          scope: ctx.scope,
          label: runtime.label,
          log,
          onStarted: (run) => activeRuns?.update(stopId, { pid: run.pid, cmdHint: run.cmdHint }),
          start: (onEvent) => {
            if (!ctx.namingOnly && ctx.taskOnly && (route?.direct || !pluginTools.length)) {
              return startDirectTool({ runCtx, pluginRegistry, onEvent, route });
            }
            return taskRunner.startTask({
              ctx, cwd, agentCwd, sessionId: resumeSession, role: runCtx.role, model: runModel,
              pluginTools,
              permissionMode: ctx.isOwner && !ctx.taskOnly ? config.permissionMode : 'read-only',
              approvalPolicy: ctx.isOwner && !ctx.taskOnly ? undefined : 'never',
              guardUrl, token, profile,
              task: buildTaskPrompt(ctx, { cwd, agentCwd, profile: profile || 'default' }),
              onEvent,
            });
          },
        });
        try {
          finalPages = renderCardPages(state);
        } catch (err) {
          planError = err;
          finalPages = [];
          log.warn('准备完整回复卡片失败，将使用文本兜底', { error: errorMessage(err) });
        }
        const finalCard = finalPages[0]?.card || renderDeliveryFallbackCard(
          state,
          `⚠️ 完整内容准备失败：${planError?.message || '未知错误'}`,
        );
        resultCardUpdated = await finish(finalCard);
        runCtx.updateCard = null;
        active.updateCard = null;
      });
      if (cardSession.delivered && state.terminal === 'done' && direct?.role === 'owner' && !route && cardSession.messageId) {
        void pluginRegistry?.onOwnerReply?.(direct, Object.freeze({
          text: state.finalText, messageId: cardSession.messageId,
          startedAt: state.startedAt, finishedAt: state.finishedAt,
        }));
      }
    } catch (err) {
      runError = errorMessage(err);
      log.error('运行失败', { scope: ctx.scope, error: runError });
      try {
        await channel.send(
          ctx.chatId,
          { markdown: `⚠️ 处理失败：${runError}` },
          ctx.sendOpts,
        );
      } catch (sendErr) {
        notificationErrors.push(`处理失败提示发送失败：${errorMessage(sendErr)}`);
        // 这里再失败也没有更稳的出口了。
      }
    } finally {
      active.pluginAbort.abort();
      cardSession.close();
      notificationErrors.push(...cardSession.errors);
      stopRuns.delete(stopId);
      try {
        activeRuns?.remove(stopId);
      } catch (err) {
        log.warn('清理运行记录失败', { error: errorMessage(err) });
      }
      getRelay().cancelRelayPendingForRun(token);
      approvals.finishRun(token);
      state.approvalPending = null;
      state.peerPending = null;
      runCtx.updateCard = null;
      active.updateCard = null;
      if (st.active === active) st.active = null;
    }
    if (ctx.linear) {
      try {
        ctx.linear.finished?.(state);
      } catch (err) {
        log.warn('Linear 状态更新失败', { error: errorMessage(err) });
        notificationErrors.push(`Linear 状态更新失败：${errorMessage(err)}`);
      }
    }
    log.info(`${runtime.label} 运行结束`, {
      scope: ctx.scope,
      role: runCtx.role,
      terminal: state.terminal,
      sessionId: state.sessionId ?? null,
    });

    let deliveryResult = { delivered: false, status: 'failed', deliveredPages: 0, fallbackUsed: false, errors: [] };
    if (state.terminal) {
      const page1Confirmed = Boolean(cardSession.delivered && resultCardUpdated);
      const plannedMarkdown = finalPages.map((page) => page.markdown).filter(Boolean).join('\n\n');
      if (planError) {
        const fallback = await deliverFallbackText({
          channel, chatId: ctx.chatId, sendOpts: ctx.sendOpts,
          markdown: deliverableText(state), log,
        });
        deliveryResult = { ...fallback, deliveredPages: 0, fallbackUsed: true };
      } else if (!finalPages.length) {
        deliveryResult = {
          delivered: page1Confirmed,
          status: page1Confirmed ? 'delivered' : 'failed',
          deliveredPages: page1Confirmed ? 1 : 0,
          fallbackUsed: false,
          errors: page1Confirmed ? [] : ['卡片未送达'],
        };
      } else if (finalPages.length === 1) {
        if (page1Confirmed) {
          deliveryResult = { delivered: true, status: 'delivered', deliveredPages: 1, fallbackUsed: false, errors: [] };
        } else if (deliverableText(state).trim()) {
          const fallback = await deliverFallbackText({
            channel, chatId: ctx.chatId, sendOpts: ctx.sendOpts,
            markdown: deliverableText(state), log,
          });
          deliveryResult = { ...fallback, deliveredPages: 0, fallbackUsed: true };
        } else {
          deliveryResult = { delivered: false, status: 'failed', deliveredPages: 0, fallbackUsed: false, errors: ['卡片未送达'] };
        }
      } else if (!page1Confirmed) {
        const fallback = await deliverFallbackText({
          channel, chatId: ctx.chatId, sendOpts: ctx.sendOpts,
          markdown: plannedMarkdown || deliverableText(state), log,
        });
        deliveryResult = { ...fallback, deliveredPages: 0, fallbackUsed: true };
      } else {
        const rest = await deliverCardPages({
          channel, chatId: ctx.chatId, sendOpts: ctx.sendOpts,
          pages: finalPages.slice(1), log,
        });
        deliveryResult = {
          ...rest,
          deliveredPages: (rest.deliveredPages || 0) + 1,
          errors: rest.errors || [],
        };
      }
      for (const error of deliveryResult.errors || []) {
        log.warn('完整回复投递异常', { error });
        notificationErrors.push(`完整回复投递失败：${error}`);
      }
    }

    const shortTaskDelivered = ctx.taskOnly && state.terminal === 'done' && state.finalText.trim() &&
      state.finishedAt - state.startedAt < 60_000 && resultCardUpdated && !cardSession.errors.length &&
      !planError && deliveryResult.delivered && !deliveryResult.fallbackUsed;
    if (
      ctx.msg.chatType === 'group' &&
      !ctx.peer &&
      !shortTaskDelivered &&
      !ctx.skipGroupFinishNotify &&
      shouldNotifyGroup(config, state)
    ) {
      try {
        await sendGroupFinishNotification({ channel, ctx, state });
      } catch (err) {
        log.warn('发送群完成通知失败', { scope: ctx.scope, error: errorMessage(err) });
        notificationErrors.push(`发送群完成通知失败：${errorMessage(err)}`);
      }
    }

    if (ctx.peer) {
      try {
        await getRelay().sendRelayReply(ctx, state);
      } catch (err) {
        log.warn('发送协作回复失败', { scope: ctx.scope, error: errorMessage(err) });
        notificationErrors.push(`发送协作回复失败：${errorMessage(err)}`);
      }
    }

    return buildTaskResult({
      state,
      taskId: stopId,
      source: ctx.source ?? 'chat',
      startedAt: state.startedAt,
      finishedAt: state.finishedAt ?? Date.now(),
      error: runError ?? undefined,
      notificationErrors,
    });
  };
}
