import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDirectory } from './config.js';
import { log, errorMessage } from './log.js';
import { legacyDshRuntime } from './agent-runtime.js';
import { buildScope, buildSendOpts, buildPeerScope, canStopRun, isBotSender } from './routing.js';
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
import { downloadInboundAttachments, formatBytes, safeSegment } from './media.js';
import { chunkRelayBody, makeRelayMessage, parseRelayMessage, validateRelayRequest } from './relay.js';

const BRIDGE_BIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'bin');
const BRIDGE_CLI = join(BRIDGE_BIN_DIR, 'lark-bridge');

function helpMd(label = 'DSH') {
  return [
    `**飞书 ↔ ${label} 命令**`,
    '- `/new`：清空当前会话上下文（工作目录不变）',
    '- `/status`：查看当前会话、目录、角色与运行状态',
    '- `/stop`：停止正在运行的任务（并清空排队消息）',
    '- `/help`：显示本帮助',
    '',
    '**仅本人可用**',
    '- `/cd <路径>`：切换工作目录并重置会话',
    '- `/allow group`：开启本群访客只读使用',
    '- `/revoke group`：关闭本群访客只读使用',
    '- `/approve <编号> [round]`：允许一次 / 本轮允许（授权卡按钮之外的后备方式）',
    '- `/deny <编号> [round]`：拒绝本次 / 本轮拒绝（授权卡按钮之外的后备方式）',
    '- `/linear <标题> <任务内容>`：在当前 bot 的 Linear Project 建一个 Todo 任务（不执行 agent；标题含空格时用引号或写成 `标题 | 内容`；内容换行、`;` 或 ` / ` 分隔时会自动建子任务）',
    '- `/model`：发一张模型选择卡片，点按钮切换当前会话使用的模型',
    '- `/cron list|run <id>|enable <id>|disable <id>`：查看 / 立即执行 / 启停内置定时任务（任务定义在 profile 的 `cron-jobs.json`）',
    '',
    `直接发消息即可与 ${label} 对话；群聊里需要 @我；授权卡发到本人私聊。`,
  ].join('\n');
}

const OWNER_COMMANDS = new Set(['cd', 'allow', 'revoke', 'approve', 'deny', 'linear', 'model', 'cron']);

function splitLinearSubtasks(content) {
  const source = String(content ?? '').trim();
  if (!source) return [];
  return source
    .split(/\r?\n|[;；]|[ \t]+\/[ \t]+/u)
    .map((item) =>
      item
        .trim()
        .replace(/^[-*•]\s+/, '')
        .replace(/^\d+[.)、]\s+/, ''),
    )
    .filter(Boolean);
}

function parseLinearTaskArg(arg) {
  const source = String(arg ?? '').trim();
  if (!source) return { title: '', content: '' };
  const pipe = source.indexOf('|');
  if (pipe !== -1) {
    return { title: source.slice(0, pipe).trim(), content: source.slice(pipe + 1).trim() };
  }
  if (source[0] === '"' || source[0] === "'") {
    const quote = source[0];
    const end = source.indexOf(quote, 1);
    if (end > 1) {
      return { title: source.slice(1, end).trim(), content: source.slice(end + 1).trim() };
    }
  }
  const match = /^(\S+)\s*([\s\S]*)$/.exec(source);
  return { title: match?.[1] ?? source, content: (match?.[2] ?? '').trim() };
}

const FORBIDDEN_DIRS = new Set([
  '/',
  '/tmp',
  '/private/tmp',
  '/var',
  '/private/var',
  '/System',
  '/Library',
  '/Applications',
  '/etc',
  '/usr',
  '/bin',
  '/sbin',
  '/Users',
]);

function isAllowedWorkspace(path) {
  const resolved = resolve(path);
  if (FORBIDDEN_DIRS.has(resolved)) return false;
  if (resolved === homedir()) return false;
  return isDirectory(resolved);
}

function maskId(id) {
  if (!id) return '?';
  return id.length > 10 ? `${id.slice(0, 6)}…${id.slice(-4)}` : id;
}

