import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { log, errorMessage } from './log.js';
import { createBusinessGrants } from './business-grants.js';
import { appendNotice } from './notices.js';
import { classifyIntent, isProgressQuery } from './collaboration/intent.js';
import { createTaskIntake } from './collaboration/intake.js';
import { fetchQuotedMessage } from './quoted.js';
import { buildTaskPrompt } from './prompt.js';
import { legacyDshRuntime } from './agent-runtime.js';
import { buildTaskResult } from './tasks/result.js';
import { taskIntent } from './tasks/intent.js';
import { executeTask } from './tasks/execution.js';
import { createTaskRunner } from './tasks/runner.js';
import { createTaskQueueManager } from './tasks/queue.js';
import { createCardSession } from './card-session.js';
import { createCommandHandler } from './commands/index.js';
import {
  GLOBAL_MODEL_SCOPE,
  getGlobalModel,
  getGroupModel,
  groupModelScope,
  resolveModelState,
} from './sessions.js';
import { buildScope, buildSendOpts, canStopRun, isBotSender } from './routing.js';
import {
  createRunState,
  deliverableText,
  renderCard,
  renderCardPages,
  renderDeliveryFallbackCard,
  renderStaleCard,
} from './card.js';
import { deliverCardPages, deliverFallbackText } from './delivery/sender.js';
import { normalizeTimeouts } from './timeouts.js';
import { downloadInboundAttachments } from './media.js';
import { createRelayService, normalizeIssueRef } from './relay/service.js';
import { parsePluginTools } from '../dsh-plugin/lark-dsh-guard-shared.mjs';

export { buildTaskPrompt };
const MAX_PLUGIN_TOOL_BYTES = 64 * 1024;
function maskId(id) {
  if (!id) return '?';
  return id.length > 10 ? `${id.slice(0, 6)}…${id.slice(-4)}` : id;
}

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
function buildPluginRunContext(ctx) {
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

const TASK_TOOLS = new Set([
  'task_summary', 'task_create', 'task_query', 'task_update', 'task_confirm_delete',
  'task_assigned_query', 'task_assigned_update',
]);

// 直接调用注册表的只读入口，沿用队列、停用、卡片和终态处理。不把任务正文交给模型。
function startSummary({ runCtx, pluginRegistry, onEvent }) {
  let stopped = false;
  const guest = runCtx.role === 'guest';
  const allowed = () => !stopped && (!guest || runCtx.guestAccessCheck());
  const done = (async () => {
    try {
      if (allowed() && runCtx.pluginTools.some((tool) => tool.name === 'task_summary')) {
        const context = Object.freeze({ ...runCtx.pluginContext, guestAccessCheck: allowed });
        const result = guest ? await pluginRegistry.handleGuestTool(context, 'task_summary', {})
          : await pluginRegistry.handleTool(context, 'task_summary', {});
        if (allowed() && result?.ok && typeof result.text === 'string' && result.text.trim()) {
          onEvent({ type: 'final', text: result.text, reason: { kind: 'completed' } });
          return { code: 0 };
        }
      }
    } catch {
      // 不向群聊透传接口响应或插件异常。
    }
    return { spawnError: '本群任务功能暂不可用或未授权，请稍后重试。' };
  })();
  return { done, stop() { stopped = true; } };
}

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

function killStaleAgentProcess(run) {
  const pid = Number(run?.pid);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (!run.cmdHint) return false;
  let command = '';
  try {
    command = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'command='], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return false;
  }
  if (!command || !command.includes(run.cmdHint)) return false;
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      return false;
    }
  }
  const timer = setTimeout(() => {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // 已退出。
      }
    }
  }, 2000);
  timer.unref?.();
  return true;
}

