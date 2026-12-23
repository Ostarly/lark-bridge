import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  TASK_ASSIGNED_QUERY_TOOL,
  TASK_ASSIGNED_UPDATE_TOOL,
  TASK_CONFIRM_DELETE_TOOL,
  TASK_UPDATE_TOOL,
  feedbackForTask,
  handleCancelConfirmation,
  handleTaskAssignedUpdate,
  handleTaskUpdate,
  parseCancelConfirmation,
} from './maintain.mjs';
import { summaryIntent } from '../../src/tasks/intent.js';
import { checkGroup, summarizeTasks } from './checker.mjs';
import { createTaskStore } from './store.mjs';
import { createThreadTransport } from './transport.mjs';

const CHECK_INTERVAL_MS = 5 * 60 * 1000;

const TASK_SUMMARY = Object.freeze({
  name: 'task_summary', description: '汇总本群可见任务，范围和日期由当前消息确定。',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
});

export const guestTools = Object.freeze([
  'task_summary',
  'task_assigned_query',
  'task_assigned_update',
]);

const TASK_CREATE_TOOL = Object.freeze({
  name: 'task_create',
  description:
    '在本群批量创建飞书任务。仅限本人直接群消息使用；人员只能写群成员唯一姓名、我/本人或本轮可信@提及，拒绝任意ID与重名；due 必须是带时区的 ISO 时间（模型按群时区解析，有歧义先追问）。',
  inputSchema: {
    type: 'object',
    properties: {
      items: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            summary: { type: 'string' },
            assignee: { type: 'string' },
            followers: { type: 'array', items: { type: 'string' } },
            due: { type: 'string' },
          },
          required: ['summary', 'assignee', 'due'],
        },
      },
    },
    required: ['items'],
  },
});

const TASK_QUERY_TOOL = Object.freeze({
  name: 'task_query',
  description:
    '回读本群已关联任务的最新状态（逐个按关联任务GUID读取，不接受任意任务GUID）。',
  inputSchema: {
    type: 'object',
    properties: {},
  },
});

const RETRY_UNKNOWN_CODES = new Set([
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNABORTED',
  'EAI_AGAIN',
  'ENOTFOUND',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'ABORT_ERR',
  'ERR_CANCELED',
]);

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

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

function parseDueIso(value) {
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  const match =
    /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})$/.exec(
      raw,
    );
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6] ?? 0);
  if (month < 1 || month > 12 || day < 1 || hour > 23 || minute > 59 || second > 59) {
    return null;
  }
  const maxDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (day > maxDay) return null;
  const tz = match[8];
  if (tz !== 'Z') {
    const offsetHour = Number(tz.slice(1, 3));
    const offsetMinute = Number(tz.slice(4, 6));
    if (offsetHour > 23 || offsetMinute > 59) return null;
  }
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return null;
  return { iso: raw, ms };
}

function queryFeedbackFields(association, task) {
  if (!task) {
    return {
      progress: null,
      eta: null,
      blocked: false,
      blockedReason: null,
      reason: null,
    };
  }
  return feedbackForTask(association, task);
}

function extractTask(response) {
  if (!response || typeof response !== 'object') {
    return { ok: false, definite: false, error: '任务接口响应无效' };
  }
  const httpStatus = Number(
    response.status ?? response.statusCode ?? response.response?.status,
  );
  if (Number.isFinite(httpStatus) && httpStatus >= 500) {
    return { ok: false, definite: false, error: '任务接口结果未知，未自动重试' };
  }
  const nestedData =
    response.data && typeof response.data === 'object' && !Array.isArray(response.data)
      ? response.data
      : null;
  const code = response.code ?? nestedData?.code;
  if (code !== undefined && code !== 0) {
    return { ok: false, definite: true, error: '任务接口失败' };
  }
  const candidates = [
    nestedData?.task,
    response.task,
    nestedData,
    response,
  ];
  for (const candidate of candidates) {
    if (
      candidate &&
      typeof candidate === 'object' &&
      !Array.isArray(candidate) &&
      typeof candidate.guid === 'string' &&
      candidate.guid
    ) {
      return { ok: true, task: candidate };
    }
  }
  return { ok: false, definite: false, error: '任务接口结果未知，未自动重试' };
}

