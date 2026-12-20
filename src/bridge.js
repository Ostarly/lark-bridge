import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { log, errorMessage } from './log.js';
import { legacyDshRuntime } from './agent-runtime.js';
import { buildTaskResult } from './tasks/result.js';
import { createTaskRunner } from './tasks/runner.js';
import { createCommandHandler } from './commands/index.js';
import { buildScope, buildSendOpts, canStopRun, isBotSender } from './routing.js';
import {
  CARD_TEXT_LIMIT,
  applyDshEvent,
  applyExit,
  applyTimeout,
  createRunState,
  renderCard,
  renderStaleCard,
} from './card.js';
import { checkTimeout, normalizeTimeouts, timeoutMs, timeoutText } from './timeouts.js';
import { downloadInboundAttachments, formatBytes } from './media.js';
import { createRelayService, normalizeIssueRef } from './relay/service.js';

const BRIDGE_BIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'bin');
const BRIDGE_CLI = join(BRIDGE_BIN_DIR, 'lark-bridge');

function maskId(id) {
  if (!id) return '?';
  return id.length > 10 ? `${id.slice(0, 6)}…${id.slice(-4)}` : id;
}

export function buildTaskPrompt(ctx, { cwd, agentCwd } = {}) {
  const now = new Date().toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour12: false,
  });
  return [
    '<bridge_context>',
    '你在通过飞书（Lark）与用户对话，回复会以飞书卡片展示（支持 Markdown）。',
    ...(ctx.guest
      ? [
          '当前是「访客只读」模式：你只能读取，不能修改任何文件，也不能调用写工具。',
          '读取本地文件/搜索本地内容会被拦截并向本人请求授权；禁止使用 bash/shell。',
          '读取飞书文档请用桥提供的 feishu_read_doc 工具（访客自己消息里发出的文档链接、已对本群开放的文档免授权，其它私有文档需本人授权）；搜索本人飞书消息请用 feishu_search_messages 工具（需本人授权）。',
          ...(agentCwd && agentCwd !== cwd
            ? [
                `当前 agent 进程运行在隔离目录 ${agentCwd}（避免自动加载本人项目配置）；读取本人工作目录中的文件请用绝对路径，并会经过授权。`,
              ]
            : []),
        ]
      : []),
    `会话：${ctx.scope}`,
    `用户：${ctx.displaySenderName || ctx.msg.senderName || '用户'}`,
    `工作目录：${cwd}`,
    `时间：${now}`,
    '</bridge_context>',
    '',
    ...(ctx.attachments?.length
      ? [
          '<attachments>',
          '用户随消息发送了以下附件，已下载到本机；图片可用当前 agent 的图片读取工具（DSH read_image / Claude Read）查看，文件可用 read / read_file 读取：',
          ...ctx.attachments.map(
            (item) =>
              `- ${item.type || 'file'}：${item.path}（${item.name || '附件'}，${formatBytes(item.size)}）`,
          ),
          '</attachments>',
          '',
        ]
      : []),
    ...(ctx.peer
      ? [
          '<relay_context>',
          `这是来自 bot「${ctx.peer.fromBotName || '另一个 bot'}」的协作请求；原始请求人是 ${ctx.originalRequester?.name || '本人'}。`,
          '你的最终回答会回传给请求方 bot；请直接给出结果，不要重复请求内容。',
          '</relay_context>',
          '',
        ]
      : []),
    ...(ctx.peers?.length
      ? [
          '<peers>',
          '本群可协作的其它 bot（仅本人发起的任务可以请求它们协助）：',
          ...ctx.peers.map((item) => `- ${item.name}`),
          '需要协作时调用 ask_peer 工具（asks: [{ peer, message }]，可一次传多个并行等待），或在 shell 运行：',
          `  ${BRIDGE_CLI} relay ask --to <名字> --message "任务"`,
          '每个 message 要简短（约 1500 字以内）；不要请求不在这个列表里的 bot。',
          '</peers>',
          '',
        ]
      : []),
    ...(ctx.isOwner
      ? [
          '<bridge_tools>',
          '如需把生成的图片/文件发回当前聊天（群聊会发在当前话题），调用 send_attachment 工具（若可用），或在 shell 运行：',
          `  ${BRIDGE_CLI} send --image <绝对路径> --file <绝对路径> [--caption "说明"]`,
          '多个文件重复 --image/--file；路径必须为本机已存在文件。',
          '</bridge_tools>',
          '',
        ]
      : []),
    ((ctx.taskText ?? ctx.msg.content) ?? '').trim(),
  ].join('\n');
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
  activeRuns,
  timeouts,
  profile,
  stateDir,
  relaySecret,
  rootDir,
  linear,
  cron,
}) {
  const scopeStates = new Map();
  const mediaRootDir = stateDir ? join(stateDir, 'media') : null;
  const chatNameCache = new Map();
  const stopRuns = new Map();
  const linearService = linear?.enabled ? linear : null;
  const timeoutCfg = normalizeTimeouts(timeouts ?? config.timeouts);
  const { idleMs, maxTurnMs } = timeoutMs(timeoutCfg);
  const runtime = agent ?? (dsh ? legacyDshRuntime(dsh, config) : null);
  if (!runtime?.runTask) throw new Error('createBridge 缺少 agent runtime');
  const taskRunner = createTaskRunner({ runtime, store, log });
  let ownerId = config.ownerOpenId;
  let ownerSource = ownerId ? 'config' : 'unknown';
  let closed = false;

  const getScope = (scope) => {
    let st = scopeStates.get(scope);
    if (!st) {
      st = {
        scope,
        queue: [],
        running: false,
        active: null,
        prepQueue: [],
        prepChain: Promise.resolve(),
      };
      scopeStates.set(scope, st);
    }
    return st;
  };

  async function reply(ctx, markdown) {
    await channel.send(ctx.chatId, { markdown }, ctx.sendOpts);
  }

  function modelChoices() {
    const list = typeof runtime.listModels === 'function' ? runtime.listModels() : [];
    const out = list.map((item) => ({ model: item.model, label: item.label || item.model }));
    if (runtime.modelLabel && runtime.modelLabel !== 'default' && !out.some((item) => item.model === runtime.modelLabel)) {
      out.unshift({ model: runtime.modelLabel, label: runtime.modelLabel });
    }
    return out;
  }

  function buildModelCard({ scope, currentModel, settled = false }) {
    const current = currentModel || runtime.modelLabel;
    if (settled) {
      return {
        schema: '2.0',
        header: {
          template: 'green',
          icon: { tag: 'standard_icon', token: 'done_outlined', color: 'green' },
          title: { tag: 'plain_text', content: '✅ 模型已切换' },
        },
        config: { streaming_mode: false, summary: { content: `已切换到 ${current}` } },
        body: {
          elements: [
            {
              tag: 'markdown',
              content: `已切换到 \`${current}\`，下一条消息生效。\n需要再切换时发送 \`/model\`。`,
            },
          ],
        },
      };
    }
    const elements = [
      {
        tag: 'markdown',
        content: `**当前模型**：\`${current}\`\n点下面按钮切换，只对当前会话生效。`,
      },
    ];
    for (const item of modelChoices()) {
      const active = item.model === current;
      elements.push({
        tag: 'button',
        text: { tag: 'plain_text', content: `${active ? '✓ ' : ''}${item.label}` },
        type: active ? 'primary' : 'default',
        behaviors: [
          { type: 'callback', value: { cmd: 'lark_dsh_model', model: item.model, scope } },
        ],
      });
    }
    return {
      schema: '2.0',
      header: {
        template: 'blue',
        icon: { tag: 'standard_icon', token: 'time_outlined', color: 'blue' },
        title: { tag: 'plain_text', content: '🧠 切换模型' },
      },
      config: { streaming_mode: false, summary: { content: '切换模型' } },
      body: { elements },
    };
  }

  function stopActiveRun(active) {
    if (!active) return;
    active.stopping = true;
    if (active.state) active.state.stopping = true;
    active.stop?.();
    active.updateCard?.();
  }

  function cancelQueuedLinear(st) {
    for (const queued of st?.queue ?? []) {
      try {
        queued.linear?.cancel?.('排队中被停止');
      } catch {
        // 排队任务的 Linear 取消失败不影响 /stop。
      }
    }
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
      ctx.cronResolve = resolve;
      ctx.cronReject = reject;
    });
    schedulePreparation(getScope(scope), ctx);
    return done;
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
      message: (msg) => {
        void handleMessage(msg);
      },
      cardAction: async (evt) => {
        try {
          const value = evt?.action?.value;
          if (!value) return;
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
          if (value.cmd === 'lark_dsh_model') {
            if (evt.operator?.openId !== ownerId) {
              return { toast: { type: 'error', content: '只有本人可以切换模型' } };
            }
            const model = String(value.model || '');
            const scope = String(value.scope || '');
            if (scope !== evt.chatId && !scope.startsWith(`${evt.chatId}:`)) {
              return { toast: { type: 'error', content: '会话不匹配，请重新发 /model' } };
            }
            const choice = modelChoices().find((item) => item.model === model);
            if (!choice) return { toast: { type: 'error', content: '未知模型' } };
            store.patch(scope, { model });
            const doneCard = buildModelCard({ scope, currentModel: model, settled: true });
            // 不 await：回调响应必须尽快回给飞书，否则客户端按钮会卡在加载态。
            void channel.updateCard(evt.messageId, doneCard).catch((err) => {
              log.warn('更新模型卡片失败', { error: errorMessage(err) });
            });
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
      const text = (msg.content ?? '').trim();
      ctx.text = text;

      if (text.startsWith('/') && (await handleCommand(ctx, text))) return;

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
      schedulePreparation(getScope(ctx.scope), ctx);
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
    profile,
    timeoutCfg,
    getScope,
    reply,
    log,
    getOwnerId: () => ownerId,
    modelChoices,
    buildModelCard,
    stopActiveRun,
    cancelQueuedLinear,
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

    if (ctx.isOwner && ctx.msg.chatType === 'group' && relaySecret && config.relay?.enabled !== false) {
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

  function schedulePreparation(st, ctx) {
    ctx.cancelRequested = false;
    st.prepQueue.push(ctx);
    const task = async () => {
      try {
        if (ctx.cancelRequested || closed) return;
        await prepareAndEnqueue(ctx);
      } catch (err) {
        log.error('准备消息失败', { scope: ctx.scope, error: errorMessage(err) });
      } finally {
        st.prepQueue = st.prepQueue.filter((item) => item !== ctx);
        if (!ctx.enqueued) ctx.cronReject?.(new Error('定时任务未进入执行队列'));
      }
    };
    st.prepChain = st.prepChain.then(task);
  }

  function enqueue(ctx) {
    ctx.enqueued = true;
    const st = getScope(ctx.scope);
    st.queue.push(ctx);
    if (!st.running) {
      st.running = true;
      void drain(st);
    }
  }

  async function drain(st) {
    try {
      while (st.queue.length > 0 && !closed) {
        const ctx = st.queue.shift();
        if (ctx) {
          let taskResult;
          try {
            taskResult = await runOne(ctx, st);
          } catch (err) {
            log.error('任务执行异常', { scope: ctx.scope, error: errorMessage(err) });
            taskResult = buildTaskResult({
              state: { terminal: 'error', startedAt: Date.now(), finishedAt: Date.now() },
              taskId: ctx.cronTaskId ?? ctx.msg?.messageId,
              source: ctx.source ?? 'chat',
              error: errorMessage(err),
            });
          } finally {
            ctx.cronResolve?.(taskResult);
          }
        }
      }
    } catch (err) {
      log.error('队列处理异常', { scope: st.scope, error: errorMessage(err) });
    } finally {
      st.active = null;
      st.running = false;
      if (st.queue.length > 0 && !closed) {
        st.running = true;
        void drain(st);
      }
    }
  }

  async function runOne(ctx, st) {
    const effectiveTimeoutCfg = ctx.timeoutMinutes
      ? { ...timeoutCfg, maxTurnMinutes: ctx.timeoutMinutes }
      : timeoutCfg;
    const effectiveTimeoutMs = timeoutMs(effectiveTimeoutCfg);
    const notificationErrors = [];
    let runError = null;
    const saved = store.get(ctx.scope) ?? {};
    const cwd = saved.cwd || config.workspace;
    const resumeSession =
      saved.sessionId && (saved.agentType || 'dsh') === runtime.type ? saved.sessionId : undefined;
    const agentCwd = ctx.guest && runtime.guestCwd ? runtime.guestCwd : cwd;
    const scopeModel = ctx.isOwner && typeof saved.model === 'string' && saved.model ? saved.model : undefined;
    const subtitle = await subtitleFor(ctx);
    const stopId = randomBytes(8).toString('hex');
    const state = createRunState({
      cwd,
      model: scopeModel || runtime.modelLabel,
      subtitle,
      guest: ctx.guest,
      peer: Boolean(ctx.peer),
      pricing,
      stopId,
      agentLabel: runtime.label,
    });
    const active = { stopping: false, stop: null, state, updateCard: null, timeoutKind: null };
    st.active = active;
    let followUp = null;
    let lastActivityAt = Date.now();
    const triggerTimeout = (kind) => {
      if (state.terminal) return;
      applyTimeout(state, { kind, text: timeoutText(kind, effectiveTimeoutCfg) });
      active.timeoutKind = kind;
      active.stop?.();
      active.updateCard?.();
    };
    const token = randomBytes(16).toString('hex');
    const runCtx = {
      token,
      stopId,
      role: ctx.isOwner ? 'owner' : 'guest',
      scope: ctx.scope,
      chatId: ctx.chatId,
      threadId: ctx.msg.threadId,
      guest: { openId: ctx.senderId, name: ctx.senderName || '' },
      groupName: subtitle,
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
      requestText: (ctx.taskText ?? ctx.msg.content ?? '').trim().slice(0, 20000),
      roundAllowed: new Set(),
      updateCard: null,
      requestStop: () => {
        const scopeState = getScope(ctx.scope);
        cancelQueuedLinear(scopeState);
        scopeState.queue.length = 0;
        stopActiveRun(active);
      },
      onPendingChange: (pending) => {
        state.approvalPending = pending;
        if (!pending) lastActivityAt = Date.now();
        runCtx.updateCard?.();
      },
      onPeerPendingChange: () => {
        const names = [...new Set(runCtx.peerWaiters.values())];
        state.peerPending = names.length > 0 ? names : null;
        if (names.length === 0) lastActivityAt = Date.now();
        runCtx.updateCard?.();
      },
    };
    runCtx.relayAsk = (asks, timeoutSec) => getRelay().askPeers(runCtx, asks, timeoutSec);
    runCtx.listPeers = () => getRelay().listPeersForChat(runCtx.chatId);
    approvals.registerRun(token, runCtx);
    stopRuns.set(stopId, runCtx);
    activeRuns?.add({
      runId: stopId,
      pid: null,
      cmdHint: null,
      chatId: ctx.chatId,
      cardMessageId: null,
      startedAt: state.startedAt,
      agentLabel: runtime.label,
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

    try {
      await channel.stream(
        ctx.chatId,
        {
          card: {
            initial: renderCard(state),
            producer: async (ctrl) => {
              const update = () => {
                ctrl.update(renderCard(state)).catch((err) => {
                  log.warn('卡片更新失败', { error: errorMessage(err) });
                });
              };
              runCtx.updateCard = update;
              active.updateCard = update;
              activeRuns?.update(stopId, { cardMessageId: ctrl.messageId });
              // 顶部计时每秒刷新一次；同时做空闲/整轮超时检查。
              const timer = setInterval(() => {
                if (state.terminal) return;
                const kind = checkTimeout({
                  now: Date.now(),
                  startedAt: state.startedAt,
                  lastActivityAt,
                  approvalPending: Boolean(state.approvalPending),
                  peerPending: Boolean(state.peerPending),
                  stopping: active.stopping,
                  timeoutKind: active.timeoutKind,
                  idleMs: effectiveTimeoutMs.idleMs,
                  maxTurnMs: effectiveTimeoutMs.maxTurnMs,
                });
                if (kind) triggerTimeout(kind);
                if (!state.terminal) update();
              }, 1000);

              let exit;
              try {
                const run = taskRunner.startTask({
                  ctx,
                  cwd,
                  agentCwd: agentCwd !== cwd ? agentCwd : undefined,
                  sessionId: resumeSession,
                  role: runCtx.role,
                  model: scopeModel,
                  permissionMode: ctx.isOwner ? config.permissionMode : 'read-only',
                  approvalPolicy: ctx.isOwner ? undefined : 'never',
                  guardUrl,
                  token,
                  profile,
                  task: buildTaskPrompt(ctx, {
                    cwd,
                    agentCwd: agentCwd !== cwd ? agentCwd : undefined,
                  }),
                  onEvent: (evt) => {
                    lastActivityAt = Date.now();
                    applyDshEvent(state, evt);
                    update();
                  },
                });
                active.stop = () => run.stop();
                if (run.pid) {
                  activeRuns?.update(stopId, {
                    pid: run.pid,
                    cmdHint: runtime.cmdHint,
                  });
                }
                if (active.stopping || active.timeoutKind) run.stop();
                exit = await run.done;
              } finally {
                clearInterval(timer);
              }
              applyExit(state, exit, {
                stopping: active.stopping,
                timeoutKind: active.timeoutKind,
                label: runtime.label,
              });
              if (
                typeof exit.code === 'number' &&
                exit.code !== 0 &&
                !active.stopping &&
                !active.timeoutKind
              ) {
                log.warn(`${runtime.type} 非零退出`, {
                  scope: ctx.scope,
                  code: exit.code,
                  stderr: String(exit.stderrTail || '').slice(-500),
                });
              }
              await ctrl.update(renderCard(state)).catch((err) => {
                log.warn('卡片最终更新失败', { error: errorMessage(err) });
              });
              runCtx.updateCard = null;
              active.updateCard = null;
              if (state.terminal === 'done' && state.finalText.length > CARD_TEXT_LIMIT) {
                followUp = state.finalText;
              }
            },
          },
        },
        ctx.sendOpts,
      );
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
      stopRuns.delete(stopId);
      activeRuns?.remove(stopId);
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

    if (followUp) {
      try {
        await channel.send(ctx.chatId, { markdown: followUp }, ctx.sendOpts);
      } catch (err) {
        log.warn('发送完整回复失败', { error: errorMessage(err) });
        notificationErrors.push(`发送完整回复失败：${errorMessage(err)}`);
      }
    }

    if (
      ctx.msg.chatType === 'group' &&
      !ctx.peer &&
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
    for (const st of scopeStates.values()) {
      cancelQueuedLinear(st);
      st.queue.length = 0;
      st.active?.stop?.();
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
