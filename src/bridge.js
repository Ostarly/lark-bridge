import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { log, errorMessage } from './log.js';
import { appendNotice } from './notices.js';
import { legacyDshRuntime } from './agent-runtime.js';
import { buildTaskResult } from './tasks/result.js';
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
} from './sessions.js';
import { buildScope, buildSendOpts, canStopRun, isBotSender } from './routing.js';
import {
  CARD_TEXT_LIMIT,
  createRunState,
  renderCard,
  renderStaleCard,
} from './card.js';
import { normalizeTimeouts } from './timeouts.js';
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
  const chatId = ctx.chatId || String(ctx.scope || '').split(':')[0];
  const isGroupChat = ctx.msg?.chatType === 'group';
  return [
    '<bridge_context>',
    '你在通过飞书（Lark）与用户对话，回复会以飞书卡片展示（支持 Markdown）。',
    ...(ctx.guest
      ? [
          '当前是「访客只读」模式：不能修改本机文件，也不能调用写本机的工具。',
          '读取本地文件/搜索本地内容请优先用桥提供的 read_file / glob / grep 工具：工作区内普通文件会自动放行；敏感文件、工作区外路径或原生 Glob/Grep 搜索仍需本人授权。禁止使用 bash/shell。',
          '读取飞书文档请用桥提供的 feishu_read_doc 工具（访客自己消息里发出的文档链接、已对本群开放的文档免授权，其它私有文档需本人授权）；搜索本人飞书消息请用 feishu_search_messages 工具（会自动脱敏并做出口审计，命中敏感内容才需本人授权）。',
          '访客发飞书云文档让你审核时，审核完先问访客是否需要帮忙修改；需要就直接用 feishu_update_doc 工具改（访客自己发来或已对本群开放的文档免授权，其它文档需本人授权），不要把修改文案甩回去让访客自己改；图片、增删块等工具改不了的改动，直接说明改不了。',
          ...(agentCwd && agentCwd !== cwd
            ? [
                `当前 agent 进程运行在隔离目录 ${agentCwd}（避免自动加载本人项目配置）；读取本人工作目录中的文件请用绝对路径（桥的 read_file / glob / grep 会自动解析并放行工作区内普通文件）。`,
              ]
            : []),
        ]
      : []),
    `会话：${ctx.scope}`,
    `用户：${ctx.displaySenderName || ctx.msg.senderName || '用户'}`,
    `工作目录：${cwd}`,
    `时间：${now}`,
    ...(isGroupChat
      ? [
          `聊天类型：飞书群聊（chatId=${chatId}）`,
          ...(ctx.isOwner
            ? [
                '当前消息已由桥校验为本人（owner）发出；不存在“缺少 sender_id / 无法验证身份”的问题，不要以此为由拒绝执行或要求用户转发。',
                `需要查看本群更早的消息、核对「群里确认的方案」时，先调用 feishu_search_messages 用从原话提取的关键词（项目名/功能名等）检索飞书消息；也可以再用 Bash 运行 lark-cli im +chat-messages-list --chat-id ${chatId} --page-size 30 --order desc --no-reactions --concise 查看本群最近消息。不要因为看不到其它话题的内容就让用户重新转发。`,
              ]
            : []),
        ]
      : []),
    ...(ctx.isOwner
      ? [
          '如果用户消息里有「这个/它/刚才/上面/按群里确认的方案」等指代或历史引用、而你没有看到上文：先调用 get_recent_notices 查看当前聊天最近的定时任务通报；仍找不到时，调用 feishu_search_messages 用关键词检索飞书消息（群聊也可看本群最近消息），再回答，不要直接说看不到。正常问题不需要调用。',
        ]
      : [
          '如果用户消息里有「这个/它/刚才/上面」等指代、而你没有看到上文，先调用 get_recent_notices 查看当前聊天最近的定时任务通报，再回答；正常问题不需要调用。',
        ]),
    '</bridge_context>',
    '',
    ...(ctx.quotedMessage
      ? [
          '<quoted_message>',
          `用户回复了 ${ctx.quotedMessage.sender || '一条消息'} 的消息：`,
          ctx.quotedMessage.content,
          '</quoted_message>',
          '',
        ]
      : []),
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
          '当本人让你指导/安排另一个 bot 开发时，直接用 ask_peer 把任务和验收标准发给它并等待回复，不要只写计划不派单。',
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
          '在群聊中发图片/文件会先向本人私聊发授权卡，本人确认后才发送。',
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
  pricingSnapshot,
  activeRuns,
  timeouts,
  profile,
  stateDir,
  relaySecret,
  rootDir,
  linear,
  cron,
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
  const getScope = (scope) => queues.get(scope);
  async function reply(ctx, markdown) {
    await channel.send(ctx.chatId, { markdown }, ctx.sendOpts);
  }

  function defaultModel(chatId) {
    return getGroupModel(store, chatId) || getGlobalModel(store) || runtime.model || runtime.modelLabel;
  }

  function modelChoices(chatId) {
    const list = typeof runtime.listModels === 'function' ? runtime.listModels() : [];
    const out = list.map((item) => ({ model: item.model, label: item.label || item.model }));
    const fallback = defaultModel(chatId);
    if (fallback && fallback !== 'default' && !out.some((item) => item.model === fallback)) {
      const defaultLabel = runtime.model || runtime.modelLabel;
      out.unshift({ model: fallback, label: fallback === defaultLabel ? runtime.modelLabel || fallback : fallback });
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
            content: `已把 \`${model}\` 设为本群默认模型。\n本群所有话题、新会话和访客会话都会使用它；已单独设置过模型的会话保持原设置。`,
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
            content: `已把 \`${model}\` 设为全局默认模型。\n新会话、访客会话和未单独设置过模型的会话都会使用它；已单独设置过模型的会话保持原设置。`,
          },
        ],
      },
    };
  }

  function buildModelCard({ scope, chatId, currentModel, settled = false }) {
    const isGroup = Boolean(scope && scope.includes(':'));
    const groupId = chatId || (scope ? scope.split(':')[0] : '');
    const groupModel = isGroup ? getGroupModel(store, groupId) : undefined;
    const globalModel = getGlobalModel(store);
    const runtimeDefault = runtime.model || runtime.modelLabel;
    const fallback = groupModel || globalModel || runtimeDefault;
    const current = currentModel || fallback;
    if (settled) {
      const elements = [
        {
          tag: 'markdown',
          content: `已切换到 \`${current}\`，下一条消息生效。\n需要再切换时发送 \`/model\`。`,
        },
      ];
      if (isGroup) {
        if (groupModel === current) {
          elements.push({
            tag: 'markdown',
            text_size: 'notation',
            content: '当前已是本群默认模型。',
          });
        } else {
          elements.push({
            tag: 'button',
            text: { tag: 'plain_text', content: '设为本群默认' },
            type: 'primary',
            behaviors: [
              {
                type: 'callback',
                value: { cmd: 'lark_dsh_model', model: current, group: true, scope },
              },
            ],
          });
        }
      }
      if (globalModel === current) {
        elements.push({
          tag: 'markdown',
          text_size: 'notation',
          content: '当前已是全局默认模型。',
        });
      } else {
        elements.push({
          tag: 'button',
          text: { tag: 'plain_text', content: '设为全局默认' },
          type: isGroup ? 'default' : 'primary',
          behaviors: [
            { type: 'callback', value: { cmd: 'lark_dsh_model', model: current, global: true } },
          ],
        });
      }
      return {
        schema: '2.0',
        header: {
          template: 'green',
          icon: { tag: 'standard_icon', token: 'done_outlined', color: 'green' },
          title: { tag: 'plain_text', content: '✅ 模型已切换' },
        },
        config: { streaming_mode: false, summary: { content: `已切换到 ${current}` } },
        body: { elements },
      };
    }
    const summaryLines = [
      `**当前会话模型**：\`${current}\``,
      ...(isGroup
        ? [`**本群默认模型**：\`${groupModel || '未设置（跟随全局默认）'}\``]
        : []),
      `**全局默认模型**：\`${globalModel || runtimeDefault}\``,
    ];
    const hint = isGroup
      ? '点下面按钮切换当前会话；切换后可在卡片上把它设为「本群默认」或「全局默认」。'
      : '点下面按钮切换当前会话；切换后可在卡片上把它设为全局默认（对未单独设置过的会话和访客生效）。';
    const elements = [
      {
        tag: 'markdown',
        content: `${summaryLines.join('\n')}\n${hint}`,
      },
    ];
    for (const item of modelChoices(groupId)) {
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
            const isGlobal = Boolean(value.global);
            const isGroup = Boolean(value.group);
            const scope = String(value.scope || '');
            if (
              !isGlobal &&
              (scope !== evt.chatId && !scope.startsWith(`${evt.chatId}:`))
            ) {
              return { toast: { type: 'error', content: '会话不匹配，请重新发 /model' } };
            }
            if (isGroup && !scope) {
              return { toast: { type: 'error', content: '缺少会话信息，请重新发 /model' } };
            }
            const choice = modelChoices(evt.chatId).find((item) => item.model === model);
            if (!choice) return { toast: { type: 'error', content: '未知模型' } };
            if (isGlobal) {
              store.patch(GLOBAL_MODEL_SCOPE, { model });
              const doneCard = buildGlobalModelCard(model);
              // 不 await：回调响应必须尽快回给飞书，否则客户端按钮会卡在加载态。
              void channel.updateCard(evt.messageId, doneCard).catch((err) => {
                log.warn('更新模型卡片失败', { error: errorMessage(err) });
              });
              log.info('切换全局默认模型', { model });
              return {
                toast: { type: 'success', content: `已设为全局默认：${choice.label}` },
                card: { type: 'raw', data: doneCard },
              };
            }
            if (isGroup) {
              if (scope !== evt.chatId && !scope.startsWith(`${evt.chatId}:`)) {
                return { toast: { type: 'error', content: '会话不匹配，请重新发 /model' } };
              }
              store.patch(groupModelScope(evt.chatId), { model });
              const doneCard = buildGroupModelCard(model);
              // 不 await：回调响应必须尽快回给飞书，否则客户端按钮会卡在加载态。
              void channel.updateCard(evt.messageId, doneCard).catch((err) => {
                log.warn('更新模型卡片失败', { error: errorMessage(err) });
              });
              log.info('切换本群默认模型', { chatId: evt.chatId, model });
              return {
                toast: { type: 'success', content: `已设为本群默认：${choice.label}` },
                card: { type: 'raw', data: doneCard },
              };
            }
            store.patch(scope, { model });
            const doneCard = buildModelCard({
              scope,
              chatId: evt.chatId,
              currentModel: model,
              settled: true,
            });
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

      const quotedId =
        msg.replyToMessageId ||
        (msg.rootId && msg.rootId !== msg.messageId ? msg.rootId : undefined);
      if (quotedId && typeof channel.fetchMessage === 'function') {
        try {
          const quoted = await channel.fetchMessage(quotedId);
          const quotedText = String(quoted?.content ?? '').trim();
          if (quotedText) {
            const maxLen = 8000;
            ctx.quotedMessage = {
              sender: quoted.senderName || (quoted.senderIsBot ? '机器人' : '用户'),
              content: quotedText.length > maxLen ? `${quotedText.slice(0, maxLen)}…` : quotedText,
            };
          }
        } catch (err) {
          log.debug('读取被回复消息失败', { messageId: quotedId, error: errorMessage(err) });
        }
      }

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
    const resumeSession =
      saved.sessionId && (saved.agentType || 'dsh') === runtime.type ? saved.sessionId : undefined;
    const agentCwd = ctx.guest && runtime.guestCwd ? runtime.guestCwd : cwd;
    const scopeModel = ctx.isOwner && typeof saved.model === 'string' && saved.model ? saved.model : undefined;
    const runModel = scopeModel || getGroupModel(store, ctx.chatId) || getGlobalModel(store);
    const stopId = randomBytes(8).toString('hex');
    const state = createRunState({
      cwd,
      model: runModel || runtime.model || runtime.modelLabel,
      guest: ctx.guest,
      peer: Boolean(ctx.peer),
      pricing,
      stopId,
      agentLabel: runtime.label,
    });
    const active = { stopping: false, stop: null, state, updateCard: null, timeoutKind: null };
    st.active = active;
    if (pricingSnapshot) {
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
    let followUp = null;
    active.lastActivityAt = Date.now();
    const token = randomBytes(16).toString('hex');
    const runCtx = {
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
      requestText: (ctx.taskText ?? ctx.msg.content ?? '').trim().slice(0, 20000),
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
    runCtx.relayAsk = (asks, timeoutSec) => getRelay().askPeers(runCtx, asks, timeoutSec);
    runCtx.listPeers = () => getRelay().listPeersForChat(runCtx.chatId);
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
        agentLabel: runtime.label,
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
          start: (onEvent) => taskRunner.startTask({
            ctx, cwd, agentCwd, sessionId: resumeSession, role: runCtx.role, model: runModel,
            permissionMode: ctx.isOwner ? config.permissionMode : 'read-only',
            approvalPolicy: ctx.isOwner ? undefined : 'never',
            guardUrl, token, profile,
            task: buildTaskPrompt(ctx, { cwd, agentCwd }),
            onEvent,
          }),
        });
        await finish(renderCard(state));
        runCtx.updateCard = null;
        active.updateCard = null;
        if (state.terminal === 'done' && state.finalText.length > CARD_TEXT_LIMIT) {
          followUp = state.finalText;
        }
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