function normalizeIssueRef(ref) {
  if (!ref || typeof ref !== 'object') return null;
  if (typeof ref.id !== 'string' || !ref.id) return null;
  if (typeof ref.identifier !== 'string' || !ref.identifier) return null;
  return {
    id: ref.id,
    identifier: ref.identifier,
    url: typeof ref.url === 'string' ? ref.url : '',
  };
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
  const relayCfg = config.relay ?? {};
  const relayEnabled = Boolean(relayCfg.enabled && relaySecret);
  const linearService = linear?.enabled ? linear : null;
  const relayPeersDir = rootDir ? join(rootDir, 'relay-peers') : null;
  const relayPending = new Map();
  const peerCache = new Map();
  const seenRelayRequests = new Map();
  const timeoutCfg = normalizeTimeouts(timeouts ?? config.timeouts);
  const { idleMs, maxTurnMs } = timeoutMs(timeoutCfg);
  const runtime = agent ?? (dsh ? legacyDshRuntime(dsh, config) : null);
  if (!runtime?.runTask) throw new Error('createBridge 缺少 agent runtime');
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

  const relayTimeoutDefaultMs = Math.max(1000, Number(relayCfg.timeoutMs) || 300_000);
  const relayMaxDepth = Math.max(1, Number(relayCfg.maxDepth) || 2);
  const relayMaxTaskChars = Math.max(1, Number(relayCfg.maxTaskChars) || 1500);
  const relayMaxResponseChars = Math.max(100, Number(relayCfg.maxResponseChars) || 12_000);
  const RELAY_REQUEST_TTL_MS = 5 * 60_000;
  const RELAY_REPLY_CHUNK_CHARS = 1500;

  function botName() {
    return channel.botIdentity?.name || profile || 'bot';
  }

  function readRegisteredPeerNames() {
    const names = new Set();
    if (!relayPeersDir) return names;
    try {
      if (!existsSync(relayPeersDir)) return names;
      for (const file of readdirSync(relayPeersDir)) {
        if (!file.endsWith('.json')) continue;
        try {
          const entry = JSON.parse(readFileSync(join(relayPeersDir, file), 'utf8'));
          if (entry?.botName) names.add(entry.botName);
        } catch {
          // 忽略损坏的注册项。
        }
      }
    } catch {
      // 读不到注册表就当作没有可协作的 bot。
    }
    return names;
  }

  async function registerRelayPeer() {
    if (!relayEnabled || !relayPeersDir) return false;
    try {
      mkdirSync(relayPeersDir, { recursive: true });
      const entry = {
        profile: profile ?? 'default',
        appId: config.appId,
        botName: channel.botIdentity?.name ?? null,
        updatedAt: Date.now(),
      };
      writeFileSync(
        join(relayPeersDir, `${safeSegment(config.appId, 'app')}.json`),
        `${JSON.stringify(entry, null, 2)}\n`,
        { mode: 0o600 },
      );
      return true;
    } catch (err) {
      log.warn('写入 relay peer 注册表失败', { error: errorMessage(err) });
      return false;
    }
  }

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

  async function listPeersForChat(chatId) {
    if (!relayEnabled || !channel.rawClient) return [];
    const cached = peerCache.get(chatId);
    if (cached && Date.now() - cached.at < 60_000) return cached.peers;
    let items = [];
    try {
      const res = await channel.rawClient.request({
        url: `/open-apis/im/v1/chats/${encodeURIComponent(chatId)}/members/bots`,
        method: 'GET',
      });
      items = res?.data?.items ?? res?.items ?? [];
    } catch (err) {
      log.warn('获取群内 bot 列表失败', { chatId, error: errorMessage(err) });
      return cached?.peers ?? [];
    }
    const ownOpenId = channel.botIdentity?.openId;
    const configured = relayCfg.peers;
    let allow;
    if (Array.isArray(configured)) {
      allow = configured.includes('*') ? null : new Set(configured);
    } else {
      allow = readRegisteredPeerNames();
    }
    const peers = [];
    const seen = new Set();
    for (const item of items) {
      if (!item || typeof item.bot_id !== 'string' || !item.bot_id) continue;
      if (ownOpenId && item.bot_id === ownOpenId) continue;
      const name = typeof item.bot_name === 'string' ? item.bot_name.trim() : '';
      if (!name) continue;
      if (allow !== null && !allow.has(name)) continue;
      if (seen.has(item.bot_id)) continue;
      seen.add(item.bot_id);
      peers.push({ name, openId: item.bot_id });
    }
    peerCache.set(chatId, { at: Date.now(), peers });
    return peers;
  }

  async function resolvePeer(chatId, peerName) {
    const peers = await listPeersForChat(chatId);
    const matches = peers.filter((item) => item.name === peerName);
    if (matches.length === 0) {
      const available = peers.map((item) => item.name).join('、');
      return {
        ok: false,
        error: `未找到可协作的 bot「${peerName}」${
          available
            ? `，可选：${available}`
            : '（本群没有已注册的桥 bot；检查其它 bot 是否用本桥启动并加入本群）'
        }`,
      };
    }
    if (matches.length > 1) {
      return { ok: false, error: `本群有多个同名 bot「${peerName}」，无法确定目标` };
    }
    return { ok: true, peer: matches[0] };
  }

  function settleRelayPending(token, result) {
    const pending = relayPending.get(token);
    if (!pending) return;
    relayPending.delete(token);
    if (pending.timer) clearTimeout(pending.timer);
    if (pending.runCtx?.peerWaiters) {
      pending.runCtx.peerWaiters.delete(token);
      pending.runCtx.onPeerPendingChange?.();
    }
    if (!pending.settled) {
      pending.settled = true;
      pending.resolve?.(result);
    }
  }

  function cancelRelayPendingForRun(runToken) {
    for (const [token, pending] of [...relayPending.entries()]) {
      if (pending.runToken === runToken) {
        settleRelayPending(token, { ok: false, error: '任务已结束', peer: pending.peerName });
      }
    }
  }

  async function askPeers(runCtx, asks, timeoutSec) {
    if (runCtx.role !== 'owner') {
      return { ok: false, error: '仅本人发起的任务可以请求 bot 协作' };
    }
    if (!relayEnabled) return { ok: false, error: 'bot 协作未启用（relay.enabled 或密钥缺失）' };
    if (runCtx.chatType !== 'group') return { ok: false, error: '仅群聊中可以请求 bot 协作' };
    if (!Array.isArray(asks) || asks.length === 0) return { ok: false, error: 'asks 不能为空' };
    if (asks.length > 10) return { ok: false, error: '一次最多请求 10 个协作任务' };
    const list = [];
    for (const item of asks) {
      const peer = typeof item?.peer === 'string' ? item.peer.trim() : '';
      const message = typeof item?.message === 'string' ? item.message.trim() : '';
      if (!peer || !message) return { ok: false, error: '每个任务都需要 peer 和 message' };
      if (message.length > relayMaxTaskChars) {
        return { ok: false, error: `单个协作任务不能超过 ${relayMaxTaskChars} 字` };
      }
      list.push({ peer, message });
    }
    const chain = [...(runCtx.relayChain ?? []), config.appId];
    if (chain.length > relayMaxDepth) {
      return { ok: false, error: `协作深度超过上限（${relayMaxDepth}）` };
    }
    let requestTimeoutMs = relayTimeoutDefaultMs;
    if (timeoutSec !== undefined) {
      const n = Number(timeoutSec);
      if (Number.isFinite(n) && n > 0) {
        requestTimeoutMs = Math.min(30 * 60_000, Math.max(1000, n * 1000));
      }
    }
    const requester = {
      openId: runCtx.requester?.openId || config.ownerOpenId || '',
      name: runCtx.requester?.name || '',
    };
    if (!requester.openId) return { ok: false, error: '缺少请求人信息，无法发起协作' };
    if (!runCtx.peerWaiters) runCtx.peerWaiters = new Map();
    const fromBotName = botName();
    const results = new Array(list.length).fill(null);
    const pendingPromises = [];
    for (let i = 0; i < list.length; i += 1) {
      const { peer: peerName, message } = list[i];
      let resolved;
      try {
        resolved = await resolvePeer(runCtx.chatId, peerName);
      } catch (err) {
        resolved = { ok: false, error: `查找 bot 失败：${errorMessage(err)}` };
      }
      if (!resolved.ok) {
        results[i] = { peer: peerName, ok: false, error: resolved.error };
        continue;
      }
      const peer = resolved.peer;
      const token = randomBytes(16).toString('hex');
      const parentIssue = normalizeIssueRef(runCtx.linear?.issueRef?.());
      const meta = {
        v: 1,
        type: 'request',
        token,
        fromAppId: config.appId,
        fromBotName,
        requester,
        chain,
        exp: Date.now() + RELAY_REQUEST_TTL_MS,
        ...(parentIssue ? { parentIssue } : {}),
      };
      let messageData;
      try {
        messageData = makeRelayMessage(relaySecret, meta, message);
      } catch (err) {
        results[i] = { peer: peer.name, ok: false, error: `构造请求失败：${errorMessage(err)}` };
        continue;
      }
      if (messageData.text.length > 3200) {
        results[i] = { peer: peer.name, ok: false, error: '协作任务太长，请缩短任务内容' };
        continue;
      }
      let resolveResult;
      const resultPromise = new Promise((resolve) => {
        resolveResult = resolve;
      });
      const pending = {
        token,
        chatId: runCtx.chatId,
        peerOpenId: peer.openId,
        peerName: peer.name,
        runToken: runCtx.token,
        runCtx,
        chunks: new Map(),
        total: null,
        endSeen: false,
        timer: null,
        settled: false,
        resolve: resolveResult,
      };
      relayPending.set(token, pending);
      runCtx.peerWaiters.set(token, peer.name);
      runCtx.onPeerPendingChange?.();
      pending.timer = setTimeout(() => {
        settleRelayPending(token, {
          ok: false,
          error: `等待 ${peer.name} 回复超时`,
          peer: peer.name,
        });
      }, requestTimeoutMs);
      pending.timer.unref?.();
      pendingPromises.push({ i, peer: peer.name, promise: resultPromise });
      try {
        await channel.send(
          runCtx.chatId,
          { text: messageData.text },
          {
            ...runCtx.sendOpts,
            mentions: [{ openId: peer.openId, name: peer.name }],
          },
        );
      } catch (err) {
        settleRelayPending(token, {
          ok: false,
          error: `发送协作请求失败：${errorMessage(err)}`,
          peer: peer.name,
        });
      }
    }
    const settled = await Promise.all(
      pendingPromises.map((item) =>
        item.promise.then((value) => ({ ...value, peer: item.peer, i: item.i })),
      ),
    );
    for (const entry of settled) {
      results[entry.i] = {
        peer: entry.peer,
        ok: Boolean(entry.ok),
        ...(entry.answer !== undefined ? { answer: entry.answer } : {}),
        ...(entry.error ? { error: entry.error } : {}),
        ...(entry.status ? { status: entry.status } : {}),
      };
    }
    return {
      ok: results.every((item) => item && item.ok),
      results: results.map((item) => item ?? { ok: false, error: '未知错误' }),
    };
  }

  function markRelayRequestSeen(token, exp) {
    const now = Date.now();
    for (const [key, value] of seenRelayRequests) {
      if (value < now) seenRelayRequests.delete(key);
    }
    if (seenRelayRequests.has(token)) return false;
    seenRelayRequests.set(token, exp);
    return true;
  }

  function handleRelayReply(msg, parsed) {
    const meta = parsed.meta;
    const pending = relayPending.get(String(meta.token || ''));
    if (!pending) {
      log.debug('忽略未知或过期的 bot 协作回复', { from: maskId(msg.senderId) });
      return;
    }
    if (pending.chatId !== msg.chatId) return;
    if (msg.senderId !== pending.peerOpenId) {
      log.warn('协作回复发送方不匹配，已忽略', {
        expected: maskId(pending.peerOpenId),
        actual: maskId(msg.senderId),
      });
      return;
    }
    const childIssue = normalizeIssueRef(meta.childIssue);
    if (childIssue) pending.runCtx.linear?.addChildIssue?.(childIssue);
    const total = Number(meta.total);
    const seq = Number(meta.seq);
    if (
      !Number.isInteger(total) ||
      total < 1 ||
      total > 200 ||
      !Number.isInteger(seq) ||
      seq < 1 ||
      seq > total
    ) {
      return;
    }
    if (pending.total !== null && pending.total !== total) return;
    pending.total = total;
    pending.chunks.set(seq, {
      answer: parsed.body,
      end: meta.end === true,
      status: meta.status || 'done',
    });
    if (meta.end === true) pending.endSeen = true;
    if (pending.chunks.size >= total && pending.endSeen) {
      const parts = [];
      let status = 'done';
      let complete = true;
      for (let i = 1; i <= total; i += 1) {
        const chunk = pending.chunks.get(i);
        if (!chunk) {
          complete = false;
          break;
        }
        parts.push(chunk.answer);
        if (chunk.status) status = chunk.status;
      }
      if (!complete) return;
      const answer = parts.join('');
      if (status === 'done') {
        settleRelayPending(pending.token, { ok: true, answer, status });
      } else {
        settleRelayPending(pending.token, {
          ok: false,
          error: answer || '协作任务未成功',
          status,
        });
      }
    }
  }

  async function handleRelayRequest(msg, parsed) {
    const meta = parsed.meta;
    const validation = validateRelayRequest(meta, {
      now: Date.now(),
      maxDepth: relayMaxDepth,
      selfAppId: config.appId,
    });
    if (!validation.ok) {
      log.debug('忽略无效 bot 协作请求', { reason: validation.reason, from: maskId(msg.senderId) });
      return;
    }
    if (!access.isGroupEnabled(msg.chatId)) {
      log.info('忽略 bot 协作请求：本群未开启访客/协作权限', { chatId: msg.chatId });
      return;
    }
    if (!markRelayRequestSeen(meta.token, meta.exp)) return;
    const task = parsed.body.trim();
    if (!task) return;
    let peers = [];
    try {
      peers = await listPeersForChat(msg.chatId);
    } catch {
      peers = [];
    }
    const requester = {
      openId: meta.requester.openId,
      name: meta.requester.name || '本人',
    };
    const ctx = {
      msg,
      scope: buildPeerScope(msg),
      chatId: msg.chatId,
      sendOpts: buildSendOpts(msg),
      isOwner: true,
      guest: false,
      senderId: requester.openId,
      senderName: requester.name,
      displaySenderName: requester.name,
      originalRequester: requester,
      taskText: task,
      peers,
      peer: {
        token: meta.token,
        fromAppId: meta.fromAppId,
        fromBotName: meta.fromBotName,
        fromBotOpenId: msg.senderId,
        chain: meta.chain,
        parentIssue: normalizeIssueRef(meta.parentIssue),
      },
    };
    log.info('收到 bot 协作请求', {
      scope: ctx.scope,
      from: meta.fromBotName,
      taskLen: task.length,
      depth: meta.chain.length,
    });
    if (linearService) ctx.linear = createLinearHandle(ctx);
    enqueue(ctx);
  }

  async function handleBotMessage(msg) {
    if (!relayEnabled || !relaySecret) return;
    if (msg.chatType !== 'group') return;
    if (!isBotSender(msg)) return;
    const ownOpenId = channel.botIdentity?.openId;
    if (ownOpenId && msg.senderId === ownOpenId) return;
    const mentioned =
      msg.mentionedBot === true ||
      (Array.isArray(msg.mentions) && Boolean(ownOpenId) && msg.mentions.some((item) => item.openId === ownOpenId));
    if (!mentioned) return;
    const parsed = parseRelayMessage(relaySecret, msg.content ?? '');
    if (!parsed) {
      log.debug('忽略 bot 消息（非本桥协作协议）', { from: maskId(msg.senderId) });
      return;
    }
    if (parsed.meta.type === 'reply') {
      handleRelayReply(msg, parsed);
      return;
    }
    if (parsed.meta.type === 'request') {
      await handleRelayRequest(msg, parsed);
    }
  }

  async function sendRelayReply(ctx, state) {
    if (!ctx.peer || !relayEnabled || !relaySecret) return;
    const status = state.terminal || 'error';
    const lastText = [...state.blocks].reverse().find((block) => block.kind === 'text' && block.content.trim());
    let answer;
    if (status === 'done') {
      answer = (state.finalText || '').trim() || lastText?.content?.trim() || '（没有返回内容）';
    } else if (status === 'error') {
      answer = `协作任务出错：${state.error || '未知错误'}`;
    } else if (status === 'timeout') {
      answer = `协作任务超时：${state.timeoutText || '已超时'}`;
    } else if (status === 'interrupted') {
      answer = '协作任务已中止';
    } else {
      answer = '协作任务未完成';
    }
    if (answer.length > relayMaxResponseChars) {
      answer = `${answer.slice(0, relayMaxResponseChars)}\n…（已截断，完整结果见协作 bot 的卡片）`;
    }
    const chunks = chunkRelayBody(answer, RELAY_REPLY_CHUNK_CHARS);
    for (let i = 0; i < chunks.length; i += 1) {
      const childIssue = normalizeIssueRef(ctx.linear?.issueRef?.());
      const meta = {
        v: 1,
        type: 'reply',
        token: ctx.peer.token,
        fromAppId: config.appId,
        fromBotName: botName(),
        seq: i + 1,
        total: chunks.length,
        end: i === chunks.length - 1,
        status,
        ...(childIssue ? { childIssue } : {}),
      };
      const message = makeRelayMessage(relaySecret, meta, chunks[i]);
      let sent = false;
      for (let attempt = 0; attempt < 2 && !sent; attempt += 1) {
        try {
          await channel.send(
            ctx.chatId,
            { text: message.text },
            {
              ...ctx.sendOpts,
              mentions: [{ openId: ctx.peer.fromBotOpenId, name: ctx.peer.fromBotName }],
            },
          );
          sent = true;
        } catch (err) {
          if (attempt === 1) {
            log.warn('发送协作回复失败', {
              chunk: i + 1,
              total: chunks.length,
              error: errorMessage(err),
            });
          } else {
            await new Promise((resolve) => setTimeout(resolve, 300));
          }
        }
      }
      if (!sent) break;
    }
  }

  /**
   * 内置 cron 的 prompt 动作：以本人身份把任务文本排进目标会话的执行队列，
   * 复用流式卡片与超时逻辑；每次从新会话开始，不创建 Linear issue。
   */
  async function runCronPrompt({ chatId, chatType = 'p2p', prompt, jobId, jobName }) {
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
      skipLinear: true,
      skipGroupFinishNotify: true,
    };
    const done = new Promise((resolve, reject) => {
      ctx.cronResolve = resolve;
      ctx.cronReject = reject;
    });
    schedulePreparation(getScope(scope), ctx);
    await done;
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
        await handleBotMessage(msg);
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

  async function handleCommand(ctx, text) {
    const match = /^\/([A-Za-z][\w-]*)(?:\s+([\s\S]*))?$/.exec(text);
    if (!match) return false;
    const cmd = match[1].toLowerCase();
    const arg = (match[2] ?? '').trim();
    const st = getScope(ctx.scope);
    if (OWNER_COMMANDS.has(cmd) && !ctx.isOwner) {
      await reply(ctx, '该命令仅本人可用。');
      return true;
    }
    log.info('执行命令', { cmd, scope: ctx.scope, hasArg: Boolean(arg), guest: ctx.guest });

    switch (cmd) {
      case 'help':
        await reply(ctx, helpMd(runtime.label));
        return true;
      case 'status': {
        const saved = store.get(ctx.scope) ?? {};
        const cwd = saved.cwd || config.workspace;
        const sessionMatches = Boolean(saved.sessionId) && (saved.agentType || 'dsh') === runtime.type;
        const lines = [
          '**状态**',
          `- 角色：${ctx.isOwner ? '本人（读写）' : '访客（只读，访问数据需本人授权）'}`,
          `- 会话：${sessionMatches ? `\`${saved.sessionId}\`` : '新会话（下一条消息创建）'}`,
          `- 工作目录：\`${cwd}\``,
          `- Agent：\`${runtime.label}\``,
          `- 模型：\`${saved.model || runtime.modelLabel}\`${saved.model ? `（默认 \`${runtime.modelLabel}\`）` : ''}`,
          `- 权限：\`${ctx.isOwner ? runtime.ownerPermissionLabel || config.permissionMode : 'read-only'}\``,
          `- 超时：空闲 ${timeoutCfg.idleMinutes} 分钟 / 整轮 ${timeoutCfg.maxTurnMinutes} 分钟（0 = 关闭）`,
        ];
        if (ctx.msg.chatType === 'group') {
          lines.push(`- 本群访客：${access.isGroupEnabled(ctx.chatId) ? '已开启' : '未开启'}`);
        }
        lines.push(`- 运行中：${st.active || st.prepQueue.length > 0 ? '是' : '否'}`);
        lines.push(`- 排队消息：${st.queue.length + st.prepQueue.length}`);
        await reply(ctx, lines.join('\n'));
        return true;
      }
      case 'model': {
        if (!runtime.supportsModelSwitch) {
          await reply(ctx, `当前 agent（${runtime.label}）不支持在会话里切换模型。`);
          return true;
        }
        if (modelChoices().length === 0) {
          await reply(ctx, '没有找到可选的模型列表（检查 Claude 设置里的 modelPicker）。');
          return true;
        }
        const saved = store.get(ctx.scope) ?? {};
        const card = buildModelCard({ scope: ctx.scope, currentModel: saved.model || runtime.modelLabel });
        await channel.send(ctx.chatId, { card }, ctx.sendOpts);
        return true;
      }
      case 'new':
      case 'reset': {
        if (st.active || st.prepQueue.length > 0) {
          await reply(ctx, '当前有任务在运行，先发 `/stop` 再 `/new`。');
          return true;
        }
        store.clearSession(ctx.scope);
        await reply(ctx, `✅ 已重置会话：下一条消息会开启一个新的 ${runtime.label} 会话（工作目录不变）。`);
        return true;
      }
      case 'cd': {
        if (st.active || st.prepQueue.length > 0) {
          await reply(ctx, '当前有任务在运行，先发 `/stop` 再 `/cd`。');
          return true;
        }
        if (!arg) {
          await reply(ctx, '用法：`/cd <目录>`，例如 `/cd ~/Documents/Presence`');
          return true;
        }
        const saved = store.get(ctx.scope) ?? {};
        const base = saved.cwd || config.workspace;
        const expanded =
          arg === '~' ? homedir() : arg.startsWith('~/') ? join(homedir(), arg.slice(2)) : arg;
        const target = resolve(isAbsolute(expanded) ? expanded : join(base, expanded));
        if (!isAllowedWorkspace(target)) {
          await reply(ctx, `❌ 不可用目录：\`${target}\`（不存在、不是目录，或范围过大）`);
          return true;
        }
        store.patch(ctx.scope, { cwd: target });
        store.clearSession(ctx.scope);
        log.info('切换工作目录', { scope: ctx.scope, cwd: target });
        await reply(ctx, `📁 工作目录已切换为 \`${target}\`，会话已重置。`);
        return true;
      }
      case 'allow':
      case 'revoke': {
        if (arg.toLowerCase() !== 'group') {
          await reply(ctx, `用法：\`/${cmd} group\`（在要操作的群聊里发送）`);
          return true;
        }
        if (ctx.msg.chatType !== 'group') {
          await reply(ctx, '请在群聊里发送该命令。');
          return true;
        }
        if (cmd === 'allow') {
          access.enableGroup(ctx.chatId, ownerId);
          log.info('开启群访客只读', { chatId: ctx.chatId });
          await reply(
            ctx,
            '✅ 已开启本群访客只读访问：群成员 @我 即可使用只读模式；访问你的本地文件、飞书文档/消息仍需在私聊里授权（已对本群开放的文档免授权）。',
          );
        } else {
          access.disableGroup(ctx.chatId);
          log.info('关闭群访客只读', { chatId: ctx.chatId });
          await reply(ctx, '✅ 已关闭本群访客只读访问：本群重新仅本人可触发。');
        }
        return true;
      }
      case 'linear': {
        if (!linearService) {
          await reply(ctx, '❌ 当前 bot 未启用 Linear，先在 profile 配置 linear 并重启桥。');
          return true;
        }
        const { title: rawTitle, content } = parseLinearTaskArg(arg);
        const title = rawTitle.slice(0, 255);
        if (!title) {
          await reply(
            ctx,
            '用法：`/linear <标题> <任务内容>`（标题含空格时用引号或写成 `标题 | 内容`；内容可按换行、`;` 或 ` / ` 拆成子任务）',
          );
          return true;
        }
        const requesterName =
          ctx.displaySenderName || ctx.msg.senderName || (ctx.isOwner ? '本人' : '访客');
        const description = [
          `**来源**：飞书${ctx.msg.chatType === 'group' ? '群聊' : '私聊'}（/linear 手动添加）`,
          `**触发人**：${requesterName}`,
          `**Bot**：${channel.botIdentity?.name || profile || 'bot'}（profile ${profile || 'default'}）`,
          `**创建时间**：${new Date().toISOString()}`,
          '',
          '**任务内容**',
          content || title,
        ].join('\n');
        try {
          const issue = await linearService.createIssue({ title, description });
          log.info('Linear 手动任务已创建', {
            issue: issue.identifier || issue.id,
            profile: profile || 'default',
          });
          const subtaskTitles = splitLinearSubtasks(content);
          const children = [];
          const failed = [];
          if (subtaskTitles.length > 1) {
            for (const subtaskTitle of subtaskTitles) {
              try {
                const child = await linearService.createIssue({
                  title: subtaskTitle.slice(0, 255),
                  description: [
                    `**主任务**：${issue.identifier || issue.id}（${title}）`,
                    ...(issue.url ? [`**主任务链接**：${issue.url}`] : []),
                    `**子任务**：${subtaskTitle}`,
                  ].join('\n'),
                  parentIssue: { id: issue.id, identifier: issue.identifier, url: issue.url },
                });
                children.push(child);
                log.info('Linear 子任务已创建', {
                  issue: child.identifier || child.id,
                  parent: issue.identifier || issue.id,
                });
              } catch (err) {
                failed.push(subtaskTitle);
                log.warn('创建 Linear 子任务失败', {
                  parent: issue.identifier || issue.id,
                  title: subtaskTitle,
                  error: errorMessage(err),
                });
              }
            }
          }
          const lines = [
            `✅ 已创建 Linear 任务：${issue.identifier || issue.id}（${linearService.project?.name || '当前 Project'}）`,
            issue.url || '',
          ];
          if (children.length > 0) {
            lines.push(
              `子任务：${children.map((child) => child.identifier || child.id).join('、')}`,
            );
          }
          if (failed.length > 0) {
            lines.push(`⚠️ 部分子任务创建失败：${failed.join('、')}`);
          }
          await reply(ctx, lines.filter(Boolean).join('\n'));
        } catch (err) {
          log.warn('创建 Linear 手动任务失败', { error: errorMessage(err) });
          await reply(ctx, `❌ 创建 Linear 任务失败：${errorMessage(err)}`);
        }
        return true;
      }
      case 'approve':
      case 'deny': {
        const parts = arg.split(/\s+/).filter(Boolean);
        if (parts.length === 0) {
          await reply(
            ctx,
            `用法：\`/${cmd} <编号> [round]\`（编号见私聊授权卡）`,
          );
          return true;
        }
        const decision =
          cmd === 'deny'
            ? parts[1] === 'round'
              ? 'deny-round'
              : 'deny'
            : parts[1] === 'round'
              ? 'round'
              : 'once';
        const res = approvals.decide(parts[0], decision, ctx.senderId);
        await reply(ctx, res.ok ? `✅ ${res.message}` : `❌ ${res.message}`);
        return true;
      }
      case 'stop': {
        const hasPendingPreparation = st.prepQueue.length > 0;
        if (!st.active && !hasPendingPreparation) {
          await reply(ctx, '当前没有运行中的任务。');
          return true;
        }
        cancelQueuedLinear(st);
        st.queue.length = 0;
        for (const preparing of st.prepQueue) preparing.cancelRequested = true;
        if (st.active) stopActiveRun(st.active);
        log.info('用户请求停止', { scope: ctx.scope });
        await reply(ctx, '⏹ 正在停止…');
        return true;
      }
      case 'cron': {
        if (!cron) {
          await reply(ctx, '❌ 当前 profile 未启用内置定时任务。');
          return true;
        }
        const parts = arg.split(/\s+/).filter(Boolean);
        const action = (parts[0] || 'list').toLowerCase();
        const id = parts[1];
        if (action === 'list') {
          const jobs = cron.listJobs();
          if (jobs.length === 0) {
            await reply(ctx, '没有配置定时任务（profile 状态目录下的 `cron-jobs.json`）。');
            return true;
          }
          const lines = ['**定时任务**'];
          for (const job of jobs) {
            const st = cron.getJobState(job.id) ?? {};
            const flag =
              st.lastStatus === 'ok'
                ? '✅'
                : st.lastStatus === 'error'
                  ? '❌'
                  : st.lastStatus === 'running'
                    ? '⏳'
                    : '—';
            const last = st.lastRunAt
              ? new Date(st.lastRunAt).toLocaleString('zh-CN', {
                  timeZone: 'Asia/Shanghai',
                  hour12: false,
                })
              : '未运行';
            const err = st.lastStatus === 'error' && st.lastError ? `（${st.lastError}）` : '';
            lines.push(
              `- \`${job.id}\` ${job.name}｜${job.enabled ? '启用' : '停用'}｜\`${job.schedule}\`｜${job.action} → \`${job.chatId}\`｜上次 ${last} ${flag}${err}`,
            );
          }
          lines.push('', '`/cron run <id>` 立即执行；`/cron enable <id>` / `/cron disable <id>` 启停。');
          await reply(ctx, lines.join('\n'));
          return true;
        }
        if (!id) {
          await reply(
            ctx,
            '用法：`/cron list`、`/cron run <id>`、`/cron enable <id>`、`/cron disable <id>`',
          );
          return true;
        }
        if (action === 'run') {
          const job = cron.getJob(id);
          if (!job) {
            await reply(ctx, `❌ 找不到定时任务 \`${id}\``);
            return true;
          }
          if (cron.isRunning(id)) {
            await reply(ctx, `⏳ 定时任务 \`${id}\` 正在运行。`);
            return true;
          }
          void cron.runNow(id).catch((err) => {
            log.warn('手动触发定时任务失败', { job: id, error: errorMessage(err) });
          });
          await reply(ctx, `▶️ 已触发定时任务 \`${id}\`（${job.name}）。`);
          return true;
        }
        if (action === 'enable' || action === 'disable') {
          let job;
          try {
            job = cron.setEnabled(id, action === 'enable');
          } catch (err) {
            await reply(ctx, `❌ 更新定时任务失败：${errorMessage(err)}`);
            return true;
          }
          if (!job) {
            await reply(ctx, `❌ 找不到定时任务 \`${id}\``);
            return true;
          }
          await reply(ctx, `✅ 定时任务 \`${id}\` 已${action === 'enable' ? '启用' : '停用'}。`);
          return true;
        }
        await reply(
          ctx,
          '用法：`/cron list`、`/cron run <id>`、`/cron enable <id>`、`/cron disable <id>`',
        );
        return true;
      }
      default:
        return false;
    }
  }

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

    if (ctx.isOwner && ctx.msg.chatType === 'group' && relayEnabled) {
      try {
        ctx.peers = await listPeersForChat(ctx.chatId);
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
          try {
            await runOne(ctx, st);
          } finally {
            ctx.cronResolve?.();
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
      applyTimeout(state, { kind, text: timeoutText(kind, timeoutCfg) });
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
    runCtx.relayAsk = (asks, timeoutSec) => askPeers(runCtx, asks, timeoutSec);
    runCtx.listPeers = () => listPeersForChat(runCtx.chatId);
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
                  idleMs,
                  maxTurnMs,
                });
                if (kind) triggerTimeout(kind);
                if (!state.terminal) update();
              }, 1000);

              let exit;
              try {
                const run = runtime.runTask({
                  task: buildTaskPrompt(ctx, {
                    cwd,
                    agentCwd: agentCwd !== cwd ? agentCwd : undefined,
                  }),
                  cwd: agentCwd,
                  sessionId: resumeSession,
                  role: runCtx.role,
                  model: scopeModel,
                  permissionMode: ctx.isOwner ? config.permissionMode : 'read-only',
                  approvalPolicy: ctx.isOwner ? undefined : 'never',
                  guard: { role: runCtx.role, url: guardUrl, token },
                  runEnv: {
                    LARK_BRIDGE_RUN_URL: guardUrl,
                    LARK_BRIDGE_RUN_TOKEN: token,
                    LARK_BRIDGE_BIN: BRIDGE_CLI,
                    LARK_BRIDGE_PROFILE: profile ?? 'default',
                    LARK_BRIDGE_CWD: cwd,
                    LARK_BRIDGE_AGENT: runtime.type,
                  },
                  pathPrepend: BRIDGE_BIN_DIR,
                  onEvent: (evt) => {
                    lastActivityAt = Date.now();
                    applyDshEvent(state, evt);
                    if (evt.type === 'session' && evt.sessionId) {
                      store.patch(ctx.scope, { sessionId: evt.sessionId, cwd, agentType: runtime.type });
                    }
                    if (evt.type === 'final' && evt.sessionId && evt.sessionId !== resumeSession) {
                      store.patch(ctx.scope, { sessionId: evt.sessionId, cwd, agentType: runtime.type });
                    }
                    update();
                  },
                  onStderr: (line) =>
                    log.debug(`${runtime.type} stderr`, { line: line.slice(0, 300) }),
                  log,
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
      log.error('运行失败', { scope: ctx.scope, error: errorMessage(err) });
      try {
        await channel.send(
          ctx.chatId,
          { markdown: `⚠️ 处理失败：${errorMessage(err)}` },
          ctx.sendOpts,
        );
      } catch {
        // 这里再失败也没有更稳的出口了。
      }
    } finally {
      stopRuns.delete(stopId);
      activeRuns?.remove(stopId);
      cancelRelayPendingForRun(token);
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
      }
    }

    if (ctx.peer) {
      try {
        await sendRelayReply(ctx, state);
      } catch (err) {
        log.warn('发送协作回复失败', { scope: ctx.scope, error: errorMessage(err) });
      }
    }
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
    registerRelayPeer,
    runCronPrompt,
  };
}