function classifyError(err) {
  const status = Number(err?.status ?? err?.statusCode ?? err?.response?.status);
  if (Number.isFinite(status) && status >= 500) {
    return { status: 'unknown', error: '任务接口结果未知，未自动重试' };
  }
  if (Number.isFinite(status) && status >= 400) {
    return { status: 'failed', error: '任务接口请求失败' };
  }
  const data = err && (err.response?.data ?? err.data);
  if (data && typeof data === 'object' && data.code !== undefined && data.code !== 0) {
    return { status: 'failed', error: '任务接口请求失败' };
  }
  if (err && typeof err.code === 'number' && err.code !== 0) {
    if (err.code >= 500 && err.code < 600) {
      return { status: 'unknown', error: '任务接口结果未知，未自动重试' };
    }
    return { status: 'failed', error: '任务接口请求失败' };
  }
  if (err && typeof err.code === 'string' && RETRY_UNKNOWN_CODES.has(err.code)) {
    return { status: 'unknown', error: '请求结果未知，未自动重试' };
  }
  const message = err && typeof err.message === 'string' ? err.message : '';
  if (/timeout|timed out|超时|abort|network|socket|ECONN|ETIMEDOUT/i.test(message)) {
    return { status: 'unknown', error: '请求结果未知，未自动重试' };
  }
  return { status: 'unknown', error: '请求结果未知，未自动重试' };
}

function fingerprintPlan(items) {
  const source = JSON.stringify(
    items.map((item) => ({
      summary: item.summary,
      assignee: item.assignee.id,
      followers: item.followers.map((follower) => follower.id),
      due: item.due.iso,
    })),
  );
  return createHash('sha256').update(source).digest('hex');
}

function stripItemPayload(item) {
  delete item.summary;
  delete item.assigneeOpenId;
  delete item.followerOpenIds;
  delete item.dueMs;
}

function createMemberResolver({ channel, chatId, runCtx }) {
  let membersPromise = null;

  async function loadMembers() {
    if (!membersPromise) {
      if (!channel || typeof channel.getChatMembers !== 'function') {
        membersPromise = Promise.reject(new Error('missing getChatMembers'));
      } else {
        membersPromise = Promise.resolve().then(() =>
          channel.getChatMembers(chatId, { idType: 'open_id', force: true }),
        );
      }
    }
    return membersPromise;
  }

  async function resolve(raw) {
    const value = typeof raw === 'string' ? raw.trim() : '';
    if (!value) return { ok: false, error: '人员不能为空' };
    if (value === '我' || value === '本人') {
      if (!isNonEmptyString(runCtx.senderId)) {
        return { ok: false, error: '无法确认本人身份' };
      }
      return { ok: true, id: runCtx.senderId, name: value };
    }
    if (/^(ou_|on_|cli_)/i.test(value)) {
      return { ok: false, error: '不接受任意用户ID，请使用群成员姓名、我或可信@提及' };
    }
    if (value.startsWith('@')) {
      const name = value.slice(1).trim();
      if (!name) return { ok: false, error: '@提及缺少姓名，请先确认' };
      const matches = new Map();
      for (const mention of Array.isArray(runCtx.mentions) ? runCtx.mentions : []) {
        if (!mention || typeof mention !== 'object' || mention.isBot === true) continue;
        if (typeof mention.openId !== 'string' || !mention.openId) continue;
        if (mention.name !== name) continue;
        matches.set(mention.openId, { id: mention.openId, name: mention.name });
      }
      if (matches.size === 1) return { ok: true, ...matches.values().next().value };
      if (matches.size > 1) {
        return { ok: false, error: `@${name} 存在多个可信提及，请先确认` };
      }
      return { ok: false, error: `未找到可信@提及「${value}」，请先确认人员` };
    }
    let members;
    try {
      members = await loadMembers();
    } catch {
      return { ok: false, error: '无法读取群成员，请稍后重试或先确认人员' };
    }
    if (!Array.isArray(members)) {
      return { ok: false, error: '无法读取群成员，请稍后重试或先确认人员' };
    }
    const matches = new Map();
    for (const member of members) {
      if (!member || typeof member !== 'object' || member.isBot === true) continue;
      if (typeof member.id !== 'string' || !member.id) continue;
      if (member.name !== value) continue;
      matches.set(member.id, { id: member.id, name: member.name });
    }
    if (matches.size === 0) {
      return { ok: false, error: `群成员中找不到人员「${value}」，请先确认` };
    }
    if (matches.size > 1) {
      return { ok: false, error: `人员「${value}」重名，请先确认` };
    }
    return { ok: true, ...matches.values().next().value };
  }

  return { resolve };
}

