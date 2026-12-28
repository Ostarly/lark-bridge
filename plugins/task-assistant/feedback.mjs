import { isNonEmptyString } from './api.mjs';

export function sameTaskTopic(association, runCtx) {
  if (
    !association ||
    typeof association.rootId !== 'string' ||
    !/^om_/.test(association.rootId)
  ) {
    return false;
  }
  const assocThread = association.threadId ?? null;
  const runThread = runCtx.threadId ?? null;
  if (assocThread !== null) {
    return runThread === assocThread && runCtx.rootId === association.rootId;
  }
  return runCtx.rootId === association.rootId;
}

function isCurrentUserAssignee(task, openId) {
  if (!task || !Array.isArray(task.members) || !isNonEmptyString(openId)) return false;
  return task.members.some(
    (member) =>
      member &&
      typeof member === 'object' &&
      member.role === 'assignee' &&
      (member.type === 'user' || member.type === undefined) &&
      typeof member.id === 'string' &&
      /^ou_/.test(member.id) &&
      member.id === openId,
  );
}

export function isCurrentAssignee(task, senderId) {
  return isCurrentUserAssignee(task, senderId);
}

export function feedbackForTask(association, task) {
  const empty = {
    progress: null,
    eta: null,
    blocked: false,
    blockedReason: null,
    reason: null,
  };
  const local =
    association &&
    association.local &&
    typeof association.local === 'object' &&
    !Array.isArray(association.local)
      ? association.local
      : null;
  if (!local) return empty;
  const feedbackBy = typeof local.feedbackBy === 'string' ? local.feedbackBy : null;
  if (!feedbackBy || !isCurrentUserAssignee(task, feedbackBy)) return empty;
  const progress =
    typeof local.progress === 'string' && local.progress ? local.progress : null;
  const eta = typeof local.eta === 'string' && local.eta ? local.eta : null;
  const blocked = local.blocked === true;
  const blockedReason =
    typeof local.blockedReason === 'string' && local.blockedReason
      ? local.blockedReason
      : typeof local.reason === 'string' && local.reason
        ? local.reason
        : null;
  return {
    progress,
    eta,
    blocked,
    blockedReason,
    reason: blockedReason,
  };
}

export function feedbackLocalForUpdate(association, task, senderId) {
  const existing =
    association &&
    association.local &&
    typeof association.local === 'object' &&
    !Array.isArray(association.local)
      ? association.local
      : null;
  if (!existing) return {};
  const existingFeedbackBy =
    typeof existing.feedbackBy === 'string' ? existing.feedbackBy : null;
  if (
    existingFeedbackBy &&
    existingFeedbackBy === senderId &&
    isCurrentUserAssignee(task, existingFeedbackBy)
  ) {
    return { ...existing };
  }
  return {};
}
