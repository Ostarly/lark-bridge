import {
  isNonEmptyString,
  parseDueIso,
  apiResult,
  classifyError,
  readState,
  writeState,
  liveGet,
} from './api.mjs';
import { sameTaskTopic, feedbackLocalForUpdate } from './feedback.mjs';

function getUserOpenIdMember(member, senderId) {
  return Boolean(
    member &&
      typeof member === 'object' &&
      typeof member.id === 'string' &&
      member.id === senderId &&
      /^ou_/.test(member.id) &&
      (member.type === undefined || member.type === 'user'),
  );
}

function getGuestAssignees(task) {
  if (!task || !Array.isArray(task.members)) return [];
  const seen = new Set();
  const assignees = [];
  for (const member of task.members) {
    if (!member || typeof member !== 'object' || member.role !== 'assignee') continue;
    if (typeof member.id !== 'string' || !/^ou_/.test(member.id) || seen.has(member.id)) {
      continue;
    }
    if (member.type !== undefined && member.type !== 'user') continue;
    seen.add(member.id);
    assignees.push({ id: member.id, name: typeof member.name === 'string' ? member.name : null });
  }
  return assignees;
}

export async function handleTaskAssignedUpdate({ runCtx, args, context, store, canSend }) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, error: '参数格式不正确' };
  }
  if (!isNonEmptyString(args.taskGuid)) {
    return { ok: false, error: '缺少 taskGuid' };
  }
  if (args.action !== 'feedback' && args.action !== 'complete') {
    return { ok: false, error: '成员仅可反馈或完成', code: 'action_not_allowed' };
  }
  const action = args.action;
  const invisibleDenied = () => ({
    ok: false,
    error: '仅当前负责人本人可操作',
    code: 'not_assignee',
  });
  let feedback = null;
  if (action === 'feedback') {
    let progress = null;
    if (args.progress !== undefined) {
      if (typeof args.progress !== 'string' || !args.progress.trim()) {
        return { ok: false, error: 'progress 必须为非空字符串' };
      }
      progress = args.progress.trim();
    }
    let eta = null;
    if (args.eta !== undefined) {
      eta = parseDueIso(args.eta);
      if (!eta) {
        return {
          ok: false,
          error: 'ETA 必须为带时区的 ISO（例如 2026-12-24T10:00:00+08:00），请先确认时区与时间',
          needsClarification: true,
        };
      }
    }
    let blocked;
    if (args.blocked !== undefined) {
      if (typeof args.blocked !== 'boolean') {
        return { ok: false, error: 'blocked 必须为布尔值' };
      }
      blocked = args.blocked;
    }
    const rawReason = args.reason ?? args.blockedReason ?? args.blocked_reason;
    let reason = null;
    if (rawReason !== undefined) {
      if (typeof rawReason !== 'string' || !rawReason.trim()) {
        return { ok: false, error: '阻塞原因必须为非空字符串' };
      }
      reason = rawReason.trim();
    }
    if (progress === null && eta === null && blocked === undefined && reason === null) {
      return { ok: false, error: '请提供 progress、eta 或 blocked 及原因' };
    }
    if (blocked === true && reason === null) {
      return { ok: false, error: '反馈阻塞时必须说明原因', needsClarification: true };
    }
    if (blocked === false && reason !== null) {
      return { ok: false, error: 'blocked=false 时不能同时提供阻塞原因' };
    }
    feedback = { progress, eta, blocked, reason };
  }
  const taskGuid = args.taskGuid.trim();
  const loaded = readState(store);
  if (!loaded.ok) {
    return { ok: false, error: '任务服务暂不可用', code: 'unavailable' };
  }
  const { state } = loaded;
  const chat = state.chats[runCtx.chatId];
  const association =
    chat && chat.associations && typeof chat.associations === 'object'
      ? chat.associations[taskGuid]
      : null;
  if (!association || association.cancelled === true) {
    return invisibleDenied();
  }
  if (!canSend()) {
    return { ok: false, error: '任务助手已停用或绑定已撤销', code: 'disabled' };
  }
  const live = await liveGet({ taskGuid, context, canSend });
  if (!live.ok) {
    return invisibleDenied();
  }
  if (!canSend()) {
    return { ok: false, error: '任务助手已停用或绑定已撤销', code: 'disabled' };
  }
  if (action === 'feedback') {
    const isAssignee = Array.isArray(live.task.members)
      ? live.task.members.some(
          (member) =>
            member &&
            typeof member === 'object' &&
            member.role === 'assignee' &&
            getUserOpenIdMember(member, runCtx.senderId),
        )
      : false;
    if (!isAssignee) {
      return invisibleDenied();
    }
    if (!sameTaskTopic(association, runCtx)) {
      return { ok: false, error: '仅可在本人任务原话题内反馈', code: 'not_same_topic' };
    }
    if (!canSend()) {
      return { ok: false, error: '任务助手已停用或绑定已撤销', code: 'disabled' };
    }
    const local = feedbackLocalForUpdate(association, live.task, runCtx.senderId);
    if (feedback.progress !== null) local.progress = feedback.progress;
    if (feedback.eta !== null) {
      local.eta = feedback.eta.iso;
      local.etaMs = feedback.eta.ms;
    }
    if (feedback.blocked === false) {
      local.blocked = false;
      delete local.blockedReason;
      delete local.reason;
    } else if (feedback.blocked === true || feedback.reason !== null) {
      local.blocked = true;
      if (feedback.reason !== null) {
        local.blockedReason = feedback.reason;
        local.reason = feedback.reason;
      }
    }
    local.feedbackAt = Date.now();
    local.feedbackBy = runCtx.senderId;
    association.local = local;
    if (!writeState(store, state)) {
      return { ok: false, error: '状态保存失败', code: 'state_invalid' };
    }
    const reason =
      typeof local.blockedReason === 'string' && local.blockedReason
        ? local.blockedReason
        : null;
    return {
      ok: true,
      action,
      taskGuid,
      progress: typeof local.progress === 'string' ? local.progress : null,
      eta: typeof local.eta === 'string' ? local.eta : null,
      blocked: local.blocked === true,
      blockedReason: reason,
      reason,
    };
  }

  const assignees = getGuestAssignees(live.task);
  if (!assignees.some((assignee) => assignee.id === runCtx.senderId)) {
    return invisibleDenied();
  }
  if (assignees.length > 1) {
    return {
      ok: false,
      error: '多负责人任务不能由成员直接完成',
      needsClarification: true,
      code: 'multiple_assignees',
    };
  }
  if (assignees.length !== 1 || assignees[0].id !== runCtx.senderId) {
    return invisibleDenied();
  }
  if (!canSend()) {
    return { ok: false, error: '任务助手已停用或绑定已撤销', code: 'disabled' };
  }
  const currentCompleted = live.task.completed_at ?? live.task.completedAt ?? '0';
  if (currentCompleted && String(currentCompleted) !== '0') {
    return {
      ok: true,
      action,
      taskGuid,
      completedAt: String(currentCompleted),
      alreadyCompleted: true,
    };
  }
  const completedAt = String(Date.now());
  try {
    const response = await context.channel.rawClient.request({
      method: 'PATCH',
      url: `/open-apis/task/v2/tasks/${encodeURIComponent(taskGuid)}`,
      params: { user_id_type: 'open_id' },
      data: { task: { completed_at: completedAt }, update_fields: ['completed_at'] },
    });
    const result = apiResult(response);
    if (!result.ok) {
      return {
        ok: false,
        action,
        status: result.status,
        error: result.status === 'unknown' ? '完成结果未知，未自动重试' : '完成失败',
      };
    }
    return { ok: true, action, taskGuid, completedAt };
  } catch (err) {
    const failure = classifyError(err);
    return {
      ok: false,
      action,
      status: failure.status,
      error: failure.status === 'unknown' ? '完成结果未知，未自动重试' : '完成失败',
    };
  }
}