async function resolveCreateRequest(args, { channel, chatId, runCtx }) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, error: '参数格式不正确' };
  }
  if (!Array.isArray(args.items) || args.items.length === 0) {
    return { ok: false, error: 'items 必须是非空数组' };
  }
  const resolver = createMemberResolver({ channel, chatId, runCtx });
  const items = [];
  for (const [index, raw] of args.items.entries()) {
    const label = `第 ${index + 1} 项`;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, error: `${label}格式不正确` };
    }
    if (typeof raw.summary !== 'string' || !raw.summary.trim()) {
      return { ok: false, error: `${label}缺少 summary` };
    }
    const assignee = await resolver.resolve(raw.assignee);
    if (!assignee.ok) {
      return { ok: false, error: `${label}负责人：${assignee.error}`, needsClarification: true };
    }
    const followers = [];
    if (raw.followers !== undefined) {
      if (!Array.isArray(raw.followers)) {
        return { ok: false, error: `${label} followers 必须是数组` };
      }
      const seen = new Set([assignee.id]);
      for (const rawFollower of raw.followers) {
        const follower = await resolver.resolve(rawFollower);
        if (!follower.ok) {
          return {
            ok: false,
            error: `${label}关注人：${follower.error}`,
            needsClarification: true,
          };
        }
        if (seen.has(follower.id)) continue;
        seen.add(follower.id);
        followers.push(follower);
      }
    }
    const due = parseDueIso(raw.due);
    if (!due) {
      return {
        ok: false,
        error: `${label}截止时间必须为带时区的 ISO（例如 2026-12-24T10:00:00+08:00），请先确认时区与时间`,
        needsClarification: true,
      };
    }
    items.push({
      index,
      summary: raw.summary.trim(),
      assignee,
      followers,
      due,
    });
  }
  return { ok: true, items };
}

async function executePlan({ store, state, chat, plan, isNew, channel, canSend }) {
  let blocked = false;
  for (const item of plan.items) {
    if (item.status === 'succeeded') continue;
    if (!isNew) {
      if (item.status === 'pending') {
        item.status = 'unknown';
        item.error = '上次执行结果未知，未自动重试';
        stripItemPayload(item);
        store.write(state);
        continue;
      }
      if (item.status === 'unknown') continue;
      if (item.status !== 'ready' && item.status !== 'failed') continue;
    } else if (item.status !== 'ready') {
      continue;
    }
    if (!canSend()) {
      blocked = true;
      break;
    }
    if (
      !isNonEmptyString(item.summary) ||
      !isNonEmptyString(item.assigneeOpenId) ||
      !Array.isArray(item.followerOpenIds) ||
      typeof item.dueMs !== 'number' ||
      typeof item.dueIso !== 'string' ||
      !isNonEmptyString(item.clientToken)
    ) {
      item.status = 'failed';
      item.error = '本地计划信息不完整，未发送';
      stripItemPayload(item);
      store.write(state);
      continue;
    }
    item.status = 'pending';
    item.error = null;
    store.write(state);
    if (!canSend()) {
      item.status = 'ready';
      store.write(state);
      blocked = true;
      break;
    }
    const data = {
      summary: item.summary,
      due: { timestamp: String(item.dueMs), is_all_day: false },
      members: [
        { id: item.assigneeOpenId, type: 'user', role: 'assignee' },
        ...item.followerOpenIds.map((id) => ({ id, type: 'user', role: 'follower' })),
      ],
      client_token: item.clientToken,
    };
    try {
      const response = await channel.rawClient.request({
        method: 'POST',
        url: '/open-apis/task/v2/tasks',
        params: { user_id_type: 'open_id' },
        data,
      });
      const parsed = extractTask(response);
      if (!parsed.ok) {
        item.status = parsed.definite ? 'failed' : 'unknown';
        item.error = parsed.error || (parsed.definite ? '任务接口失败' : '任务接口结果未知，未自动重试');
        if (item.status === 'unknown') stripItemPayload(item);
      } else {
        const dueMs = item.dueMs;
        item.status = 'succeeded';
        item.taskGuid = parsed.task.guid;
        item.url = typeof parsed.task.url === 'string' ? parsed.task.url : null;
        item.error = null;
        chat.associations[parsed.task.guid] = {
          taskGuid: parsed.task.guid,
          url: item.url,
          originalDue: item.dueIso,
          dueMs,
          rootId: plan.rootId ?? null,
          threadId: plan.threadId ?? null,
          messageId: plan.messageId,
          clientToken: item.clientToken,
          createdAt: Date.now(),
        };
        stripItemPayload(item);
      }
    } catch (err) {
      const failure = classifyError(err);
      item.status = failure.status;
      item.error = failure.error;
      if (item.status === 'unknown') stripItemPayload(item);
    }
    store.write(state);
  }

  const items = plan.items.map((item) => ({
    index: item.index,
    status: item.status,
    clientToken: item.clientToken,
    taskGuid: item.taskGuid ?? null,
    url: item.url ?? null,
    originalDue: item.dueIso,
    ...(item.status === 'succeeded'
      ? {}
      : {
          error:
            item.error ||
            (item.status === 'ready'
              ? '任务助手已停用或绑定撤销，未发送'
              : item.status === 'pending'
                ? '任务请求进行中'
                : '任务创建失败'),
        }),
  }));
  const allOk = items.every((item) => item.status === 'succeeded');
  return {
    ok: allOk,
    items,
    ...(allOk
      ? {}
      : {
          error: blocked
            ? '任务助手已停用或绑定撤销，未发送剩余任务'
            : items.some((item) => item.status === 'unknown')
              ? '存在结果未知的任务，未自动重试'
              : items.some((item) => item.status === 'ready' || item.status === 'pending')
                ? '存在未发送或未完成任务'
                : '部分任务创建失败',
        }),
  };
}

