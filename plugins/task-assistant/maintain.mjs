import { randomBytes } from 'node:crypto';

export const TASK_UPDATE_TOOL = Object.freeze({
  name: 'task_update',
  description:
    '维护本群已关联任务：complete 完成、reschedule 正式改期（due 为带时区 ISO，保留 originalDue）、stop_followup 仅本地停止催办、feedback 当前负责人本地反馈进度/ETA/阻塞原因（不改飞书任务或 due）、reassign 改派负责人（先加后核实再移旧）、add_follower 增加关注人、cancel_request 生成取消预览与短确认码；目标成员仅接受群唯一姓名、可信@或我，取消仅能由原请求人在原话题后续直接消息“确认删除 <确认码>”完成。',
  inputSchema: {
    type: 'object',
    properties: {
      taskGuid: { type: 'string' },
      action: {
        type: 'string',
        enum: [
          'complete',
          'reschedule',
          'stop_followup',
          'feedback',
          'reassign',
          'add_follower',
          'cancel_request',
        ],
      },
      due: { type: 'string' },
      progress: { type: 'string' },
      eta: { type: 'string' },
      blocked: { type: 'boolean' },
      reason: { type: 'string' },
      target: { type: 'string' },
    },
    required: ['taskGuid', 'action'],
  },
});

export const TASK_CONFIRM_DELETE_TOOL = Object.freeze({
  name: 'task_confirm_delete',
  description:
    '确认删除本群关联任务：仅当用户后续直接消息原文精确为“确认删除 <确认码>”时暴露；无参数，确认码只从原始消息文本提取，禁止由参数伪造。',
  inputSchema: {
    type: 'object',
    properties: {},
  },
});

export const TASK_ASSIGNED_QUERY_TOOL = Object.freeze({
  name: 'task_assigned_query',
  description:
    '成员查询：仅返回当前群已关联、实时 GET 成功且本人当前担任负责人或关注人的任务最小信息，不暴露无关或未知任务。',
  inputSchema: {
    type: 'object',
    properties: {},
  },
});

export const TASK_ASSIGNED_UPDATE_TOOL = Object.freeze({
  name: 'task_assigned_update',
  description:
    '成员更新：仅支持对本人当前负责的本群关联任务反馈进度/ETA/阻塞（feedback）或由当前唯一负责人明确完成（complete）；其他动作拒绝，不接受操作者身份参数。',
  inputSchema: {
    type: 'object',
    properties: {
      taskGuid: { type: 'string' },
      action: { type: 'string', enum: ['feedback', 'complete'] },
      progress: { type: 'string' },
      eta: { type: 'string' },
      blocked: { type: 'boolean' },
      reason: { type: 'string' },
    },
    required: ['taskGuid', 'action'],
  },
});

const DEFAULT_CONFIRM_TTL_MS = 5 * 60 * 1000;
const CONFIRM_RE = /^确认删除 ([A-Z0-9]{6})$/;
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

function responseCode(response) {
  const data =
    response && response.data && typeof response.data === 'object' && !Array.isArray(response.data)
      ? response.data
      : null;
  return response && typeof response === 'object' ? response.code ?? data?.code : undefined;
}

function responseHttpStatus(response) {
  if (!response || typeof response !== 'object') return NaN;
  return Number(response.status ?? response.statusCode ?? response.response?.status);
}

