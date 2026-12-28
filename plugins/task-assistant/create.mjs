import { createHash, randomUUID } from 'node:crypto';
import { isNonEmptyString, parseDueIso, extractTask, classifyError } from './api.mjs';
import { createMemberResolver } from './members.mjs';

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

async function executePlan({ store, links, state, chat, plan, isNew, channel, canSend }) {
  let blocked = false;
  for (const item of plan.items) {
    if (item.status === 'succeeded') {
      const saved = chat.associations[item.taskGuid];
      if (saved && !saved.cancelled) await links.save(saved);
      continue;
    }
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
    try {
      store.write(state);
    } finally {
      if (item.status === 'succeeded') await links.save(chat.associations[item.taskGuid]);
    }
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

export async function handleTaskCreate(runCtx, args, { store, links, channel, canSend }) {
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
  if (!canSend()) return { ok: false, code: 'disabled' };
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
    return executePlan({ store, links, state, chat, plan: existing, isNew: false, channel, canSend });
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
  return executePlan({ store, links, state, chat, plan, isNew: true, channel, canSend });
}