async function handleTaskCreate(runCtx, args, { store, channel, canSend }) {
  let state;
  try {
    state = store.read();
  } catch {
    return { ok: false, error: '本地状态不可用，未创建任务', code: 'state_invalid' };
  }
  const chatId = runCtx.chatId;
  const messageId = runCtx.messageId;
  const resolved = await resolveCreateRequest(args, { channel, chatId, runCtx });
  if (!resolved.ok) return resolved;
  const fingerprint = fingerprintPlan(resolved.items);
  const rawChat = state.chats[chatId];
  const chat = rawChat
    ? { associations: rawChat.associations, plans: rawChat.plans }
    : { associations: {}, plans: {} };
  const existing = chat.plans[messageId];
  if (existing) {
    if (existing.fingerprint !== fingerprint) {
      return {
        ok: false,
        error: '同一消息的创建计划已变更，已拒绝',
        code: 'plan_conflict',
      };
    }
    state.chats[chatId] = chat;
    return executePlan({ store, state, chat, plan: existing, isNew: false, channel, canSend });
  }
  const plan = {
    messageId,
    fingerprint,
    rootId: runCtx.rootId ?? null,
    threadId: runCtx.threadId ?? null,
    createdAt: Date.now(),
    items: resolved.items.map((item) => ({
      index: item.index,
      clientToken: randomUUID(),
      summary: item.summary,
      assigneeOpenId: item.assignee.id,
      followerOpenIds: item.followers.map((follower) => follower.id),
      dueIso: item.due.iso,
      dueMs: item.due.ms,
      status: 'ready',
      taskGuid: null,
      url: null,
      error: null,
    })),
  };
  chat.plans[messageId] = plan;
  state.chats[chatId] = chat;
  try {
    store.write(state);
  } catch {
    return { ok: false, error: '状态保存失败，未创建任务' };
  }
  return executePlan({ store, state, chat, plan, isNew: true, channel, canSend });
}

