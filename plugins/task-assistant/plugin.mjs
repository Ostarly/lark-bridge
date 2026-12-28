import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { summaryIntent } from '../routes/task-assistant.js';
import { cachedReader, createTaskStore } from './store.mjs';
import { createThreadTransport } from './transport.mjs';
import { extractTask, isNonEmptyString, requestTask } from './api.mjs';
import { handleTaskAssignedUpdate } from './assigned.mjs';
import { parseCancelConfirmation, handleCancelConfirmation } from './cancel.mjs';
import { checkGroup } from './checker.mjs';
import { handleTaskCreate } from './create.mjs';
import { handleTaskUpdate } from './maintain.mjs';
import { createMemberResolver } from './members.mjs';
import { handleTaskQuery, handleTaskAssignedQuery } from './query.mjs';
import { withLinks } from './links.mjs';
import { queryScope, recordReply } from './receipts.mjs';
import { summarizeTasks } from './report.mjs';
import {
  TASK_SUMMARY,
  TASK_CREATE_TOOL,
  TASK_QUERY_TOOL,
  TASK_UPDATE_TOOL,
  TASK_CONFIRM_DELETE_TOOL,
  TASK_ASSIGNED_QUERY_TOOL,
  TASK_ASSIGNED_UPDATE_TOOL,
} from './tools.mjs';

export { guestTools } from './tools.mjs';

const MAX_CHECK_READS = 8;
const CHECK_INTERVAL_MS = 5 * 60 * 1000;

function isTrustedOwnerRun(runCtx) {
  return Boolean(
    runCtx &&
      typeof runCtx === 'object' &&
      runCtx.source === 'user' &&
      runCtx.chatType === 'group' &&
      runCtx.role === 'owner' &&
      isNonEmptyString(runCtx.chatId) &&
      isNonEmptyString(runCtx.senderId) &&
      isNonEmptyString(runCtx.messageId),
  );
}

function isTrustedGuestRun(runCtx) {
  return Boolean(
    runCtx &&
      typeof runCtx === 'object' &&
      runCtx.source === 'user' &&
      runCtx.chatType === 'group' &&
      runCtx.role === 'guest' &&
      isNonEmptyString(runCtx.chatId) &&
      isNonEmptyString(runCtx.senderId) &&
      isNonEmptyString(runCtx.messageId),
  );
}

const GUEST_IDENTITY_KEYS = new Set([
  'senderid',
  'operator',
  'operatorid',
  'actor',
  'actorid',
  'userid',
  'openid',
  'memberid',
  'requesterid',
  'ownerid',
  'chatid',
  'role',
  'source',
  'isowner',
  'cu',
]);

function hasGuestIdentityArgs(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return false;
  return Object.keys(args).some((key) =>
    GUEST_IDENTITY_KEYS.has(key.toLowerCase().replace(/_/g, '')),
  );
}

