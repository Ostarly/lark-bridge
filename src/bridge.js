import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { isDirectory } from './config.js';
import { log, errorMessage } from './log.js';
import { runDshTask } from './dsh.js';
import {
  CARD_TEXT_LIMIT,
  applyDshEvent,
  applyExit,
  createRunState,
  renderCard,
} from './card.js';

const HELP_MD = [
  '**飞书 ↔ DSH 命令**',
  '- `/new`：清空当前会话上下文（工作目录不变）',
  '- `/cd <路径>`：切换工作目录并重置会话',
  '- `/status`：查看当前会话、目录与运行状态',
  '- `/stop`：停止正在运行的任务（并清空排队消息）',
  '- `/help`：显示本帮助',
  '',
  '直接发消息即可与 DSH 对话；群聊里需要 @我。',
].join('\n');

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

function buildTaskPrompt(ctx, { cwd }) {
  const now = new Date().toLocaleString('zh-CN', {
    timeZone: 'Asia/Shanghai',
    hour12: false,
  });
  return [
    '<bridge_context>',
    '你在通过飞书（Lark）与用户对话，回复会以飞书卡片展示（支持 Markdown）。',
    `会话：${ctx.scope}`,
    `用户：${ctx.msg.senderName || '用户'}`,
    `工作目录：${cwd}`,
    `时间：${now}`,
    '</bridge_context>',
    '',
    (ctx.msg.content ?? '').trim(),
  ].join('\n');
}

export function createBridge({ config, channel, dsh, store }) {
  const scopeStates = new Map();
  const chatNameCache = new Map();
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
      log.info('访问控制：仅 owner 可触发', { owner: maskId(ownerId), source: ownerSource });
    } else {
      log.warn('ownerOpenId 未确定：收到的消息只会记录发送者 open_id，不会执行');
    }

    channel.on({
      message: (msg) => {
        void handleMessage(msg);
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
      if (msg.senderId !== ownerId) {
        log.debug('忽略非 owner 消息', { sender: maskId(msg.senderId) });
        return;
      }

      const scope = msg.threadId ? `${msg.chatId}:${msg.threadId}` : msg.chatId;
      const sendOpts = {
        replyTo: msg.messageId,
        ...(msg.threadId ? { replyInThread: true } : {}),
      };
      const ctx = { msg, scope, chatId: msg.chatId, sendOpts };
      const text = (msg.content ?? '').trim();

      if (text.startsWith('/') && (await handleCommand(ctx, text))) return;

      if (!text) {
        if (msg.resources?.length > 0) {
          await reply(ctx, '第一版只处理文本消息，图片/文件附件暂不支持。');
        } else {
          await reply(ctx, '在的～直接说你要做什么，或者发 `/help` 看命令。');
        }
        return;
      }

      log.info('开始处理消息', { scope, textLen: text.length });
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
    log.info('执行命令', { cmd, scope: ctx.scope, hasArg: Boolean(arg) });

    switch (cmd) {
      case 'help':
        await reply(ctx, HELP_MD);
        return true;
      case 'status': {
        const saved = store.get(ctx.scope) ?? {};
        const cwd = saved.cwd || config.workspace;
        await reply(
          ctx,
          [
            '**状态**',
            `- 会话：${saved.sessionId ? `\`${saved.sessionId}\`` : '新会话（下一条消息创建）'}`,
            `- 工作目录：\`${cwd}\``,
            `- 模型：\`${dsh.provider} / ${dsh.model}\``,
            `- 权限：\`${config.permissionMode}\``,
            `- 运行中：${st.active ? '是' : '否'}`,
            `- 排队消息：${st.queue.length}`,
          ].join('\n'),
        );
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
      case 'stop': {
        if (!st.active) {
          await reply(ctx, '当前没有运行中的任务。');
          return true;
        }
        st.queue.length = 0;
        st.active.stopping = true;
        st.active.stop?.();
        log.info('用户请求停止', { scope: ctx.scope });
        await reply(ctx, '⏹ 正在停止…');
        return true;
      }
      default:
        return false;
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

  async function runOne(ctx, st) {
    const saved = store.get(ctx.scope) ?? {};
    const cwd = saved.cwd || config.workspace;
    const subtitle = await subtitleFor(ctx);
    const state = createRunState({ cwd, model: `${dsh.provider}/${dsh.model}`, subtitle });
    const active = { stopping: false, stop: null };
    st.active = active;
    let followUp = null;
    log.info('开始运行 DSH', { scope: ctx.scope, cwd, sessionId: saved.sessionId ?? null });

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
              // 顶部计时每秒刷新一次；DSH 事件稀疏时卡片也保持“活着”。
              const timer = setInterval(() => {
                if (!state.terminal) update();
              }, 1000);

              let exit;
              try {
                const run = runDshTask(dsh, {
                  task: buildTaskPrompt(ctx, { cwd }),
                  cwd,
                  sessionId: saved.sessionId,
                  permissionMode: config.permissionMode,
                  onEvent: (evt) => {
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
                if (active.stopping) run.stop();
                exit = await run.done;
              } finally {
                clearInterval(timer);
              }
              applyExit(state, exit, { stopping: active.stopping });
              if (typeof exit.code === 'number' && exit.code !== 0 && !active.stopping) {
                log.warn('dsh 非零退出', {
                  scope: ctx.scope,
                  code: exit.code,
                  stderr: String(exit.stderrTail || '').slice(-500),
                });
              }
              await ctrl.update(renderCard(state)).catch((err) => {
                log.warn('卡片最终更新失败', { error: errorMessage(err) });
              });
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
      if (st.active === active) st.active = null;
    }
    log.info('DSH 运行结束', { scope: ctx.scope, terminal: state.terminal, sessionId: state.sessionId ?? null });

    if (followUp) {
      try {
        await channel.send(ctx.chatId, { markdown: followUp }, ctx.sendOpts);
      } catch (err) {
        log.warn('发送完整回复失败', { error: errorMessage(err) });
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

  return { init, shutdown, getOwnerId: () => ownerId };
}