async function handleTaskQuery(runCtx, { store, channel, canSend }) {
  let state;
  try {
    state = store.read();
  } catch {
    return { ok: false, error: '本地状态不可用', code: 'state_invalid' };
  }
  const chat = state.chats[runCtx.chatId];
  const associations =
    chat && chat.associations && typeof chat.associations === 'object'
      ? Object.values(chat.associations)
      : [];
  const tasks = [];
  let allOk = true;
  let blocked = false;
  let rosterPromise = null;
  const getRoster = () => {
    if (!rosterPromise) {
      rosterPromise = (async () => {
        const map = new Map();
        try {
          if (typeof channel.getChatMembers !== 'function') return map;
          const members = await channel.getChatMembers(runCtx.chatId, {
            idType: 'open_id',
            force: true,
          });
          if (!Array.isArray(members)) return map;
          for (const member of members) {
            if (!member || typeof member !== 'object') continue;
            if (member.isBot === true) continue;
            const id =
              typeof member.id === 'string'
                ? member.id
                : typeof member.openId === 'string'
                  ? member.openId
                  : typeof member.open_id === 'string'
                    ? member.open_id
                    : null;
            const name =
              typeof member.name === 'string' && member.name.trim()
                ? member.name.trim()
                : null;
            if (id && name) map.set(id, name);
          }
        } catch {
          // 解析不到群成员时只返回空人员信息，不透出非本群身份。
        }
        return map;
      })();
    }
    return rosterPromise;
  };
  const resolvePeople = (task, role, roster) => {
    const people = [];
    if (!Array.isArray(task.members)) return people;
    const seen = new Set();
    for (const member of task.members) {
      if (!member || typeof member !== 'object' || member.role !== role) continue;
      if (member.type !== undefined && member.type !== 'user') continue;
      if (typeof member.id !== 'string' || seen.has(member.id)) continue;
      const name = roster.get(member.id);
      if (!name) continue;
      seen.add(member.id);
      people.push({ name, isSelf: member.id === runCtx.senderId });
    }
    return people;
  };
  for (const association of associations) {
    if (!association || typeof association.taskGuid !== 'string' || !association.taskGuid) {
      continue;
    }
    if (association.cancelled === true) continue;
    if (!canSend()) {
      blocked = true;
      break;
    }
    try {
      const response = await channel.rawClient.request({
        method: 'GET',
        url: `/open-apis/task/v2/tasks/${encodeURIComponent(association.taskGuid)}`,
        params: { user_id_type: 'open_id' },
      });
      const parsed = extractTask(response);
      if (parsed.ok && parsed.task.guid !== association.taskGuid) {
        allOk = false;
        tasks.push({
          taskGuid: association.taskGuid,
          originalDue: association.originalDue ?? null,
          url: association.url ?? null,
          status: 'failed',
          error: '任务接口返回的任务标识不一致',
          ...queryFeedbackFields(association),
        });
      } else if (parsed.ok) {
        const task = parsed.task;
        const roster = await getRoster();
        const due =
          task.due && typeof task.due === 'object'
            ? {
                timestamp:
                  typeof task.due.timestamp === 'string' ? task.due.timestamp : null,
                is_all_day: Boolean(task.due.is_all_day),
              }
            : null;
        const completedAt =
          typeof task.completed_at === 'string'
            ? task.completed_at
            : typeof task.completed_at === 'number'
              ? String(task.completed_at)
              : null;
        tasks.push({
          taskGuid: association.taskGuid,
          summary: typeof task.summary === 'string' ? task.summary : null,
          due,
          completedAt: completedAt && completedAt !== '0' ? completedAt : null,
          originalDue: association.originalDue ?? null,
          url:
            typeof task.url === 'string' && task.url
              ? task.url
              : association.url ?? null,
          ...queryFeedbackFields(association, task),
          assignees: resolvePeople(task, 'assignee', roster),
          followers: resolvePeople(task, 'follower', roster),
        });
      } else {
        allOk = false;
        tasks.push({
          taskGuid: association.taskGuid,
          originalDue: association.originalDue ?? null,
          url: association.url ?? null,
          status: parsed.definite ? 'failed' : 'unknown',
          error: parsed.error || '读取任务失败',
          ...queryFeedbackFields(association),
        });
      }
    } catch (err) {
      allOk = false;
      const failure = classifyError(err);
      tasks.push({
        taskGuid: association.taskGuid,
        originalDue: association.originalDue ?? null,
        url: association.url ?? null,
        status: failure.status,
        error: failure.error,
        ...queryFeedbackFields(association),
      });
    }
  }
  return {
    ok: allOk,
    tasks,
    ...(allOk
      ? {}
      : { error: blocked ? '任务助手已停用或绑定撤销，未读取剩余任务' : '部分任务读取失败' }),
  };
}

