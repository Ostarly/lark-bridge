import {
  isNonEmptyString,
  parseDueIso,
  apiResult,
  classifyError,
  readState,
  writeState,
  liveGet,
} from './api.mjs';
import { changeMembers } from './members.mjs';
import { sameTaskTopic, isCurrentAssignee, feedbackLocalForUpdate } from './feedback.mjs';
import { requestCancel } from './cancel.mjs';

function normalizeAction(raw) {
  const value = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (['complete', 'completed', '完成'].includes(value)) return 'complete';
  if (['reschedule', 'reschedule_task', '改期'].includes(value)) return 'reschedule';
  if (['stop_followup', 'stop', 'stop_reminder', '停止催办'].includes(value)) return 'stop_followup';
  if (['feedback', '反馈'].includes(value)) return 'feedback';
  if (['reassign', '改派'].includes(value)) return 'reassign';
  if (['add_follower', '添加关注人', 'follow'].includes(value)) return 'add_follower';
  if (['cancel_request', 'request_cancel', 'cancel', '取消请求'].includes(value)) {
    return 'cancel_request';
  }
  return null;
}

export async function handleTaskUpdate({
  runCtx,
  args,
  context,
  store,
  canSend,
  resolveTarget,
}) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return { ok: false, error: '参数格式不正确' };
  }
  if (!isNonEmptyString(args.taskGuid)) {
    return { ok: false, error: '缺少 taskGuid' };
  }
  const action = normalizeAction(args.action);
  if (!action) {
    return { ok: false, error: '不支持的 action' };
  }
  let due = null;
  let feedback = null;
  let targetValue = null;
  if (action === 'reschedule') {
    due = parseDueIso(args.due);
    if (!due) {
      return {
        ok: false,
        action,
        error: '截止时间必须为带时区的 ISO（例如 2026-12-24T10:00:00+08:00），请先确认时区与时间',
        needsClarification: true,
      };
    }
  }
  if (action === 'feedback') {
    let progress = null;
    if (args.progress !== undefined) {
      if (typeof args.progress !== 'string' || !args.progress.trim()) {
        return { ok: false, action, error: 'progress 必须为非空字符串' };
      }
      progress = args.progress.trim();
    }
    let eta = null;
    if (args.eta !== undefined) {
      eta = parseDueIso(args.eta);
      if (!eta) {
        return {
          ok: false,
          action,
          error: 'ETA 必须为带时区的 ISO（例如 2026-12-24T10:00:00+08:00），请先确认时区与时间',
          needsClarification: true,
        };
      }
    }
    let blocked;
    if (args.blocked !== undefined) {
      if (typeof args.blocked !== 'boolean') {
        return { ok: false, action, error: 'blocked 必须为布尔值' };
      }
      blocked = args.blocked;
    }
    const rawReason = args.reason ?? args.blockedReason ?? args.blocked_reason;
    let reason = null;
    if (rawReason !== undefined) {
      if (typeof rawReason !== 'string' || !rawReason.trim()) {
        return { ok: false, action, error: '阻塞原因必须为非空字符串' };
      }
      reason = rawReason.trim();
    }
    if (progress === null && eta === null && blocked === undefined && reason === null) {
      return { ok: false, action, error: '请提供 progress、eta 或 blocked 及原因' };
    }
    if (blocked === true && reason === null) {
      return {
        ok: false,
        action,
        error: '反馈阻塞时必须说明原因',
        needsClarification: true,
      };
    }
    if (blocked === false && reason !== null) {
      return { ok: false, action, error: 'blocked=false 时不能同时提供阻塞原因' };
    }
    feedback = { progress, eta, blocked, reason };
  }
  if (action === 'reassign' || action === 'add_follower') {
    const rawTarget =
      args.target ??
      (action === 'add_follower'
        ? args.follower
        : args.assignee ?? args.member);
    if (!isNonEmptyString(rawTarget)) {
      return { ok: false, action, error: '缺少目标成员', needsClarification: true };
    }
    targetValue = rawTarget.trim();
  }
  const loaded = readState(store);
  if (!loaded.ok) return { ...loaded, action };
  const { state } = loaded;
  const taskGuid = args.taskGuid.trim();
  const chat = state.chats[runCtx.chatId];
  const association =
    chat && chat.associations && typeof chat.associations === 'object'
      ? chat.associations[taskGuid]
      : null;
  if (!association) {
    if (action === 'feedback') {
      return { ok: false, error: '仅当前负责人本人可操作', code: 'not_assignee' };
    }
    return { ok: false, action, taskGuid, error: '仅可操作本群已关联任务', code: 'not_associated' };
  }
  if (association.cancelled === true) {
    if (action === 'feedback') {
      return { ok: false, error: '仅当前负责人本人可操作', code: 'not_assignee' };
    }
    return { ok: false, action, taskGuid, error: '任务已取消', code: 'cancelled' };
  }
  if (!canSend()) {
    return { ok: false, action, taskGuid, error: '任务助手已停用或绑定已撤销', code: 'disabled' };
  }
  const live = await liveGet({ taskGuid, context, canSend });
  if (!live.ok) {
    if (action === 'feedback') {
      return { ok: false, error: '仅当前负责人本人可操作', code: 'not_assignee' };
    }
    return { ok: false, action, taskGuid, status: live.status, error: live.error };
  }
  if (!canSend()) {
    return { ok: false, action, taskGuid, error: '任务助手已停用或绑定已撤销', code: 'disabled' };
  }

  if (action === 'reassign' || action === 'add_follower') {
    return changeMembers({ action, taskGuid, targetValue, resolveTarget, context, canSend,
      state, store, association, live });
  }

  if (action === 'complete') {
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
        return { ok: false, action, taskGuid, status: result.status, error: result.error };
      }
      return { ok: true, action, taskGuid, completedAt };
    } catch (err) {
      const failure = classifyError(err);
      return { ok: false, action, taskGuid, status: failure.status, error: failure.error };
    }
  }

  if (action === 'reschedule') {
    try {
      const response = await context.channel.rawClient.request({
        method: 'PATCH',
        url: `/open-apis/task/v2/tasks/${encodeURIComponent(taskGuid)}`,
        params: { user_id_type: 'open_id' },
        data: {
          task: { due: { timestamp: String(due.ms), is_all_day: false } },
          update_fields: ['due'],
        },
      });
      const result = apiResult(response);
      if (!result.ok) {
        return { ok: false, action, taskGuid, status: result.status, error: result.error };
      }
      association.currentDue = due.iso;
      association.currentDueMs = due.ms;
      if (!writeState(store, state)) {
        return { ok: false, action, taskGuid, error: '状态保存失败', code: 'state_invalid' };
      }
      return {
        ok: true,
        action,
        taskGuid,
        originalDue: association.originalDue ?? null,
        currentDue: due.iso,
      };
    } catch (err) {
      const failure = classifyError(err);
      return { ok: false, action, taskGuid, status: failure.status, error: failure.error };
    }
  }

  if (action === 'stop_followup') {
    association.followupStopped = true;
    association.followupStoppedAt = Date.now();
    if (!writeState(store, state)) {
      return { ok: false, action, taskGuid, error: '状态保存失败', code: 'state_invalid' };
    }
    return { ok: true, action, taskGuid, followupStopped: true };
  }

  if (action === 'feedback') {
    if (!isCurrentAssignee(live.task, runCtx.senderId)) {
      return { ok: false, error: '仅当前负责人本人可操作', code: 'not_assignee' };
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
      return { ok: false, action, taskGuid, error: '状态保存失败', code: 'state_invalid' };
    }
    return {
      ok: true,
      action,
      taskGuid,
      progress: typeof local.progress === 'string' ? local.progress : null,
      eta: typeof local.eta === 'string' ? local.eta : null,
      blocked: local.blocked === true,
      blockedReason:
        typeof local.blockedReason === 'string' && local.blockedReason
          ? local.blockedReason
          : null,
      reason:
        typeof local.blockedReason === 'string' && local.blockedReason
          ? local.blockedReason
          : null,
    };
  }

  return requestCancel({ action, taskGuid, live, association, runCtx, store, state, context });
}
