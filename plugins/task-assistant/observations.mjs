import { parseStrictTimestampMs } from './schedule.mjs';

const VALID_TASK_STATUSES = new Set(['todo', 'done']);

export function parseTask(raw, expectedGuid) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (typeof raw.guid !== 'string' || raw.guid !== expectedGuid) return null;
  if (typeof raw.summary !== 'string' || !raw.summary.trim()) return null;
  if (!raw.due || typeof raw.due !== 'object' || Array.isArray(raw.due)) return null;
  const dueMs = parseStrictTimestampMs(raw.due.timestamp);
  if (dueMs === null) return null;
  const hasStatus = raw.status !== undefined;
  let statusDone = false;
  if (hasStatus) {
    if (typeof raw.status !== 'string' || !VALID_TASK_STATUSES.has(raw.status)) return null;
    statusDone = raw.status === 'done';
  }
  let completedAt = null;
  if (raw.completed_at === undefined || raw.completed_at === null) {
    if (!statusDone) return null;
  } else if (raw.completed_at !== '0' && raw.completed_at !== 0 && raw.completed_at !== '') {
    completedAt = parseStrictTimestampMs(raw.completed_at);
    if (completedAt === null) return null;
  } else if (raw.completed_at === '' && !statusDone) {
    return null;
  }
  if (!Array.isArray(raw.members)) return null;
  const assignees = new Map();
  for (const member of raw.members) {
    if (!member || typeof member !== 'object' || member.role !== 'assignee') continue;
    if (member.type !== 'user') continue;
    if (typeof member.id !== 'string' || !/^ou_/.test(member.id)) continue;
    assignees.set(member.id, {
      openId: member.id,
      name: typeof member.name === 'string' ? member.name : '',
    });
  }
  return {
    guid: raw.guid,
    summary: raw.summary.trim(),
    dueMs,
    isAllDay: raw.due.is_all_day === true,
    completed: statusDone || completedAt !== null,
    completedAt,
    assignees: [...assignees.values()],
    updatedAt: raw.updated_at ?? raw.updatedAt ?? null,
  };
}

export function getEtaValues(association) {
  const local =
    association.local && typeof association.local === 'object' && !Array.isArray(association.local)
      ? association.local
      : {};
  return [
    local.eta,
    local.etaMs,
    local.etaAt,
    association.eta,
    association.etaAt,
    association.etaMs,
  ].filter((value) => value !== undefined && value !== null && value !== '');
}

export function getEtaMs(association) {
  const values = getEtaValues(association);
  if (values.length === 0) return null;
  for (const raw of values) {
    const ms = parseStrictTimestampMs(raw);
    if (ms !== null) return ms;
  }
  return NaN;
}

export function getProgress(association) {
  const local =
    association.local && typeof association.local === 'object' && !Array.isArray(association.local)
      ? association.local
      : {};
  const raw = local.progress ?? association.progress;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
}

export function getBlockedReason(association) {
  const local =
    association.local && typeof association.local === 'object' && !Array.isArray(association.local)
      ? association.local
      : {};
  const raw = local.blockedReason ?? local.reason;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : null;
}

export function isBlocked(association) {
  const local =
    association.local && typeof association.local === 'object' && !Array.isArray(association.local)
      ? association.local
      : {};
  if (local.blocked === true || association.blocked === true) return true;
  if (local.blocked === false) return false;
  const status = local.status ?? association.status;
  if (typeof status === 'string' && /blocked|阻塞/i.test(status)) return true;
  const progress = local.progress ?? association.progress;
  return typeof progress === 'string' && /blocked|阻塞/i.test(progress);
}

export function invalidateStaleFeedback(association, task) {
  const local =
    association.local &&
    typeof association.local === 'object' &&
    !Array.isArray(association.local)
      ? association.local
      : null;
  if (!local) return false;
  const feedbackBy = typeof local.feedbackBy === 'string' ? local.feedbackBy : null;
  if (!feedbackBy) return false;
  if (task.assignees.some((assignee) => assignee.openId === feedbackBy)) return false;
  let changed = false;
  for (const key of [
    'progress',
    'eta',
    'etaMs',
    'blocked',
    'blockedReason',
    'reason',
    'feedbackBy',
    'feedbackAt',
  ]) {
    if (key in local) {
      delete local[key];
      changed = true;
    }
  }
  if (Object.keys(local).length === 0) delete association.local;
  return changed;
}

function activeAssociations(chat = {}) {
  const associations =
    chat.associations && typeof chat.associations === 'object' && !Array.isArray(chat.associations)
      ? chat.associations
      : {};
  const byGuid = new Map();
  for (const association of Object.values(associations)) {
    if (!association || typeof association !== 'object') continue;
    if (association.cancelled === true) continue;
    if (typeof association.taskGuid !== 'string' || !association.taskGuid) continue;
    if (!byGuid.has(association.taskGuid)) byGuid.set(association.taskGuid, association);
  }
  return byGuid;
}

// 只并发 GET；按原顺序消费一批后再开始下一批，撤权时等在途请求结束。
export async function* readAssociations(chat, readTask, allowed, include = () => true) {
  const entries = [...activeAssociations(chat)].filter(([guid, association]) => include(guid, association));
  const limit = 4;
  for (let i = 0; i < entries.length; i += limit) {
    const batch = entries.slice(i, i + limit);
    const results = await Promise.allSettled(batch.map(async ([guid]) => {
      if (!allowed()) throw new Error('disabled');
      return readTask(guid);
    }));
    for (const [index, [guid, association]] of batch.entries()) {
      if (!allowed()) return;
      yield { guid, association, result: results[index], prefetched: batch.length > 1 };
    }
  }
}
