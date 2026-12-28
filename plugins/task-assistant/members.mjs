import { isNonEmptyString, apiResult, classifyError, writeState, liveGet } from './api.mjs';

export function createMemberResolver({ channel, chatId, runCtx }) {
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

function getRoleMembers(task, role) {
  if (!task || !Array.isArray(task.members)) return [];
  const seen = new Set();
  const members = [];
  for (const member of task.members) {
    if (!member || typeof member !== 'object' || member.role !== role) continue;
    if (typeof member.id !== 'string' || !member.id || seen.has(member.id)) continue;
    if (member.type !== undefined && member.type !== 'user') continue;
    seen.add(member.id);
    members.push({
      id: member.id,
      name: typeof member.name === 'string' ? member.name : null,
    });
  }
  return members;
}

function clearFeedback(association) {
  const local =
    association.local &&
    typeof association.local === 'object' &&
    !Array.isArray(association.local)
      ? association.local
      : null;
  if (!local) return false;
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

export async function changeMembers({ action, taskGuid, targetValue, resolveTarget, context, canSend,
  state, store, association, live }) {
  if (typeof resolveTarget !== 'function') {
    return { ok: false, action, taskGuid, error: '无法解析目标人员', needsClarification: true };
  }
  if (!canSend()) {
    return { ok: false, action, taskGuid, error: '任务助手已停用或绑定已撤销', code: 'disabled' };
  }
  let target;
  try {
    target = await resolveTarget(targetValue);
  } catch {
    target = { ok: false, error: '无法解析目标人员，请稍后重试或直接使用群内唯一姓名' };
  }
  if (!target || !target.ok) {
    return {
      ok: false,
      action,
      taskGuid,
      error: target?.error || '无法解析目标人员，请使用群内唯一姓名、可信@或我',
      needsClarification: true,
    };
  }
  if (!canSend()) {
    return { ok: false, action, taskGuid, error: '任务助手已停用或绑定已撤销', code: 'disabled' };
  }
  if (action === 'add_follower') {
    const assignees = getRoleMembers(live.task, 'assignee');
    const followers = getRoleMembers(live.task, 'follower');
    if (assignees.some((member) => member.id === target.id)) {
      return {
        ok: false,
        action,
        taskGuid,
        error: '目标已是当前负责人，未添加为关注人',
        code: 'already_assignee',
      };
    }
    if (followers.some((member) => member.id === target.id)) {
      return { ok: true, action, taskGuid, alreadyFollower: true, follower: target.name || null };
    }
    if (!canSend()) {
      return { ok: false, action, taskGuid, error: '任务助手已停用或绑定已撤销', code: 'disabled' };
    }
    try {
      const response = await context.channel.rawClient.request({
        method: 'POST',
        url: `/open-apis/task/v2/tasks/${encodeURIComponent(taskGuid)}/add_members`,
        params: { user_id_type: 'open_id' },
        data: { members: [{ id: target.id, type: 'user', role: 'follower' }] },
      });
      const result = apiResult(response);
      if (!result.ok) {
        return {
          ok: false,
          action,
          taskGuid,
          status: result.status,
          added: false,
          error: result.status === 'unknown' ? '添加关注人结果未知，未自动重试' : '添加关注人失败',
        };
      }
    } catch (err) {
      const failure = classifyError(err);
      return {
        ok: false,
        action,
        taskGuid,
        status: failure.status,
        added: false,
        error:
          failure.status === 'unknown'
            ? '添加关注人结果未知，未自动重试'
            : '添加关注人失败',
      };
    }
    return { ok: true, action, taskGuid, follower: target.name || null };
  }

  // reassign：多负责人有歧义先追问，不先撤旧；先加后核实再移旧。
  const assignees = getRoleMembers(live.task, 'assignee');
  if (assignees.length > 1) {
    return {
      ok: false,
      action,
      taskGuid,
      error: '任务存在多个负责人，请先确认要改派哪位',
      needsClarification: true,
      code: 'multiple_assignees',
    };
  }
  const oldAssignee = assignees[0] ?? null;
  if (oldAssignee && oldAssignee.id === target.id) {
    return {
      ok: true,
      action,
      taskGuid,
      alreadyAssigned: true,
      assignee: target.name || oldAssignee.name || null,
    };
  }
  if (!canSend()) {
    return { ok: false, action, taskGuid, error: '任务助手已停用或绑定已撤销', code: 'disabled' };
  }
  let addResult;
  try {
    const response = await context.channel.rawClient.request({
      method: 'POST',
      url: `/open-apis/task/v2/tasks/${encodeURIComponent(taskGuid)}/add_members`,
      params: { user_id_type: 'open_id' },
      data: { members: [{ id: target.id, type: 'user', role: 'assignee' }] },
    });
    addResult = apiResult(response);
  } catch (err) {
    const failure = classifyError(err);
    addResult = { ok: false, status: failure.status, error: failure.error };
  }
  if (!addResult.ok) {
    return {
      ok: false,
      action,
      taskGuid,
      status: addResult.status,
      added: false,
      removed: false,
      partial: false,
      error:
        addResult.status === 'unknown'
          ? '添加新负责人结果未知，未移除原负责人，未自动重试'
          : '添加新负责人失败，未移除原负责人',
    };
  }
  if (!canSend()) {
    return {
      ok: false,
      action,
      taskGuid,
      status: 'disabled',
      added: true,
      removed: false,
      partial: true,
      error: '任务助手已停用或绑定已撤销，未移除原负责人',
    };
  }
  const verify = await liveGet({ taskGuid, context, canSend });
  if (!verify.ok) {
    const isDisabled = verify.status === 'disabled';
    return {
      ok: false,
      action,
      taskGuid,
      status: isDisabled ? 'disabled' : 'unknown',
      added: true,
      removed: false,
      partial: true,
      error: isDisabled
        ? '任务助手已停用或绑定已撤销，未移除原负责人'
        : '新负责人已添加但核实失败，未移除原负责人，未自动重试',
    };
  }
  const verifiedAssignees = getRoleMembers(verify.task, 'assignee');
  if (!verifiedAssignees.some((member) => member.id === target.id)) {
    return {
      ok: false,
      action,
      taskGuid,
      status: 'partial',
      added: true,
      removed: false,
      partial: true,
      error: '新负责人已添加但回读未确认，未移除原负责人，未自动重试',
    };
  }
  if (!oldAssignee) {
    const feedbackInvalidated = clearFeedback(association);
    if (feedbackInvalidated && !writeState(store, state)) {
      return {
        ok: false,
        action,
        taskGuid,
        status: 'state_save_failed',
        added: true,
        removed: false,
        partial: true,
        error: '改派已新增负责人，但本地旧反馈清理保存失败，请核对',
      };
    }
    return {
      ok: true,
      action,
      taskGuid,
      added: true,
      removed: false,
      assignee: target.name || null,
      feedbackInvalidated,
    };
  }
  if (!canSend()) {
    return {
      ok: false,
      action,
      taskGuid,
      status: 'disabled',
      added: true,
      removed: false,
      partial: true,
      error: '任务助手已停用或绑定已撤销，未移除原负责人',
    };
  }
  let removeResult;
  try {
    const response = await context.channel.rawClient.request({
      method: 'POST',
      url: `/open-apis/task/v2/tasks/${encodeURIComponent(taskGuid)}/remove_members`,
      params: { user_id_type: 'open_id' },
      data: {
        members: [{ id: oldAssignee.id, type: 'user', role: 'assignee' }],
      },
    });
    removeResult = apiResult(response);
  } catch (err) {
    const failure = classifyError(err);
    removeResult = { ok: false, status: failure.status, error: failure.error };
  }
  if (!removeResult.ok) {
    const isUnknown = removeResult.status === 'unknown';
    return {
      ok: false,
      action,
      taskGuid,
      status: removeResult.status,
      added: true,
      removed: false,
      partial: true,
      error: isUnknown
        ? '移除原负责人结果未知，请先回读核对，未自动重试'
        : '移除原负责人失败，未自动重试',
    };
  }
  const feedbackInvalidated = clearFeedback(association);
  if (feedbackInvalidated && !writeState(store, state)) {
    return {
      ok: false,
      action,
      taskGuid,
      status: 'state_save_failed',
      added: true,
      removed: true,
      partial: false,
      error: '改派已完成但本地旧反馈清理保存失败，请核对',
    };
  }
  return {
    ok: true,
    action,
    taskGuid,
    added: true,
    removed: true,
    assignee: target.name || null,
    feedbackInvalidated,
  };
}