async function handleTaskAssignedQuery(runCtx, { store, channel, canSend }) {
  let state;
  try {
    state = store.read();
  } catch {
    return { ok: false, error: '任务服务暂不可用', code: 'unavailable' };
  }
  const chat = state.chats[runCtx.chatId];
  const associations =
    chat && chat.associations && typeof chat.associations === 'object'
      ? Object.values(chat.associations)
      : [];
  const tasks = [];
  let rosterPromise = null;
  const getRoster = () => {
    if (!rosterPromise) {
      rosterPromise = (async () => {
        const map = new Map();
        try {
          if (typeof channel.getChatMembers !== 'function') return map;
          const members = await channel.getChatMembers(runCtx.chatId, {
            idType: 'open_id',
            force: true,
          });
          if (!Array.isArray(members)) return map;
          for (const member of members) {
            if (!member || typeof member !== 'object' || member.isBot === true) continue;
            const id =
              typeof member.id === 'string'
                ? member.id
                : typeof member.openId === 'string'
                  ? member.openId
                  : typeof member.open_id === 'string'
                    ? member.open_id
                    : null;
            const name =
              typeof member.name === 'string' && member.name.trim()
                ? member.name.trim()
                : null;
            if (id && name) map.set(id, name);
          }
        } catch {
          // 群成员不可解析时不透出姓名或原始 ID。
        }
        return map;
      })();
    }
    return rosterPromise;
  };
  const resolvePeople = (task, role, roster) => {
    const people = [];
    if (!Array.isArray(task.members)) return people;
    const seen = new Set();
    for (const member of task.members) {
      if (!member || typeof member !== 'object' || member.role !== role) continue;
      if (member.type !== undefined && member.type !== 'user') continue;
      if (typeof member.id !== 'string' || seen.has(member.id)) continue;
      const name = roster.get(member.id);
      if (!name) continue;
      seen.add(member.id);
      people.push({ name, isSelf: member.id === runCtx.senderId });
    }
    return people;
  };
  for (const association of associations) {
    if (!association || typeof association.taskGuid !== 'string' || !association.taskGuid) {
      continue;
    }
    if (association.cancelled === true) continue;
    if (!canSend()) {
      return { ok: false, error: '任务助手已停用或绑定已撤销', code: 'disabled' };
    }
    let response;
    try {
      response = await channel.rawClient.request({
        method: 'GET',
        url: `/open-apis/task/v2/tasks/${encodeURIComponent(association.taskGuid)}`,
        params: { user_id_type: 'open_id' },
      });
    } catch {
      if (!canSend()) {
        return { ok: false, error: '任务助手已停用或绑定已撤销', code: 'disabled' };
      }
      continue;
    }
    if (!canSend()) {
      return { ok: false, error: '任务助手已停用或绑定已撤销', code: 'disabled' };
    }
    const parsed = extractTask(response);
    if (!parsed.ok || parsed.task.guid !== association.taskGuid) continue;
    const task = parsed.task;
    if (
      typeof task.summary !== 'string' ||
      !task.summary.trim() ||
      !Array.isArray(task.members)
    ) {
      continue;
    }
    if (task.completed_at === undefined || task.completed_at === null) continue;
    if (!task.due || typeof task.due !== 'object') continue;
    const dueRaw = task.due.timestamp;
    const dueMs =
      typeof dueRaw === 'number'
        ? dueRaw
        : typeof dueRaw === 'string' && /^\d+$/.test(dueRaw.trim())
          ? Number(dueRaw.trim())
          : typeof dueRaw === 'string'
            ? Date.parse(dueRaw)
            : NaN;
    if (!Number.isFinite(dueMs)) continue;
    const visible = task.members.some(
      (member) =>
        member &&
        typeof member === 'object' &&
        typeof member.id === 'string' &&
        member.id === runCtx.senderId &&
        /^ou_/.test(member.id) &&
        (member.type === undefined || member.type === 'user') &&
        (member.role === 'assignee' || member.role === 'follower'),
    );
    if (!visible) continue;
    const roster = await getRoster();
    if (!canSend()) {
      return { ok: false, error: '任务助手已停用或绑定已撤销', code: 'disabled' };
    }
    const completedRaw = task.completed_at;
    const completedAt =
      completedRaw === '0' || completedRaw === 0 || completedRaw === ''
        ? null
        : typeof completedRaw === 'string'
          ? completedRaw
          : typeof completedRaw === 'number'
            ? String(completedRaw)
            : null;
    tasks.push({
      taskGuid: association.taskGuid,
      summary: task.summary.trim(),
      due: {
        timestamp:
          typeof dueRaw === 'string' ? dueRaw : String(dueRaw),
        is_all_day: Boolean(task.due.is_all_day),
      },
      completedAt,
      originalDue: association.originalDue ?? null,
      url:
        typeof task.url === 'string' && task.url
          ? task.url
          : association.url ?? null,
      ...queryFeedbackFields(association, task),
      assignees: resolvePeople(task, 'assignee', roster),
      followers: resolvePeople(task, 'follower', roster),
    });
  }
  if (!canSend()) {
    return { ok: false, error: '任务助手已停用或绑定已撤销', code: 'disabled' };
  }
  return { ok: true, tasks };
}