export function createPlugin(context, runCli) {
  const storage = createTaskStore(context.stateDir, {
    appId: context.appId,
    profile: context.profile,
  });
  const groups = context.config?.groups;
  const configured = groups && typeof groups === 'object' && !Array.isArray(groups) ? groups : {};
  const queues = new Map();
  const completedHistory = new Map();
  let active = true;
  let timer = null;
  const checks = new Map();
  const waitingReads = [];
  let availableReads = MAX_CHECK_READS;
  const bindingFile = join(context.rootDir, 'task-assistant', 'bindings', 'groups.json');
  const readBindings = cachedReader(bindingFile, () => JSON.parse(readFileSync(bindingFile, 'utf8')));

  function withLock(key, fn) {
    const previous = queues.get(key) || Promise.resolve();
    const run = previous.then(fn, fn);
    const settled = run.then(
      () => {},
      () => {},
    );
    queues.set(key, settled);
    settled.then(() => {
      if (queues.get(key) === settled) queues.delete(key);
    });
    return run;
  }

  function isChatEnabled(chatId) {
    if (!isNonEmptyString(chatId)) return false;
    const group = configured[chatId];
    if (!group || typeof group !== 'object' || group.enabled !== true) return false;
    try {
      const bindings = readBindings();
      const binding =
        bindings && typeof bindings === 'object' && !Array.isArray(bindings)
          ? bindings[chatId]
          : null;
      return Boolean(
        binding &&
          typeof binding === 'object' &&
          binding.profile === context.profile &&
          binding.appId === context.appId,
      );
    } catch {
      return false;
    }
  }

  function isGuestAccessEnabled(chatId) {
    if (!isChatEnabled(chatId)) return false;
    const group = configured[chatId];
    return Boolean(group && typeof group === 'object' && group.memberAccess === true);
  }

  function toolsForRun(runCtx) {
    if (!active) return [];
    if (isTrustedOwnerRun(runCtx)) {
      if (!isChatEnabled(runCtx.chatId)) return [];
      if (summaryIntent(runCtx.text)) return [TASK_SUMMARY];
      if (parseCancelConfirmation(runCtx.text)) {
        return [{ ...TASK_CONFIRM_DELETE_TOOL }];
      }
      return [{ ...TASK_CREATE_TOOL }, { ...TASK_QUERY_TOOL }, { ...TASK_UPDATE_TOOL }];
    }
    if (isTrustedGuestRun(runCtx)) {
      if (!isGuestAccessEnabled(runCtx.chatId)) return [];
      if (summaryIntent(runCtx.text)) return [TASK_SUMMARY];
      return [{ ...TASK_ASSIGNED_QUERY_TOOL }, { ...TASK_ASSIGNED_UPDATE_TOOL }];
    }
    return [];
  }

  async function handleOwnerTool(runCtx, toolName, args) {
    if (!isChatEnabled(runCtx.chatId)) {
      return { ok: false, error: '任务助手未在本群启用或绑定不匹配', code: 'disabled' };
    }
    const confirmCode = parseCancelConfirmation(runCtx.text);
    if (confirmCode) {
      if (toolName !== 'task_confirm_delete') {
        return { ok: false, error: '当前消息仅允许确认删除', code: 'confirm_only' };
      }
    } else {
      if (toolName === 'task_confirm_delete') {
        return { ok: false, error: '确认删除仅在后续直接确认原文中可用', code: 'confirm_not_allowed' };
      }
      if (toolName !== 'task_create' && toolName !== 'task_query' && toolName !== 'task_update') {
        return { ok: false, error: '未知工具', code: 'unknown_tool' };
      }
    }
    return withLock(runCtx.chatId, async () => {
      const store = storage.forChat(runCtx.chatId);
      if (!active || runCtx.signal?.aborted || !isChatEnabled(runCtx.chatId)) {
        return { ok: false, error: '任务助手已停用或绑定已撤销', code: 'disabled' };
      }
      const canSend = () => active && !runCtx.signal?.aborted && isChatEnabled(runCtx.chatId);
      if (confirmCode) {
        return handleCancelConfirmation({ runCtx, code: confirmCode, context, store, canSend });
      }
      if (toolName === 'task_create') {
        return withLinks(context, runCtx, links =>
          handleTaskCreate(runCtx, args, { store, links, channel: context.channel, canSend }));
      }
      if (toolName === 'task_query') {
        let chat;
        try {
          chat = store.read().chats[runCtx.chatId];
        } catch {
          return { ok: false, error: '本地状态不可用', code: 'state_invalid' };
        }
        return withLinks(context, runCtx, async links => {
          const scope = await queryScope(chat, runCtx, context, canSend, runCli, links);
          return handleTaskQuery(runCtx, { ...scope, channel: context.channel, canSend });
        });
      }
      const resolver = createMemberResolver({
        channel: context.channel,
        chatId: runCtx.chatId,
        runCtx,
      });
      return handleTaskUpdate({
        runCtx,
        args,
        context,
        store,
        canSend,
        resolveTarget: (value) => resolver.resolve(value),
      });
    });
  }

  async function handleGuestTool(runCtx, toolName, args) {
    if (toolName !== 'task_assigned_query' && toolName !== 'task_assigned_update') {
      return { ok: false, error: '访客仅可使用本人任务查询或更新', code: 'forbidden' };
    }
    const externalAccessAllowed = () => {
      if (runCtx.signal?.aborted) return false;
      if (typeof runCtx?.guestAccessCheck !== 'function') return true;
      try {
        return runCtx.guestAccessCheck() === true;
      } catch {
        return false;
      }
    };
    if (!isGuestAccessEnabled(runCtx.chatId) || !externalAccessAllowed()) {
      return { ok: false, error: '成员任务功能未在本群启用', code: 'disabled' };
    }
    if (hasGuestIdentityArgs(args)) {
      return { ok: false, error: '不接受模型提供的操作者身份', code: 'forbidden' };
    }
    if (
      toolName === 'task_assigned_query' &&
      args !== undefined &&
      args !== null &&
      (typeof args !== 'object' || Array.isArray(args) || Object.keys(args).length > 0)
    ) {
      return { ok: false, error: '成员查询不接受参数', code: 'forbidden' };
    }
    if (
      toolName === 'task_assigned_update' &&
      (!args || typeof args !== 'object' || Array.isArray(args))
    ) {
      return { ok: false, error: '参数格式不正确' };
    }
    return withLock(runCtx.chatId, async () => {
      const store = storage.forChat(runCtx.chatId);
      if (
        !active ||
        !isGuestAccessEnabled(runCtx.chatId) ||
        !externalAccessAllowed()
      ) {
        return { ok: false, error: '任务助手已停用或绑定已撤销', code: 'disabled' };
      }
      const canSend = () =>
        active && isGuestAccessEnabled(runCtx.chatId) && externalAccessAllowed();
      if (toolName === 'task_assigned_query') {
        return handleTaskAssignedQuery(runCtx, {
          store,
          channel: context.channel,
          canSend,
        });
      }
      return handleTaskAssignedUpdate({ runCtx, args, context, store, canSend });
    });
  }

  async function handleTool(runCtx, toolName, args) {
    if (!active) return { ok: false, error: '任务助手已停用', code: 'disabled' };
    const intent = summaryIntent(runCtx?.text);
    if (intent || toolName === 'task_summary') {
      if (!intent || toolName !== 'task_summary' || !args || typeof args !== 'object' ||
          Array.isArray(args) || Object.keys(args).length) return { ok: false, code: 'forbidden' };
      const owner = isTrustedOwnerRun(runCtx);
      if (!owner && !isTrustedGuestRun(runCtx)) return { ok: false, code: 'forbidden' };
      const { chatId, senderId } = runCtx;
      const canSend = () => active && !runCtx.signal?.aborted && (owner ? isChatEnabled(chatId) :
        isGuestAccessEnabled(chatId) && runCtx.guestAccessCheck?.() === true);
      return withLock(chatId, async () => {
        const store = storage.forChat(chatId);
        if (!canSend()) return { ok: false, code: 'disabled' };
        return withLinks(context, runCtx, async links => {
          const scope = await queryScope(store.read().chats[chatId], runCtx, context, canSend, runCli, links);
          return summarizeTasks({
            group: context.config.groups[chatId], chat: scope.chat, partial: scope.partial, canSend,
            mine: owner && intent !== 'mine' ? null : senderId,
            byPerson: intent === 'assignees',
            readTask: (guid) => readTaskForCheck(guid, canSend, scope.request),
            getMembers: () => context.channel.getChatMembers(chatId, { idType: 'open_id', force: true }),
          });
        });
      }).catch(() => ({ ok: false, code: 'summary_unavailable' }));
    }
    if (isTrustedOwnerRun(runCtx)) return handleOwnerTool(runCtx, toolName, args);
    if (isTrustedGuestRun(runCtx)) return handleGuestTool(runCtx, toolName, args);
    return { ok: false, error: '仅本人可直接在群内使用任务助手', code: 'forbidden' };
  }

  function getEnabledGroups() {
    return Object.entries(configured).filter(([chatId]) => isChatEnabled(chatId));
  }

  function stopClockTimer() {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  }

  function startClockTimer() {
    if (!active || timer !== null) return;
    if (getEnabledGroups().length === 0) return;
    timer = setInterval(() => {
      void tick().catch(() => {});
    }, CHECK_INTERVAL_MS);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  async function readTaskForCheck(guid, canSend, request = id => requestTask(context.channel, id)) {
    if (!canSend()) throw new Error('disabled');
    const parsed = extractTask(await request(guid));
    if (!parsed.ok || parsed.task.guid !== guid) throw new Error('task_lookup_failed');
    return parsed.task;
  }

  async function scheduledRead(guid, canSend) {
    if (availableReads > 0) availableReads--;
    else await new Promise(resolve => waitingReads.push(resolve));
    try {
      return await readTaskForCheck(guid, canSend);
    } finally {
      const next = waitingReads.shift();
      if (next) next();
      else availableReads++;
    }
  }

  function checkChat(chatId, group, now) {
    if (checks.has(chatId)) return checks.get(chatId);
    const operation = withLock(chatId, async () => {
      const canSend = () => active && isChatEnabled(chatId);
      if (!canSend()) return null;
      const store = storage.forChat(chatId);
      const state = store.read();
      const chat = state.chats[chatId] ??= { associations: {}, plans: {} };
      if (!completedHistory.has(chatId)) completedHistory.set(chatId, new Map());
      return checkGroup({
        history: completedHistory.get(chatId), chatId, group, chat, now: now ?? Date.now(), canSend,
        save: () => store.write(state),
        readTask: guid => scheduledRead(guid, canSend),
        sendThread: createThreadTransport({ channel: context.channel, canSend }),
      });
    }).catch(error => ({
      chatId, ok: false, checked: 0, followups: [], reportSent: false,
      error: error?.code === 'state_invalid' ? 'state_invalid' : 'check_failed',
    })).finally(() => {
      checks.delete(chatId);
    });
    checks.set(chatId, operation);
    return operation;
  }

  async function tick(now) {
    if (!active) return { ok: false, disabled: true, groups: 0, results: [] };
    if (now !== undefined && !Number.isFinite(now)) return { ok: false, groups: 0, results: [] };
    // 绑定暂不可读时跳过本次，保留下次检查。每群至多一个在途巡检。
    const jobs = getEnabledGroups().map(([id, group]) => checkChat(id, group, now));
    const results = (await Promise.all(jobs)).filter(Boolean);
    return { ok: true, groups: results.length, results };
  }

  async function shutdown() {
    active = false;
    stopClockTimer();
    await Promise.all(queues.values());
  }

  return {
    start() {
      active = true;
      startClockTimer();
    },
    abort() {
      return shutdown();
    },
    stop() {
      return shutdown();
    },
    onOwnerReply(run, reply) {
      if (!isTrustedOwnerRun(run) || run.pluginId || !active || !isChatEnabled(run.chatId)) return;
      const canSend = () => active && !run.signal?.aborted && isChatEnabled(run.chatId);
      return withLock(run.chatId, () => withLinks(context, run, links =>
        recordReply(run, reply, links, canSend, runCli)));
    },
    toolsForRun,
    handleTool,
    tick,
  };
}