export function createBridge({
  config,
  channel,
  dsh,
  agent,
  store,
  access,
  approvals,
  guardUrl,
  pricing,
  pricingSnapshot,
  activeRuns,
  timeouts,
  profile,
  stateDir,
  relaySecret,
  rootDir,
  linear,
  cron,
  pluginRegistry,
  businessClient,
  collaboration,
}) {
  const mediaRootDir = stateDir ? join(stateDir, 'media') : null;
  const chatNameCache = new Map();
  const stopRuns = new Map();
  const linearService = linear?.enabled ? linear : null;
  const timeoutCfg = normalizeTimeouts(timeouts ?? config.timeouts);
  const runtime = agent ?? (dsh ? legacyDshRuntime(dsh, config) : null);
  if (!runtime?.runTask) throw new Error('createBridge 缺少 agent runtime');
  const taskRunner = createTaskRunner({ runtime, store, log });
  let ownerId = config.ownerOpenId;
  let ownerSource = ownerId ? 'config' : 'unknown';
  let closed = false;

  const queues = createTaskQueueManager({
    log,
    isClosed: () => closed,
    prepare: (ctx) => prepareAndEnqueue(ctx),
    run: (ctx, st) => runOne(ctx, st),
  });
  const business = createBusinessGrants({
    stateDir, appId: config.appId, access, channel, client: businessClient, log, isClosed: () => closed,
  });
  const intake = collaboration && createTaskIntake({
    service: collaboration, channel, log,
    enqueueSolo: ctx => queues.schedulePreparation(ctx.scope, ctx),
  });
  const getScope = (scope) => queues.get(scope);
  async function reply(ctx, markdown) {
    await channel.send(ctx.chatId, { markdown }, ctx.sendOpts);
  }

  function runtimeDefaultModel() {
    return runtime.model || runtime.modelLabel;
  }

  function modelSourceLabel(source) {
    switch (source) {
      case 'session':
        return '当前会话单独设置';
      case 'group':
        return '跟随本群默认';
      case 'global':
        return '跟随全局默认';
      default:
        return '运行时默认';
    }
  }

  function modelChoices(chatId) {
    const list = typeof runtime.listModels === 'function' ? runtime.listModels() : [];
    const out = list.map((item) => ({ model: item.model, label: item.label || item.model }));
    const fallback = getGroupModel(store, chatId) || getGlobalModel(store) || runtimeDefaultModel();
    if (fallback && fallback !== 'default' && !out.some((item) => item.model === fallback)) {
      const defaultLabel = runtimeDefaultModel();
      out.unshift({
        model: fallback,
        label: fallback === defaultLabel ? runtime.modelLabel || fallback : fallback,
      });
    }
    return out;
  }

  function buildGroupModelCard(model) {
    return {
      schema: '2.0',
      header: {
        template: 'green',
        icon: { tag: 'standard_icon', token: 'done_outlined', color: 'green' },
        title: { tag: 'plain_text', content: '✅ 已设为本群默认' },
      },
      config: { streaming_mode: false, summary: { content: `本群默认已设为 ${model}` } },
      body: {
        elements: [
          {
            tag: 'markdown',
            content: `已把 \`${model}\` 设为本群默认模型。\n本群未单独设置过模型的会话和访客会话都会使用它；已经单独设置过模型的会话保持原设置，可在 \`/model\` 里恢复跟随默认。`,
          },
        ],
      },
    };
  }

  function buildGlobalModelCard(model) {
    return {
      schema: '2.0',
      header: {
        template: 'green',
        icon: { tag: 'standard_icon', token: 'done_outlined', color: 'green' },
        title: { tag: 'plain_text', content: '✅ 已设为全局默认' },
      },
      config: { streaming_mode: false, summary: { content: `全局默认已设为 ${model}` } },
      body: {
        elements: [
          {
            tag: 'markdown',
            content: `已把 \`${model}\` 设为全局默认模型。\n未设置本群默认的群、未单独设置模型的会话和访客会话都会使用它；已单独设置过的会话保持原设置。`,
          },
        ],
      },
    };
  }

  function buildModelDoneCard(target, model) {
    if (target === 'group') return buildGroupModelCard(model);
    if (target === 'global') return buildGlobalModelCard(model);
    return {
      schema: '2.0',
      header: {
        template: 'green',
        icon: { tag: 'standard_icon', token: 'done_outlined', color: 'green' },
        title: { tag: 'plain_text', content: '✅ 模型已切换' },
      },
      config: { streaming_mode: false, summary: { content: `已切换到 ${model}` } },
      body: {
        elements: [
          {
            tag: 'markdown',
            content: `已把当前会话模型切换为 \`${model}\`，下一条消息生效。\n需要调整本群默认 / 全局默认或恢复跟随默认时，发送 \`/model\`。`,
          },
        ],
      },
    };
  }

  function buildModelResetCard(target, state) {
    const content =
      target === 'group'
        ? `本群默认已清除，将跟随全局默认：\`${state.globalModel || state.runtimeDefault}\`。`
        : `当前会话已清除单独设置的模型，将使用：\`${state.model}\`（${modelSourceLabel(state.source)}）。`;
    return {
      schema: '2.0',
      header: {
        template: 'green',
        icon: { tag: 'standard_icon', token: 'done_outlined', color: 'green' },
        title: { tag: 'plain_text', content: '✅ 已恢复跟随默认' },
      },
      config: { streaming_mode: false, summary: { content: '已恢复跟随默认' } },
      body: { elements: [{ tag: 'markdown', content }] },
    };
  }

  function buildModelCard({ scope, chatId, isGroup: explicitGroup, view = 'menu', target = 'session' }) {
    const isGroup =
      typeof explicitGroup === 'boolean' ? explicitGroup : Boolean(scope && scope.includes(':'));
    const groupId = chatId || (scope ? scope.split(':')[0] : '');
    const state = resolveModelState(store, {
      scope,
      chatId: groupId,
      isGroup,
      runtimeDefault: runtimeDefaultModel(),
      includeSession: true,
    });
    if (view === 'pick') {
      const targetLabel = target === 'group' ? '本群默认' : target === 'global' ? '全局默认' : '当前会话';
      const hint =
        target === 'group'
          ? '只影响本群未单独设置过模型的会话和访客；不会再顺手覆盖当前话题的单独设置。'
          : target === 'global'
            ? '影响未设置本群默认的群、未单独设置模型的会话和访客。'
            : '只影响当前会话，不影响本群默认或全局默认。';
      const activeModel =
        target === 'group'
          ? state.groupModel || state.globalModel || state.runtimeDefault
          : target === 'global'
            ? state.globalModel || state.runtimeDefault
            : state.model;
      const elements = [
        { tag: 'markdown', content: `选择**${targetLabel}**使用的模型。\n${hint}` },
      ];
      for (const item of modelChoices(groupId)) {
        const active = item.model === activeModel;
        elements.push({
          tag: 'button',
          text: { tag: 'plain_text', content: `${active ? '✓ ' : ''}${item.label}` },
          type: active ? 'primary' : 'default',
          behaviors: [
            {
              type: 'callback',
              value: {
                cmd: 'lark_dsh_model',
                model: item.model,
                target,
                ...(target === 'global' ? {} : { scope }),
              },
            },
          ],
        });
      }
      elements.push({
        tag: 'button',
        text: { tag: 'plain_text', content: '← 返回模型设置' },
        type: 'default',
        behaviors: [
          {
            type: 'callback',
            value: { cmd: 'lark_dsh_model_menu', scope },
          },
        ],
      });
      return {
        schema: '2.0',
        header: {
          template: 'blue',
          icon: { tag: 'standard_icon', token: 'time_outlined', color: 'blue' },
          title: { tag: 'plain_text', content: `🧠 选择${targetLabel}模型` },
        },
        config: { streaming_mode: false, summary: { content: `选择${targetLabel}模型` } },
        body: { elements },
      };
    }
    const summaryLines = [
      `**当前会话模型**：\`${state.model}\`（${modelSourceLabel(state.source)}）`,
      ...(isGroup
        ? [`**本群默认模型**：\`${state.groupModel || '未设置（跟随全局默认）'}\``]
        : []),
      `**全局默认模型**：\`${state.globalModel || state.runtimeDefault}\``,
    ];
    const elements = [
      {
        tag: 'markdown',
        content: `${summaryLines.join('\n')}\n先选择要设置的范围，再选择模型；设置默认不会改动当前话题的单独设置。`,
      },
      {
        tag: 'button',
        text: { tag: 'plain_text', content: '选择当前会话模型' },
        type: 'primary',
        behaviors: [
          {
            type: 'callback',
            value: { cmd: 'lark_dsh_model_pick', target: 'session', scope },
          },
        ],
      },
    ];
    if (isGroup) {
      elements.push({
        tag: 'button',
        text: { tag: 'plain_text', content: '设置本群默认' },
        type: 'default',
        behaviors: [
          {
            type: 'callback',
            value: { cmd: 'lark_dsh_model_pick', target: 'group', scope },
          },
        ],
      });
    }
    elements.push({
      tag: 'button',
      text: { tag: 'plain_text', content: '设置全局默认' },
      type: 'default',
      behaviors: [
        {
          type: 'callback',
          value: { cmd: 'lark_dsh_model_pick', target: 'global', scope },
        },
      ],
    });
    if (state.sessionModel) {
      elements.push({
        tag: 'button',
        text: { tag: 'plain_text', content: '当前会话恢复跟随默认' },
        type: 'default',
        behaviors: [
          {
            type: 'callback',
            value: { cmd: 'lark_dsh_model_reset', target: 'session', scope },
          },
        ],
      });
    }
    if (isGroup && state.groupModel) {
      elements.push({
        tag: 'button',
        text: { tag: 'plain_text', content: '本群恢复跟随全局' },
        type: 'default',
        behaviors: [
          {
            type: 'callback',
            value: { cmd: 'lark_dsh_model_reset', target: 'group', scope },
          },
        ],
      });
    }
    return {
      schema: '2.0',
      header: {
        template: 'blue',
        icon: { tag: 'standard_icon', token: 'time_outlined', color: 'blue' },
        title: { tag: 'plain_text', content: '🧠 模型设置' },
      },
      config: { streaming_mode: false, summary: { content: '模型设置' } },
      body: { elements },
    };
  }

  function stopActiveRun(active) {
    if (!active || active.stopping || active.timeoutKind || active.state?.terminal) return;
    active.stopping = true;
    if (active.state) active.state.stopping = true;
    active.stop?.();
    active.updateCard?.();
  }

  async function recoverActiveRuns(snapshot) {
    if (!activeRuns) return;
    const runs = Array.isArray(snapshot) ? snapshot : activeRuns.list();
    if (runs.length === 0) return;
    log.info('清理上一轮遗留任务', { profile, count: runs.length });
    for (const run of runs) {
      if (!run?.runId) continue;
      const killed = killStaleAgentProcess(run);
      if (run.cardMessageId) {
        try {
          await channel.updateCard(
            run.cardMessageId,
            renderStaleCard({ label: run.agentLabel || 'DSH', reason: '桥重启，任务已中止' }),
          );
        } catch (err) {
          log.warn('更新遗留卡片失败', { runId: run.runId, error: errorMessage(err) });
        }
      }
      activeRuns.remove(run.runId);
      log.info('遗留任务已清理', { runId: run.runId, killed });
    }
  }

  let relay;
  const getRelay = () => {
    if (!relay) {
      relay = createRelayService({
        config,
        channel,
        access,
        relaySecret,
        rootDir,
        profile,
        log,
        onRelayTask: async (ctx) => {
          if (linearService) ctx.linear = createLinearHandle(ctx);
          enqueue(ctx);
        },
      });
    }
    return relay;
  };

  function createLinearHandle(ctx) {
    if (!linearService) return null;
    const task = String(ctx.taskText ?? ctx.msg.content ?? '').trim();
    const requesterName =
      ctx.displaySenderName || ctx.msg.senderName || (ctx.isOwner ? '本人' : '访客');
    const firstLine = task.split('\n').map((line) => line.trim()).find(Boolean) || '';
    let title = firstLine.slice(0, 80);
    if (!title) {
      title = ctx.attachments?.length ? `任务（${ctx.attachments.length} 个附件）` : '任务';
    }
    if (ctx.peer) title = `协作：${title}`;
    const lines = [
      '**来源**：飞书' + (ctx.msg.chatType === 'group' ? '群聊' : '私聊'),
      `**触发人**：${requesterName}`,
      `**Bot**：${channel.botIdentity?.name || profile || 'bot'}（profile ${profile || 'default'}）`,
      ...(ctx.peer ? [`**协作来源**：bot「${ctx.peer.fromBotName || '另一个 bot'}」的协作请求`] : []),
      ...(ctx.peer?.parentIssue
        ? [
            `**主任务**：${ctx.peer.parentIssue.identifier}${
              ctx.peer.parentIssue.url ? `（${ctx.peer.parentIssue.url}）` : ''
            }`,
          ]
        : []),
      '',
      '**任务内容**',
      task || '（无文字，只有附件）',
    ];
    const attachments = Array.isArray(ctx.attachments) ? ctx.attachments : [];
    if (attachments.length > 0) {
      lines.push('', '**附件**', ...attachments.map((item) => `- ${item.type || 'file'}：${item.name || '附件'}`));
    }
    lines.push('', `**创建时间**：${new Date().toISOString()}`);
    return linearService.createRunHandle({
      title,
      description: lines.join('\n'),
      parentIssue: ctx.peer?.parentIssue ?? null,
      kind: ctx.peer ? 'peer' : 'owner',
    });
  }

  /**
   * 内置 cron 的 prompt 动作：以本人身份把任务文本排进目标会话的执行队列，
   * 复用流式卡片与超时逻辑；每次从新会话开始，不创建 Linear issue。
   */
  async function runCronPrompt({ chatId, chatType = 'p2p', prompt, jobId, jobName, timeoutMinutes }) {
    if (closed) throw new Error('bridge 已关闭');
    if (!ownerId) throw new Error('owner 未确定，无法执行定时任务');
    const scope = `${chatId}:cron:${jobId}`;
    store.clearSession(scope);
    const senderName = jobName ? `定时任务「${jobName}」` : '定时任务';
    const msg = {
      messageId: `cron:${jobId}:${Date.now()}`,
      chatId,
      chatType: chatType === 'group' ? 'group' : 'p2p',
      content: prompt,
      senderId: ownerId,
      senderName,
      resources: [],
    };
    const ctx = {
      msg,
      scope,
      chatId,
      sendOpts: {},
      isOwner: true,
      guest: false,
      senderId: ownerId,
      senderName,
      text: prompt,
      source: 'cron',
      skipLinear: true,
      skipGroupFinishNotify: true,
      ...(Number.isFinite(timeoutMinutes) && timeoutMinutes > 0 ? { timeoutMinutes } : {}),
    };
    const done = new Promise((resolve, reject) => {
      ctx.onTaskDone = resolve;
      ctx.onTaskReject = reject;
    });
    queues.schedulePreparation(scope, ctx);
    const result = await done;
    try {
      if (result?.output) {
        appendNotice(stateDir, {
          chatId,
          jobId,
          jobName,
          text: result.output,
          sentAt: Date.now(),
        });
      }
    } catch (err) {
      log.warn('保存定时任务通报失败', { job: jobId, error: errorMessage(err) });
    }
    return result;
  }

  async function init() {
    if (!ownerId) {
      try {
        const info = await channel.getAppInfo({ lang: 'zh_cn', userIdType: 'open_id' });
        if (info?.ownerId) {
          ownerId = info.ownerId;
          ownerSource = 'app-info';
        }
      } catch (err) {
        log.warn('自动识别 owner 失败（可能需要应用信息权限），请在 config.json 设置 ownerOpenId', {
          error: errorMessage(err),
        });
      }
    }
    if (ownerId) {
      log.info('访问控制：本人全量读写；已开启群的访客只读且访问数据需本人授权', {
        owner: maskId(ownerId),
        source: ownerSource,
      });
    } else {
      log.warn('ownerOpenId 未确定：收到的消息只会记录发送者 open_id，不会执行');
    }

    channel.on({
      message: handleMessage,
      cardAction: async (evt) => {
        try {
          const value = evt?.action?.value;
          if (!value) return;
          if (value.cmd === 'business_transition') return business.action(evt);
          if (value.cmd === 'collab_access' || value.cmd === 'collab_task' || value.cmd === 'collab_progress') {
            if (!intake || closed || !ownerId || evt.operator?.openId !== ownerId) {
              return { toast: { type: 'error', content: '请由发起人在原卡片上操作' } };
            }
            if (value.cmd === 'collab_access') return await collaboration.delegation.action(evt);
            return await intake.action(evt);
          }
          if (value.cmd === 'lark_dsh_stop') {
            const run = stopRuns.get(String(value.id || ''));
            if (!run) return { toast: { type: 'info', content: '任务已结束' } };
            if (!canStopRun(run, evt.operator?.openId, ownerId)) {
              return { toast: { type: 'error', content: '只有本人或任务发起人可以停止' } };
            }
            run.requestStop?.();
            log.info('卡片按钮请求停止', { scope: run.scope, role: run.role });
            return { toast: { type: 'success', content: '正在停止…' } };
          }
          if (
            value.cmd === 'lark_dsh_model' ||
            value.cmd === 'lark_dsh_model_pick' ||
            value.cmd === 'lark_dsh_model_menu' ||
            value.cmd === 'lark_dsh_model_reset'
          ) {
            if (evt.operator?.openId !== ownerId) {
              return { toast: { type: 'error', content: '只有本人可以切换模型' } };
            }
            const scope = String(value.scope || '');
            const matchesChat = scope === evt.chatId || scope.startsWith(`${evt.chatId}:`);
            const modelTarget =
              value.cmd === 'lark_dsh_model'
                ? ['session', 'group', 'global'].includes(value.target)
                  ? value.target
                  : value.global
                    ? 'global'
                    : value.group
                      ? 'group'
                      : 'session'
                : undefined;
            const updateCard = (card) => {
              // 不 await：回调响应必须尽快回给飞书，否则客户端按钮会卡在加载态。
              void channel.updateCard(evt.messageId, card).catch((err) => {
                log.warn('更新模型卡片失败', { error: errorMessage(err) });
              });
            };
            if (value.cmd === 'lark_dsh_model_pick' || value.cmd === 'lark_dsh_model_menu') {
              if (!matchesChat) {
                return { toast: { type: 'error', content: '会话不匹配，请重新发 /model' } };
              }
              const isGroup = scope.includes(':');
              if (value.cmd === 'lark_dsh_model_menu') {
                const card = buildModelCard({ scope, chatId: evt.chatId, isGroup, view: 'menu' });
                updateCard(card);
                return { toast: { type: 'info', content: '模型设置' }, card: { type: 'raw', data: card } };
              }
              const target = ['session', 'group', 'global'].includes(value.target)
                ? value.target
                : 'session';
              const card = buildModelCard({
                scope,
                chatId: evt.chatId,
                isGroup,
                view: 'pick',
                target,
              });
              updateCard(card);
              return { toast: { type: 'info', content: '请选择模型' }, card: { type: 'raw', data: card } };
            }
            if (!(value.cmd === 'lark_dsh_model' && modelTarget === 'global') && !matchesChat) {
              return { toast: { type: 'error', content: '会话不匹配，请重新发 /model' } };
            }
            const isGroupScope = scope.includes(':');
            if (value.cmd === 'lark_dsh_model_reset') {
              if (value.target === 'group') {
                store.patch(groupModelScope(evt.chatId), { model: null });
                log.info('恢复本群默认跟随全局', { chatId: evt.chatId });
                const state = resolveModelState(store, {
                  scope,
                  chatId: evt.chatId,
                  isGroup: isGroupScope,
                  runtimeDefault: runtimeDefaultModel(),
                });
                const doneCard = buildModelResetCard('group', state);
                updateCard(doneCard);
                return {
                  toast: { type: 'success', content: '本群已恢复跟随全局默认' },
                  card: { type: 'raw', data: doneCard },
                };
              }
              store.patch(scope, { model: null });
              log.info('恢复当前会话模型跟随默认', { scope });
              const state = resolveModelState(store, {
                scope,
                chatId: evt.chatId,
                isGroup: isGroupScope,
                runtimeDefault: runtimeDefaultModel(),
              });
              const doneCard = buildModelResetCard('session', state);
              updateCard(doneCard);
              return {
                toast: { type: 'success', content: `已恢复跟随默认：${state.model}` },
                card: { type: 'raw', data: doneCard },
              };
            }
            const model = String(value.model || '');
            const target = modelTarget;
            if (target !== 'global' && !matchesChat) {
              return { toast: { type: 'error', content: '会话不匹配，请重新发 /model' } };
            }
            if (target === 'group' && !scope) {
              return { toast: { type: 'error', content: '缺少会话信息，请重新发 /model' } };
            }
            const choice = modelChoices(evt.chatId).find((item) => item.model === model);
            if (!choice) return { toast: { type: 'error', content: '未知模型' } };
            if (target === 'global') {
              store.patch(GLOBAL_MODEL_SCOPE, { model });
              const doneCard = buildGlobalModelCard(model);
              updateCard(doneCard);
              log.info('切换全局默认模型', { model });
              return {
                toast: { type: 'success', content: `已设为全局默认：${choice.label}` },
                card: { type: 'raw', data: doneCard },
              };
            }
            if (target === 'group') {
              store.patch(groupModelScope(evt.chatId), { model });
              const doneCard = buildGroupModelCard(model);
              updateCard(doneCard);
              log.info('切换本群默认模型', { chatId: evt.chatId, model });
              return {
                toast: { type: 'success', content: `已设为本群默认：${choice.label}` },
                card: { type: 'raw', data: doneCard },
              };
            }
            store.patch(scope, { model });
            const doneCard = buildModelDoneCard('session', model);
            updateCard(doneCard);
            log.info('切换模型', { scope, model });
            return {
              toast: { type: 'success', content: `已切换到 ${choice.label}` },
              card: { type: 'raw', data: doneCard },
            };
          }
          if (value.cmd !== 'lark_dsh_approval') return;
          const res = approvals.decide(
            String(value.id || ''),
            String(value.decision || ''),
            evt.operator?.openId,
          );
          return { toast: { type: res.ok ? 'success' : 'error', content: res.message } };
        } catch (err) {
          log.error('处理授权卡回调失败', { error: errorMessage(err) });
          return { toast: { type: 'error', content: '处理失败' } };
        }
      },
      reject: (evt) => log.debug('消息被 SDK 策略忽略', { reason: evt.reason, chatId: evt.chatId }),
      error: (err) => log.warn('飞书 SDK 错误', { error: errorMessage(err) }),
      reconnecting: () => log.warn('飞书 WS 重连中'),
      reconnected: () => log.info('飞书 WS 已重连'),
    });
  }

  async function handleMessage(msg) {
    if (closed) return;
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
      // 只在本人直接发来的群消息入口记录，不能从引用、定时任务或协作任务推断授权。
      if (isOwner && msg.chatType === 'group' && msg.messageId) {
        ctx.directAttachmentRequest = text;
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
  }

  const handleCommand = createCommandHandler({
    config,
    runtime,
    store,
    access,
    approvals,
    channel,
    cron,
    linearService,
    collaboration,
    profile,
    timeoutCfg,
    getScope,
    reply,
    log,
    getOwnerId: () => ownerId,
    modelChoices,
    buildModelCard,
    stopActiveRun,
    cancelPending: queues.cancelPending,
  });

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

  async function prepareAndEnqueue(ctx) {
    const text = ctx.text ?? '';
    let attachments = { dir: null, files: [], errors: [] };
    if (ctx.msg.resources?.length > 0) {
      if (mediaRootDir) {
        try {
          attachments = await downloadInboundAttachments({
            channel,
            msg: ctx.msg,
            scope: ctx.scope,
            mediaRoot: mediaRootDir,
            limits: config.attachments,
            log,
          });
        } catch (err) {
          log.warn('附件下载异常', { scope: ctx.scope, error: errorMessage(err) });
          attachments.errors.push(`附件处理失败：${errorMessage(err)}`);
        }
      } else {
        attachments.errors.push('未配置附件目录');
      }
    }
    ctx.attachments = attachments.files;
    ctx.attachmentDir = attachments.dir;
    ctx.attachmentErrors = attachments.errors;
    if (ctx.cancelRequested || closed) return;

    if (!text && attachments.files.length === 0) {
      if (ctx.msg.resources?.length > 0) {
        await reply(
          ctx,
          `⚠️ 附件处理失败：${attachments.errors.join('；') || '没有可读取的附件'}`,
        );
      } else {
        await reply(ctx, '在的～直接说你要做什么，或者发 `/help` 看命令。');
      }
      return;
    }
    if (attachments.errors.length > 0) {
      try {
        await reply(ctx, `⚠️ 部分附件未处理：${attachments.errors.slice(0, 3).join('；')}`);
      } catch {
        // 提示失败不影响任务入队。
      }
    }

    if (!ctx.noRelay && ctx.isOwner && ctx.msg.chatType === 'group' && relaySecret && config.relay?.enabled !== false) {
      try {
        ctx.peers = await getRelay().listPeersForChat(ctx.chatId);
      } catch (err) {
        log.warn('获取群内可协作 bot 失败', { chatId: ctx.chatId, error: errorMessage(err) });
        ctx.peers = [];
      }
    }
    if (ctx.cancelRequested || closed) return;
    if (ctx.isOwner && linearService && !ctx.skipLinear) {
      ctx.linear = createLinearHandle(ctx);
    }
    if (ctx.cancelRequested || closed) {
      ctx.linear?.cancel?.('排队中被停止');
      return;
    }

    log.info(ctx.isOwner ? '开始处理消息' : '开始处理访客消息', {
      scope: ctx.scope,
      textLen: text.length,
      resources: attachments.files.length,
      sender: maskId(ctx.senderId),
    });
    enqueue(ctx);
  }

  function enqueue(ctx) {
    queues.enqueue(ctx);
  }

  async function runOne(ctx, st) {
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
    const pluginContext = ctx.namingOnly ? null : buildPluginRunContext(ctx);
    const taskGroup = pluginContext && pluginRegistry?.taskConfigured?.(ctx.chatId);
    const intent = taskGroup ? taskIntent(pluginContext.text, saved.taskOnly) : null;
    ctx.taskOnly = Boolean(intent || ctx.namingOnly);
    const resumeSession =
      !ctx.namingOnly && Boolean(saved.taskOnly) === ctx.taskOnly && (saved.agentType || 'dsh') === runtime.type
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
      agentLabel: ctx.namingOnly ? '项目命名' : ctx.taskOnly ? '任务助手' : runtime.label,
      taskOnly: ctx.taskOnly,
    });
    const active = { stopping: false, stop: null, state, updateCard: null, timeoutKind: null };
    st.active = active;
    if (intent === 'summary') {
      state.pricing = null;
      state.model = null;
    } else if (pricingSnapshot) {
      state.priceForModel = await pricingSnapshot();
      state.pricing = state.priceForModel(state.model);
    } else if (runModel && runModel !== (runtime.model || runtime.modelLabel)) {
      state.pricing = null;
    }
    state.subtitle = await subtitleFor(ctx);
    if (active.stopping || closed) {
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
    let pluginTools = [];
    const acceptPluginTools = (list) => {
      if (!Array.isArray(list) || list.length === 0) return [];
      try {
        const serialized = JSON.stringify(list);
        if (
          typeof serialized !== 'string' ||
          Buffer.byteLength(serialized, 'utf8') > MAX_PLUGIN_TOOL_BYTES
        ) {
          return [];
        }
        const filtered = parsePluginTools(serialized);
        if (filtered.length === 0) return [];
        const safeSerialized = JSON.stringify(filtered);
        if (
          typeof safeSerialized === 'string' &&
          Buffer.byteLength(safeSerialized, 'utf8') <= MAX_PLUGIN_TOOL_BYTES
        ) {
          return JSON.parse(safeSerialized);
        }
      } catch {
        return [];
      }
      return [];
    };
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
    if (taskGroup && !ctx.taskOnly) {
      pluginTools = pluginTools.filter(({ name }) => !TASK_TOOLS.has(name));
    } else if (ctx.taskOnly) {
      const names = ctx.guest ? ['task_assigned_query', 'task_assigned_update']
        : ['task_create', 'task_query', 'task_update', 'task_confirm_delete'];
      pluginTools = pluginTools.filter(({ name }) => intent === 'summary' ? name === 'task_summary' : names.includes(name));
    }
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
      startedAt: state.startedAt,
      directAttachmentRequest: ctx.directAttachmentRequest,
      requestText: (ctx.taskText ?? ctx.msg.content ?? '').trim().slice(0, 20000),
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
        const scopeState = getScope(ctx.scope);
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
            if (!ctx.namingOnly && ctx.taskOnly && (intent === 'summary' || !pluginTools.length)) {
              return startSummary({ runCtx, pluginRegistry, onEvent });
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
  }

  function shutdown() {
    closed = true;
    for (const st of queues.states()) {
      queues.cancelPending(st);
      stopActiveRun(st.active);
    }
  }

  return {
    init,
    shutdown,
    getOwnerId: () => ownerId,
    recoverActiveRuns,
    registerRelayPeer: () => getRelay().registerRelayPeer(),
    runCronPrompt,
  };
}