function extractTask(response) {
  if (!response || typeof response !== 'object') {
    return { ok: false, definite: false, error: '任务接口响应无效' };
  }
  const status = responseHttpStatus(response);
  if (Number.isFinite(status) && status >= 500) {
    return { ok: false, definite: false, error: '任务接口结果未知，未自动重试' };
  }
  const code = responseCode(response);
  if (code !== undefined && code !== 0) {
    return { ok: false, definite: true, error: '任务接口失败' };
  }
  const data =
    response.data && typeof response.data === 'object' && !Array.isArray(response.data)
      ? response.data
      : null;
  for (const candidate of [data?.task, response.task, data, response]) {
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

function apiResult(response) {
  if (!response || typeof response !== 'object') {
    return { ok: false, status: 'unknown', error: '接口结果未明确成功，未自动重试' };
  }
  const status = responseHttpStatus(response);
  if (Number.isFinite(status) && status >= 500) {
    return { ok: false, status: 'unknown', error: '接口结果未明确成功，未自动重试' };
  }
  const code = responseCode(response);
  if (Number.isFinite(status) && status >= 400) {
    return { ok: false, status: 'failed', error: '接口请求失败' };
  }
  if (code === 0 || code === '0') return { ok: true };
  if (code !== undefined && code !== null && code !== '' && Number(code) !== 0) {
    return { ok: false, status: 'failed', error: '接口请求失败' };
  }
  // `{}` 或缺少明确 code=0 的响应不可当作成功。
  return { ok: false, status: 'unknown', error: '接口结果未明确成功，未自动重试' };
}

function classifyError(err) {
  const status = Number(err?.status ?? err?.statusCode ?? err?.response?.status);
  if (Number.isFinite(status) && status >= 500) {
    return { status: 'unknown', error: '接口结果未知，未自动重试' };
  }
  if (Number.isFinite(status) && status >= 400) {
    return { status: 'failed', error: '接口请求失败' };
  }
  const data = err && (err.response?.data ?? err.data);
  if (data && typeof data === 'object' && data.code !== undefined && data.code !== 0) {
    return { status: 'failed', error: '接口请求失败' };
  }
  if (err && typeof err.code === 'number' && err.code !== 0) {
    if (err.code >= 500 && err.code < 600) {
      return { status: 'unknown', error: '接口结果未知，未自动重试' };
    }
    return { status: 'failed', error: '接口请求失败' };
  }
  if (err && typeof err.code === 'string' && RETRY_UNKNOWN_CODES.has(err.code)) {
    return { status: 'unknown', error: '接口结果未知，未自动重试' };
  }
  const message = err && typeof err.message === 'string' ? err.message : '';
  if (/timeout|timed out|超时|abort|network|socket|ECONN|ETIMEDOUT/i.test(message)) {
    return { status: 'unknown', error: '接口结果未知，未自动重试' };
  }
  return { status: 'unknown', error: '接口结果未知，未自动重试' };
}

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

function generateCode(state) {
  const used = new Set();
  for (const chat of Object.values(state.chats || {})) {
    if (!chat || typeof chat !== 'object') continue;
    for (const association of Object.values(chat.associations || {})) {
      const code = association?.pendingCancel?.code;
      if (typeof code === 'string') used.add(code);
    }
  }
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  for (let attempt = 0; attempt < 30; attempt += 1) {
    const bytes = randomBytes(6);
    let code = '';
    for (let i = 0; i < 6; i += 1) code += alphabet[bytes[i] % alphabet.length];
    if (!used.has(code)) return code;
  }
  return randomBytes(4).toString('hex').toUpperCase().slice(0, 6);
}

function readState(store) {
  try {
    return { ok: true, state: store.read() };
  } catch {
    return { ok: false, error: '本地状态不可用', code: 'state_invalid' };
  }
}

function writeState(store, state) {
  try {
    store.write(state);
    return true;
  } catch {
    return false;
  }
}

async function liveGet({ taskGuid, context, canSend }) {
  if (!canSend()) {
    return { ok: false, status: 'disabled', error: '任务助手已停用或绑定已撤销' };
  }
  try {
    const response = await context.channel.rawClient.request({
      method: 'GET',
      url: `/open-apis/task/v2/tasks/${encodeURIComponent(taskGuid)}`,
      params: { user_id_type: 'open_id' },
    });
    const parsed = extractTask(response);
    if (!parsed.ok) {
      return { ok: false, status: parsed.definite ? 'failed' : 'unknown', error: parsed.error };
    }
    if (parsed.task.guid !== taskGuid) {
      return { ok: false, status: 'failed', error: '任务接口返回的任务标识不一致' };
    }
    return { ok: true, task: parsed.task };
  } catch (err) {
    const failure = classifyError(err);
    return { ok: false, status: failure.status, error: failure.error };
  }
}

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

function sameTaskTopic(association, runCtx) {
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

function isCurrentAssignee(task, senderId) {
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

function feedbackLocalForUpdate(association, task, senderId) {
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

export function parseCancelConfirmation(text) {
  if (typeof text !== 'string') return null;
  const match = CONFIRM_RE.exec(text.trim());
  return match ? match[1] : null;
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

  // cancel_request：只生成预览与短确认码，不删除任务。
  const snapshot = taskSnapshot(live.task);
  const now = Date.now();
  const configuredTtl = Number(context.config?.confirmTtlMs);
  const ttl =
    Number.isFinite(configuredTtl) && configuredTtl > 0
      ? configuredTtl
      : DEFAULT_CONFIRM_TTL_MS;
  const code = generateCode(state);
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