export function createPlugin(context) {
  const store = createTaskStore(context.stateDir, {
    appId: context.appId,
    profile: context.profile,
  });
  const queues = new Map();
  const activeOps = new Set();
  let active = true;
  let timer = null;
  let tickPromise = null;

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
    const groups =
      context.config &&
      typeof context.config === 'object' &&
      context.config.groups &&
      typeof context.config.groups === 'object' &&
      !Array.isArray(context.config.groups)
        ? context.config.groups
        : null;
    const group = groups ? groups[chatId] : null;
    if (!group || typeof group !== 'object' || group.enabled !== true) return false;
    try {
      const bindingFile = join(
        context.rootDir,
        'task-assistant',
        'bindings',
        'groups.json',
      );
      const bindings = JSON.parse(readFileSync(bindingFile, 'utf8'));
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
    const groups =
      context.config &&
      typeof context.config === 'object' &&
      context.config.groups &&
      typeof context.config.groups === 'object' &&
      !Array.isArray(context.config.groups)
        ? context.config.groups
        : null;
    const group = groups ? groups[chatId] : null;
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
    const operation = withLock('state', async () => {
      if (!active || !isChatEnabled(runCtx.chatId)) {
        return { ok: false, error: '任务助手已停用或绑定已撤销', code: 'disabled' };
      }
      const canSend = () => active && isChatEnabled(runCtx.chatId);
      if (confirmCode) {
        return handleCancelConfirmation({ runCtx, code: confirmCode, context, store, canSend });
      }
      if (toolName === 'task_create') {
        return handleTaskCreate(runCtx, args, { store, channel: context.channel, canSend });
      }
      if (toolName === 'task_query') {
        return handleTaskQuery(runCtx, { store, channel: context.channel, canSend });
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
    activeOps.add(operation);
    const cleanup = () => activeOps.delete(operation);
    operation.then(cleanup, cleanup);
    return operation;
  }

  async function handleGuestTool(runCtx, toolName, args) {
    if (toolName !== 'task_assigned_query' && toolName !== 'task_assigned_update') {
      return { ok: false, error: '访客仅可使用本人任务查询或更新', code: 'forbidden' };
    }
    const externalAccessAllowed = () => {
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
    const operation = withLock('state', async () => {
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
    activeOps.add(operation);
    const cleanup = () => activeOps.delete(operation);
    operation.then(cleanup, cleanup);
    return operation;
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
      const canSend = () => active && (owner ? isChatEnabled(chatId) :
        isGuestAccessEnabled(chatId) && runCtx.guestAccessCheck?.() === true);
      const operation = withLock('state', async () => {
        if (!canSend()) return { ok: false, code: 'disabled' };
        const chat = store.read().chats[chatId] ?? {};
        return summarizeTasks({
          group: context.config.groups[chatId], chat, canSend,
          mine: owner && intent !== 'mine' ? null : senderId,
          byPerson: intent === 'assignees',
          readTask: (guid) => readTaskForCheck(guid, canSend),
          getMembers: () => context.channel.getChatMembers(chatId, { idType: 'open_id', force: true }),
        });
      }).catch(() => ({ ok: false, code: 'summary_unavailable' }));
      activeOps.add(operation);
      try { return await operation; } finally { activeOps.delete(operation); }
    }
    if (isTrustedOwnerRun(runCtx)) return handleOwnerTool(runCtx, toolName, args);
    if (isTrustedGuestRun(runCtx)) return handleGuestTool(runCtx, toolName, args);
    return { ok: false, error: '仅本人可直接在群内使用任务助手', code: 'forbidden' };
  }

  function getEnabledGroups() {
    const groups =
      context.config &&
      typeof context.config === 'object' &&
      context.config.groups &&
      typeof context.config.groups === 'object' &&
      !Array.isArray(context.config.groups)
        ? context.config.groups
        : null;
    if (!groups) return [];
    return Object.entries(groups).filter(
      ([chatId, group]) =>
        group &&
        typeof group === 'object' &&
        group.enabled === true &&
        isChatEnabled(chatId),
    );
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
      void tick(Date.now()).catch(() => {});
    }, CHECK_INTERVAL_MS);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  async function readTaskForCheck(guid, canSend) {
    if (!canSend()) throw new Error('disabled');
    const response = await context.channel.rawClient.request({
      method: 'GET',
      url: `/open-apis/task/v2/tasks/${encodeURIComponent(guid)}`,
      params: { user_id_type: 'open_id' },
    });
    if (!response || typeof response !== 'object') throw new Error('task_lookup_failed');
    const status = Number(
      response.status ?? response.statusCode ?? response.response?.status,
    );
    if (Number.isFinite(status) && status >= 400) throw new Error('task_lookup_failed');
    const code = response.code ?? response.data?.code;
    if (code !== undefined && code !== null && code !== '' && Number(code) !== 0) {
      throw new Error('task_lookup_failed');
    }
    const task = response.data?.task ?? response.task ?? response.data;
    if (!task || typeof task !== 'object') throw new Error('task_missing');
    return task;
  }

  function tick(now = Date.now()) {
    if (tickPromise) return tickPromise;
    if (!active) {
      return Promise.resolve({ ok: false, disabled: true, groups: 0, results: [] });
    }
    const operation = withLock('state', async () => {
      if (!active) return { ok: false, disabled: true, groups: 0, results: [] };
      if (!Number.isFinite(now)) return { ok: false, groups: 0, results: [] };
      const groups = getEnabledGroups();
      if (groups.length === 0) {
        stopClockTimer();
        return { ok: true, groups: 0, results: [] };
      }
      const results = [];
      for (const [chatId, group] of groups) {
        if (!active || !isChatEnabled(chatId)) continue;
        let state;
        try {
          state = store.read();
        } catch {
          results.push({
            chatId,
            ok: false,
            error: 'state_invalid',
            checked: 0,
            followups: [],
            reportSent: false,
          });
          continue;
        }
        if (!state.chats[chatId]) state.chats[chatId] = { associations: {}, plans: {} };
        const chat = state.chats[chatId];
        if (!chat.associations || typeof chat.associations !== 'object') chat.associations = {};
        if (!chat.plans || typeof chat.plans !== 'object') chat.plans = {};
        const canSend = () => active && isChatEnabled(chatId);
        const save = () => {
          store.write(state);
        };
        const readTask = (guid) => readTaskForCheck(guid, canSend);
        const sendThread = createThreadTransport({
          channel: context.channel,
          canSend,
        });
        try {
          const checked = await checkGroup({
            chatId,
            group,
            chat,
            now,
            canSend,
            save,
            readTask,
            sendThread,
          });
          results.push({ ...checked, chatId });
        } catch {
          results.push({
            chatId,
            ok: false,
            checked: 0,
            followups: [],
            reportSent: false,
          });
        }
      }
      return { ok: true, groups: results.length, results };
    });
    activeOps.add(operation);
    const cleanup = () => activeOps.delete(operation);
    operation.then(cleanup, cleanup);
    tickPromise = operation.finally(() => {
      tickPromise = null;
    });
    return tickPromise;
  }

  async function shutdown() {
    active = false;
    stopClockTimer();
    await Promise.allSettled([...activeOps]);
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
    toolsForRun,
    handleTool,
    tick,
  };
}
