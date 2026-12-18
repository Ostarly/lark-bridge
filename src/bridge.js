import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDirectory } from './config.js';
import { log, errorMessage } from './log.js';
import { runDshTask } from './dsh.js';
import { buildScope, buildSendOpts, canStopRun } from './routing.js';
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

const BRIDGE_BIN_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'bin');
const BRIDGE_CLI = join(BRIDGE_BIN_DIR, 'lark-bridge');

const HELP_MD = [
  '**飞书 ↔ DSH 命令**',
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
  '- `/deny <编号>`：拒绝',
  '',
  '直接发消息即可与 DSH 对话；群聊里需要 @我；授权卡发到本人私聊。',
].join('\n');

const OWNER_COMMANDS = new Set(['cd', 'allow', 'revoke', 'approve', 'deny']);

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

export function buildTaskPrompt(ctx, { cwd }) {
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
          '读取本地文件/搜索本地内容会被拦截并向本人请求授权；禁止使用 bash。',
          '读取飞书文档请用 feishu_read_doc 工具（已对本群开放的文档免授权，私有文档需本人授权）；搜索本人飞书消息请用 feishu_search_messages 工具（需本人授权）。',
        ]
      : []),
    `会话：${ctx.scope}`,
    `用户：${ctx.msg.senderName || '用户'}`,
    `工作目录：${cwd}`,
    `时间：${now}`,
    '</bridge_context>',
    '',
    ...(ctx.attachments?.length
      ? [
          '<attachments>',
          '用户随消息发送了以下附件，已下载到本机；图片可用 read_image 查看，文件可用 read 读取：',
          ...ctx.attachments.map(
            (item) =>
              `- ${item.type || 'file'}：${item.path}（${item.name || '附件'}，${formatBytes(item.size)}）`,
          ),
          '</attachments>',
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
    (ctx.msg.content ?? '').trim(),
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
  store,
  access,
  approvals,
  guardUrl,
  pricing,
  activeRuns,
  timeouts,
  profile,
  stateDir,
}) {
  const scopeStates = new Map();
  const mediaRootDir = stateDir ? join(stateDir, 'media') : null;
  const chatNameCache = new Map();
  const stopRuns = new Map();
  const timeoutCfg = normalizeTimeouts(timeouts ?? config.timeouts);
  const { idleMs, maxTurnMs } = timeoutMs(timeoutCfg);
  let ownerId = config.ownerOpenId;
  let ownerSource = ownerId ? 'config' : 'unknown';
  let closed = false;

  const getScope = (scope) => {
    let st = scopeStates.get(scope);
    if (!st) {
      st = { scope, queue: [], running: false, active: null };
      scopeStates.set(scope, st);
    }
    return st;
  };

  async function reply(ctx, markdown) {
    await channel.send(ctx.chatId, { markdown }, ctx.sendOpts);
  }

  function stopActiveRun(active) {
    if (!active) return;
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
      if (msg.senderIsBot) return;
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

      if (text.startsWith('/') && (await handleCommand(ctx, text))) return;

      let attachments = { dir: null, files: [], errors: [] };
      if (msg.resources?.length > 0) {
        if (mediaRootDir) {
          try {
            attachments = await downloadInboundAttachments({
              channel,
              msg,
              scope,
              mediaRoot: mediaRootDir,
              limits: config.attachments,
              log,
            });
          } catch (err) {
            log.warn('附件下载异常', { scope, error: errorMessage(err) });
            attachments.errors.push(`附件处理失败：${errorMessage(err)}`);
          }
        } else {
          attachments.errors.push('未配置附件目录');
        }
      }
      ctx.attachments = attachments.files;
      ctx.attachmentDir = attachments.dir;
      ctx.attachmentErrors = attachments.errors;

      if (!text && attachments.files.length === 0) {
        if (msg.resources?.length > 0) {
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

      log.info(isOwner ? '开始处理消息' : '开始处理访客消息', {
        scope,
        textLen: text.length,
        resources: attachments.files.length,
        sender: maskId(msg.senderId),
      });
      enqueue(ctx);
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
        await reply(ctx, HELP_MD);
        return true;
      case 'status': {
        const saved = store.get(ctx.scope) ?? {};
        const cwd = saved.cwd || config.workspace;
        const lines = [
          '**状态**',
          `- 角色：${ctx.isOwner ? '本人（读写）' : '访客（只读，访问数据需本人授权）'}`,
          `- 会话：${saved.sessionId ? `\`${saved.sessionId}\`` : '新会话（下一条消息创建）'}`,
          `- 工作目录：\`${cwd}\``,
          `- 模型：\`${dsh.provider} / ${dsh.model}\``,
          `- 权限：\`${ctx.isOwner ? config.permissionMode : 'read-only'}\``,
          `- 超时：空闲 ${timeoutCfg.idleMinutes} 分钟 / 整轮 ${timeoutCfg.maxTurnMinutes} 分钟（0 = 关闭）`,
        ];
        if (ctx.msg.chatType === 'group') {
          lines.push(`- 本群访客：${access.isGroupEnabled(ctx.chatId) ? '已开启' : '未开启'}`);
        }
        lines.push(`- 运行中：${st.active ? '是' : '否'}`);
        lines.push(`- 排队消息：${st.queue.length}`);
        await reply(ctx, lines.join('\n'));
        return true;
      }
      case 'new':
      case 'reset': {
        if (st.active) {
          await reply(ctx, '当前有任务在运行，先发 `/stop` 再 `/new`。');
          return true;
        }
        store.clearSession(ctx.scope);
        await reply(ctx, '✅ 已重置会话：下一条消息会开启一个新的 DSH 会话（工作目录不变）。');
        return true;
      }
      case 'cd': {
        if (st.active) {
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
      case 'approve':
      case 'deny': {
        const parts = arg.split(/\s+/).filter(Boolean);
        if (parts.length === 0) {
          await reply(
            ctx,
            `用法：\`/${cmd} <编号>${cmd === 'approve' ? ' [round]' : ''}\`（编号见私聊授权卡）`,
          );
          return true;
        }
        const decision = cmd === 'deny' ? 'deny' : parts[1] === 'round' ? 'round' : 'once';
        const res = approvals.decide(parts[0], decision, ctx.senderId);
        await reply(ctx, res.ok ? `✅ ${res.message}` : `❌ ${res.message}`);
        return true;
      }
      case 'stop': {
        if (!st.active) {
          await reply(ctx, '当前没有运行中的任务。');
          return true;
        }
        st.queue.length = 0;
        stopActiveRun(st.active);
        log.info('用户请求停止', { scope: ctx.scope });
        await reply(ctx, '⏹ 正在停止…');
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

  function enqueue(ctx) {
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
        if (ctx) await runOne(ctx, st);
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
    const subtitle = await subtitleFor(ctx);
    const stopId = randomBytes(8).toString('hex');
    const state = createRunState({
      cwd,
      model: `${dsh.provider}/${dsh.model}`,
      subtitle,
      guest: ctx.guest,
      pricing,
      stopId,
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
      cwd,
      sendOpts: ctx.sendOpts,
      attachments: ctx.attachments ?? [],
      attachmentDir: ctx.attachmentDir ?? null,
      requestText: (ctx.msg.content ?? '').trim().slice(0, 1000),
      roundAllowed: new Set(),
      updateCard: null,
      requestStop: () => {
        const scopeState = getScope(ctx.scope);
        scopeState.queue.length = 0;
        stopActiveRun(active);
      },
      onPendingChange: (pending) => {
        state.approvalPending = pending;
        if (!pending) lastActivityAt = Date.now();
        runCtx.updateCard?.();
      },
    };
    approvals.registerRun(token, runCtx);
    stopRuns.set(stopId, runCtx);
    activeRuns?.add({
      runId: stopId,
      pid: null,
      cmdHint: null,
      chatId: ctx.chatId,
      cardMessageId: null,
      startedAt: state.startedAt,
      agentLabel: 'DSH',
    });
    log.info('开始运行 DSH', { scope: ctx.scope, role: runCtx.role, cwd, sessionId: saved.sessionId ?? null });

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
                const run = runDshTask(dsh, {
                  task: buildTaskPrompt(ctx, { cwd }),
                  cwd,
                  sessionId: saved.sessionId,
                  permissionMode: ctx.isOwner ? config.permissionMode : 'read-only',
                  approvalPolicy: ctx.isOwner ? undefined : 'never',
                  guard: { role: runCtx.role, url: guardUrl, token },
                  runEnv: {
                    LARK_BRIDGE_RUN_URL: guardUrl,
                    LARK_BRIDGE_RUN_TOKEN: token,
                    LARK_BRIDGE_BIN: BRIDGE_CLI,
                    LARK_BRIDGE_PROFILE: profile ?? 'default',
                  },
                  pathPrepend: BRIDGE_BIN_DIR,
                  onEvent: (evt) => {
                    lastActivityAt = Date.now();
                    applyDshEvent(state, evt);
                    if (evt.type === 'session' && evt.sessionId) {
                      store.patch(ctx.scope, { sessionId: evt.sessionId, cwd });
                    }
                    if (evt.type === 'final' && evt.sessionId && evt.sessionId !== saved.sessionId) {
                      store.patch(ctx.scope, { sessionId: evt.sessionId, cwd });
                    }
                    update();
                  },
                  onStderr: (line) => log.debug('dsh stderr', { line: line.slice(0, 300) }),
                  log,
                });
                active.stop = () => run.stop();
                if (run.pid) {
                  activeRuns?.update(stopId, {
                    pid: run.pid,
                    cmdHint: join(dsh.installDir, 'lib', 'bin.js'),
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
              });
              if (
                typeof exit.code === 'number' &&
                exit.code !== 0 &&
                !active.stopping &&
                !active.timeoutKind
              ) {
                log.warn('dsh 非零退出', {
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
      approvals.finishRun(token);
      state.approvalPending = null;
      runCtx.updateCard = null;
      active.updateCard = null;
      if (st.active === active) st.active = null;
    }
    log.info('DSH 运行结束', {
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
      shouldNotifyGroup(config, state)
    ) {
      try {
        await sendGroupFinishNotification({ channel, ctx, state });
      } catch (err) {
        log.warn('发送群完成通知失败', { scope: ctx.scope, error: errorMessage(err) });
      }
    }
  }

  function shutdown() {
    closed = true;
    for (const st of scopeStates.values()) {
      st.queue.length = 0;
      st.active?.stop?.();
    }
  }

  return { init, shutdown, getOwnerId: () => ownerId, recoverActiveRuns };
}
