import { randomBytes } from 'node:crypto';
import { apiResult, classifyError, readState, writeState, liveGet } from './api.mjs';

const DEFAULT_CONFIRM_TTL_MS = 5 * 60 * 1000;
const CONFIRM_RE = /^确认删除 ([A-Z0-9]{6})$/;

function taskSnapshot(task) {
  const due =
    task.due && typeof task.due === 'object'
      ? {
          timestamp:
            typeof task.due.timestamp === 'string'
              ? task.due.timestamp
              : task.due.timestamp != null
                ? String(task.due.timestamp)
                : '',
          is_all_day: Boolean(task.due.is_all_day),
        }
      : null;
  const members = Array.isArray(task.members)
    ? task.members
        .filter((member) => member && typeof member === 'object')
        .map((member) => ({
          id: typeof member.id === 'string' ? member.id : '',
          type: typeof member.type === 'string' ? member.type : 'user',
          role: typeof member.role === 'string' ? member.role : '',
        }))
        .sort((a, b) => `${a.role}:${a.id}`.localeCompare(`${b.role}:${b.id}`))
    : [];
  const completedAt = task.completed_at ?? task.completedAt ?? '0';
  const updatedAt = task.updated_at ?? task.updatedAt ?? null;
  return {
    summary: typeof task.summary === 'string' ? task.summary : '',
    due,
    members,
    completedAt: String(completedAt),
    updatedAt: updatedAt == null ? null : String(updatedAt),
  };
}

function previewAssignee(task) {
  const members = Array.isArray(task.members) ? task.members : [];
  const assignees = members
    .filter((member) => member && member.role === 'assignee')
    .map((member) =>
      typeof member.name === 'string' && member.name
        ? member.name
        : typeof member.id === 'string'
          ? member.id
          : '',
    )
    .filter(Boolean);
  return assignees.length > 0 ? assignees.join('、') : '未指定';
}

function previewDue(task) {
  if (!task.due || typeof task.due !== 'object') return null;
  const value = task.due.timestamp;
  return typeof value === 'string' ? value : value != null ? String(value) : null;
}

function sameTopic(pending, runCtx) {
  const pendingThread = pending.threadId ?? null;
  const confirmThread = runCtx.threadId ?? null;
  if (pendingThread !== null) {
    // 原请求已在话题中：必须同 threadId 且同话题根。
    return confirmThread === pendingThread && runCtx.rootId === pending.rootId;
  }
  // 原请求是顶层消息（无 threadId）：只接受 rootId 指向原请求 om_ 消息的后续
  // （可在该消息下新开话题带 threadId），不允许两个无关顶层消息互相确认。
  return runCtx.rootId === pending.requestMessageId;
}

function generateCode(used) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const bytes = randomBytes(6);
    let code = '';
    for (let i = 0; i < 6; i += 1) code += alphabet[bytes[i] % alphabet.length];
    if (!used.has(code)) return code;
  }
  return randomBytes(4).toString('hex').toUpperCase().slice(0, 6);
}

export function parseCancelConfirmation(text) {
  if (typeof text !== 'string') return null;
  const match = CONFIRM_RE.exec(text.trim());
  return match ? match[1] : null;
}

export function requestCancel({ action, taskGuid, live, association, runCtx, store, state, context }) {
  // cancel_request：只生成预览与短确认码，不删除任务。
  const snapshot = taskSnapshot(live.task);
  const now = Date.now();
  const configuredTtl = Number(context.config?.confirmTtlMs);
  const ttl =
    Number.isFinite(configuredTtl) && configuredTtl > 0
      ? configuredTtl
      : DEFAULT_CONFIRM_TTL_MS;
  const code = generateCode(store.pendingCancelCodes());
  const updatedAt = live.task.updated_at ?? live.task.updatedAt ?? null;
  const pending = {
    code,
    appId: context.appId,
    profile: context.profile,
    chatId: runCtx.chatId,
    taskGuid,
    requesterId: runCtx.senderId,
    requestMessageId: runCtx.messageId,
    rootId: runCtx.rootId ?? null,
    threadId: runCtx.threadId ?? null,
    snapshot,
    updatedAt: updatedAt == null ? null : String(updatedAt),
    createdAt: now,
    expiresAt: now + ttl,
  };
  association.pendingCancel = pending;
  if (!writeState(store, state)) {
    return { ok: false, action, taskGuid, error: '状态保存失败', code: 'state_invalid' };
  }
  return {
    ok: true,
    action,
    taskGuid,
    confirmationCode: code,
    expiresAt: pending.expiresAt,
    preview: {
      taskGuid,
      title: snapshot.summary,
      assignee: previewAssignee(live.task),
      due: previewDue(live.task),
      impact: '将删除该飞书任务，并停止催办、跳过后续查询，不计为已完成。',
    },
  };
}

