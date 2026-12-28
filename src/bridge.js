import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { log, errorMessage } from './log.js';
import { createBusinessGrants } from './business-grants.js';
import { appendNotice } from './notices.js';
import { createTaskIntake } from './collaboration/intake.js';
import { buildTaskPrompt } from './prompt.js';
import { legacyDshRuntime } from './agent-runtime.js';
import { createTaskRunner } from './tasks/runner.js';
import { createTaskQueueManager } from './tasks/queue.js';
import { createCommandHandler } from './commands/index.js';
import { canStopRun } from './routing.js';
import { renderStaleCard } from './card.js';
import { normalizeTimeouts } from './timeouts.js';
import { downloadInboundAttachments } from './media.js';
import { createRelayService } from './relay/service.js';
import { createModelMenu } from './bridge/model-menu.js';
import { createMessageHandler, maskId } from './bridge/message.js';
import { createRunHandler } from './bridge/lifecycle.js';

export { groupFinishText, shouldNotifyGroup, sendGroupFinishNotification } from './bridge/lifecycle.js';
export { buildTaskPrompt };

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
  const stopRuns = new Map();
  const linearService = linear?.enabled ? linear : null;
  const timeoutCfg = normalizeTimeouts(timeouts ?? config.timeouts);
  const runtime = agent ?? (dsh ? legacyDshRuntime(dsh, config) : null);
  if (!runtime?.runTask) throw new Error('createBridge 缺少 agent runtime');
  const taskRunner = createTaskRunner({ runtime, store, log });
  let ownerId = config.ownerOpenId;
  let ownerSource = ownerId ? 'config' : 'unknown';
  let closed = false;

  const getOwnerId = () => ownerId;
  const isClosed = () => closed;
  const queues = createTaskQueueManager({
    log,
    isClosed,
    prepare: (ctx) => prepareAndEnqueue(ctx),
    run: (ctx, st) => runOne(ctx, st),
  });
  const business = createBusinessGrants({
    stateDir, appId: config.appId, access, channel, client: businessClient, log, isClosed,
  });
  const intake = collaboration && createTaskIntake({
    service: collaboration, channel, log,
    enqueueSolo: ctx => queues.schedulePreparation(ctx.scope, ctx),
  });
  const getScope = (scope) => queues.get(scope);
  async function reply(ctx, markdown) {
    await channel.send(ctx.chatId, { markdown }, ctx.sendOpts);
  }

  const { runtimeDefaultModel, modelChoices, buildModelCard, handleModelAction } =
    createModelMenu({ runtime, store, channel });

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
            return handleModelAction(evt, value, ownerId);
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
    getOwnerId,
    modelChoices,
    buildModelCard,
    stopActiveRun,
    cancelPending: queues.cancelPending,
  });

  const handleMessage = createMessageHandler({
    getOwnerId, isClosed, getRelay, access, business, queues, channel, handleCommand, config, intake, reply,
  });
  const runOne = createRunHandler({
    config, channel, store, business, runtime, taskRunner, access, approvals, guardUrl, pricing,
    pricingSnapshot, activeRuns, profile, pluginRegistry, timeoutCfg, stopRuns, queues, getRelay,
    runtimeDefaultModel, stopActiveRun, reply, isClosed,
  });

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
    getOwnerId,
    recoverActiveRuns,
    registerRelayPeer: () => getRelay().registerRelayPeer(),
    runCronPrompt,
  };
}
