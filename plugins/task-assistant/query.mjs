import { extractTask, classifyError, requestTask } from './api.mjs';
import { feedbackForTask } from './feedback.mjs';
import { readAssociations } from './observations.mjs';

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

function queryRoster(channel, runCtx) {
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
  return { getRoster, resolvePeople };
}

export async function handleTaskQuery(runCtx, { chat, request, partial, channel, canSend }) {
  const tasks = [];
  let allOk = !partial;
  const { getRoster, resolvePeople } = queryRoster(channel, runCtx);
  const disabled = { ok: false, error: '任务助手已停用或绑定已撤销', code: 'disabled' };
  for await (const { association, result } of readAssociations(chat, request, canSend)) {
    if (!canSend()) return disabled;
    if (association.receipt && result.status === 'rejected') {
      allOk = false;
      continue;
    }
    try {
      if (result.status === 'rejected') throw result.reason;
      const parsed = extractTask(result.value);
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
        if (!canSend()) return disabled;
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
          ...(association.receipt ? {
            readOnly: true,
            inTasklist: Array.isArray(task.tasklists) ? task.tasklists.length > 0 : null,
            assigneeCount: task.members.filter(m => m.role === 'assignee').length,
            assignedToMe: task.members.some(m => m.role === 'assignee' && m.id === runCtx.senderId),
          } : {}),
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
  if (!canSend()) return disabled;
  return { ok: allOk, tasks, ...(allOk ? {} : { error: '部分任务或话题回执未核实，仅展示已确认结果' }) };
}

export async function handleTaskAssignedQuery(runCtx, { store, channel, canSend }) {
  let state;
  try {
    state = store.read();
  } catch {
    return { ok: false, error: '任务服务暂不可用', code: 'unavailable' };
  }
  const chat = state.chats[runCtx.chatId];
  const tasks = [];
  const { getRoster, resolvePeople } = queryRoster(channel, runCtx);
  for await (const { association, result } of readAssociations(chat, guid => requestTask(channel, guid), canSend)) {
    if (!canSend()) return { ok: false, error: '任务助手已停用或绑定已撤销', code: 'disabled' };
    if (result.status === 'rejected') continue;
    const parsed = extractTask(result.value);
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