export async function handleCancelConfirmation({ runCtx, code, context, store, canSend }) {
  const loaded = readState(store);
  if (!loaded.ok) return { ...loaded, action: 'cancel_confirm' };
  const { state } = loaded;
  const chat = state.chats[runCtx.chatId];
  let association = null;
  if (chat && chat.associations && typeof chat.associations === 'object') {
    for (const candidate of Object.values(chat.associations)) {
      if (candidate && candidate.pendingCancel && candidate.pendingCancel.code === code) {
        association = candidate;
        break;
      }
    }
  }
  if (!association) {
    return {
      ok: false,
      action: 'cancel_confirm',
      error: '确认码无效、已使用或不属于本群',
      code: 'cancel_invalid',
    };
  }
  const pending = association.pendingCancel;
  const taskGuid = association.taskGuid;
  if (
    pending.appId !== context.appId ||
    pending.profile !== context.profile ||
    pending.chatId !== runCtx.chatId ||
    pending.taskGuid !== taskGuid
  ) {
    return { ok: false, action: 'cancel_confirm', taskGuid, error: '取消确认绑定不匹配', code: 'cancel_forbidden' };
  }
  if (pending.requesterId !== runCtx.senderId) {
    return { ok: false, action: 'cancel_confirm', taskGuid, error: '确认人必须为原请求人本人', code: 'cancel_forbidden' };
  }
  if (runCtx.messageId === pending.requestMessageId) {
    return { ok: false, action: 'cancel_confirm', taskGuid, error: '不能与取消请求同一消息确认', code: 'cancel_forbidden' };
  }
  if (!sameTopic(pending, runCtx)) {
    return { ok: false, action: 'cancel_confirm', taskGuid, error: '确认必须在原话题内进行', code: 'cancel_forbidden' };
  }
  if (Date.now() > pending.expiresAt) {
    delete association.pendingCancel;
    writeState(store, state);
    return { ok: false, action: 'cancel_confirm', taskGuid, error: '确认码已过期，请重新发起取消请求', code: 'cancel_expired' };
  }
  if (!canSend()) {
    return { ok: false, action: 'cancel_confirm', taskGuid, error: '任务助手已停用或绑定已撤销', code: 'disabled' };
  }
  const live = await liveGet({ taskGuid, context, canSend });
  if (!live.ok) {
    return { ok: false, action: 'cancel_confirm', taskGuid, status: live.status, error: live.error };
  }
  if (Date.now() > pending.expiresAt) {
    delete association.pendingCancel;
    writeState(store, state);
    return { ok: false, action: 'cancel_confirm', taskGuid, error: '确认码已过期，请重新发起取消请求', code: 'cancel_expired' };
  }
  if (!canSend()) {
    return { ok: false, action: 'cancel_confirm', taskGuid, error: '任务助手已停用或绑定已撤销', code: 'disabled' };
  }
  const currentUpdatedAt = live.task.updated_at ?? live.task.updatedAt ?? null;
  if (
    (pending.updatedAt ?? null) !== (currentUpdatedAt == null ? null : String(currentUpdatedAt))
  ) {
    delete association.pendingCancel;
    writeState(store, state);
    return { ok: false, action: 'cancel_confirm', taskGuid, error: '任务版本已变化，取消已拒绝', code: 'cancel_changed' };
  }
  const currentSnapshot = taskSnapshot(live.task);
  if (JSON.stringify(currentSnapshot) !== JSON.stringify(pending.snapshot)) {
    delete association.pendingCancel;
    writeState(store, state);
    return { ok: false, action: 'cancel_confirm', taskGuid, error: '任务内容已变更，取消已拒绝', code: 'cancel_changed' };
  }

  // 原子消费待确认记录（单文件串行锁内先落盘再 DELETE）。
  delete association.pendingCancel;
  if (!writeState(store, state)) {
    return { ok: false, action: 'cancel_confirm', taskGuid, error: '状态保存失败，未删除任务', code: 'state_invalid' };
  }
  if (!canSend()) {
    association.pendingCancel = pending;
    writeState(store, state);
    return { ok: false, action: 'cancel_confirm', taskGuid, error: '任务助手已停用或绑定已撤销', code: 'disabled' };
  }
  try {
    const response = await context.channel.rawClient.request({
      method: 'DELETE',
      url: `/open-apis/task/v2/tasks/${encodeURIComponent(taskGuid)}`,
      params: { user_id_type: 'open_id' },
    });
    const result = apiResult(response);
    if (!result.ok) {
      return {
        ok: false,
        action: 'cancel_confirm',
        taskGuid,
        status: result.status,
        error: result.status === 'unknown' ? '删除结果未知，未自动重试，请先回读核对' : '删除任务失败，未确认成功',
      };
    }
    association.cancelled = true;
    association.followupStopped = true;
    association.cancelledAt = Date.now();
    association.cancelAudit = {
      appId: context.appId,
      profile: context.profile,
      chatId: runCtx.chatId,
      taskGuid,
      requestMessageId: pending.requestMessageId,
      confirmMessageId: runCtx.messageId,
      confirmedAt: Date.now(),
    };
    if (!writeState(store, state)) {
      return {
        ok: false,
        action: 'cancel_confirm',
        taskGuid,
        deleted: true,
        stateSaved: false,
        code: 'state_save_failed',
        error: '任务已删除，但本地状态保存失败，请人工核对，禁止重复删除',
      };
    }
    return { ok: true, action: 'cancel_confirm', taskGuid, deleted: true, cancelled: true };
  } catch (err) {
    const failure = classifyError(err);
    return {
      ok: false,
      action: 'cancel_confirm',
      taskGuid,
      status: failure.status,
      error:
        failure.status === 'unknown'
          ? '删除结果未知，未自动重试，请先回读核对'
          : '删除任务失败，未确认成功',
    };
  }
}
