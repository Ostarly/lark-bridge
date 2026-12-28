import { createPoller } from './poll.js';
import { createHash, randomUUID } from 'node:crypto';

export const PLANNING_LEASE_MS = 90_000;
const plain = content => ({ tag: 'plain_text', content });
const short = (s, max = 48) => {
  const text = String(s || '').replace(/\s+/g, ' ').trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
};
const labels = {
  CREATED: '等待前置任务', READY: '等待执行', RUNNING: '执行中', REVIEWING: '审查中',
  ACCEPTED: '已通过', BLOCKED: '已阻塞', CANCELLED: '已取消', FAILED: '失败', PAUSED: '已暂停',
  DISPATCHED: '已分派', ACKED: '已接单', SUBMITTED: '已提交', REWORK: '整改中',
  INTERRUPTED: '中断', RECOVERING: '恢复中', CANCEL_REQUESTED: '取消中',
};
const phases = {
  PLANNING: '正在拆解任务', RUNNING: '团队协作中', REVIEWING: '独立审查中', PAUSED: '已暂停调度',
  ACCEPTED: '已验收，正在投递', DELIVERED: '团队协作已完成 · 已交付', CANCELLED: '已取消',
  BLOCKED: '协作已阻塞', FAILED: '协作失败', CANCEL_REQUESTED: '取消中',
};
const terminal = new Set(['DELIVERED', 'CANCELLED', 'FAILED']);
const events = {
  'access.local': 'Manager 放行本轮草稿读取', 'access.draft': 'Manager 放行新建草稿', 'access.read': '已授权读取指定文档',
  'access.once': '本人允许本次读取', 'access.project': '本人允许本项目读取', 'access.team': '本人允许本团队读取',
  'access.manager': '本人委托本群 Manager', 'access.deny': '拒绝额外访问', 'access.revoke': '已撤销授权', 'access.expired': '申请超时',
  'project.created': '建项', 'work_item.created': '分配工作项', 'job.claimed': '领取任务', 'job.released': '未启动，已退回队列',
  'work_item.submitted': '提交成果', 'review.submitted': '提交审查', 'work_item.rework': '退回整改',
  'work_item.accepted': '工作项通过', 'work_item.manual_accepted': '人工验收', 'work_item.blocked': '工作项阻塞',
  'project.paused': '暂停', 'project.resumed': '恢复', 'project.accepted': '验收通过',
  'project.delivered': '交付完成', 'project.cancelled': '取消', 'job.failed': '任务失败',
  'job.retry': '审查异常，等待重试', 'work_item.recovered': '复用成果重新送审',
};

function blockReason(reason) {
  if (!reason) return '';
  if (reason === 'max_reworks_exceeded') return '整改次数已达上限';
  if (/^reviewer_execute_failed:/.test(reason)) {
    return /reasoning|token/i.test(reason) ? '审查输出预算耗尽，未获得有效结论' : '审查执行异常，未获得有效结论';
  }
  if (/^artifact_(freeze|verify)_failed:/.test(reason)) return '交付文件读取或校验失败，未完成送审';
  return short(reason);
}

export async function threadProgress(service, team, root, members) {
  const { db, workflow, runner } = service;
  const rows = await db.all(`SELECT p.project_id FROM projects p WHERE p.team_id=? AND p.chat_id=?
    AND p.requester_user_id=? AND (p.thread_root_message_id=? OR EXISTS (
      SELECT 1 FROM team_proposals t WHERE t.tenant_id=? AND t.chat_id=p.chat_id AND t.owner_user_id=p.requester_user_id
        AND t.status='confirmed' AND t.token_hash='task' AND json_extract(t.payload_json,'$.projectId')=p.project_id
        AND ? IN (json_extract(t.payload_json,'$.root'), json_extract(t.payload_json,'$.threadId'), json_extract(t.payload_json,'$.cardId'))
    )) LIMIT 2`, [team.teamId, team.chatId, team.ownerUserId, root, team.tenantId, root]);
  if (!rows.length) return null;
  if (rows.length !== 1) return '本话题关联多个协作项目，请在对应进度卡上查看。';
  const { project, items } = await snapshot(db, { ...team, projectId: rows[0].project_id, live: {} });
  const name = id => members.find(m => m.id === id)?.name || id;
  const lines = [`${short(project.title)} · ${phases[project.status] || project.status}（${project.project_id}）`];
  for (const w of items) {
    const reviewer = w.status === 'REVIEWING' ? JSON.parse(w.pending_reviewers) : JSON.parse(w.reviewer_bot_ids_json);
    const finding = JSON.parse(w.findings || '[]')[0];
    const issue = typeof finding === 'string' ? finding : finding?.issue || finding?.summary || finding?.title;
    let reason = blockReason(w.blocked_reason);
    if (w.blocked_reason === 'max_reworks_exceeded') {
      const attempt = await db.get(`SELECT * FROM attempts WHERE work_item_id=? AND project_id=? AND attempt_number=?`,
        [w.work_item_id, project.project_id, w.current_attempt]);
      try {
        if (attempt && await workflow.misdeliveredDraft(attempt, runner.workRoot)) {
          reason = '送审的是交付说明而非工作区正文，整改次数已达上限';
        }
      } catch { /* 原始文件无法核实时，只报告已记录的阻塞原因 */ }
    }
    lines.push(`- ${short(w.title)}：${labels[w.status] || w.status}（执行：${name(w.worker_bot_id)}，审查：${reviewer.map(name).join('、')}）` +
      (reason ? `；${reason}` : '') + (issue ? `；审查意见：${short(issue, 150)}` : ''));
  }
  return lines.join('\n');
}

export function progressCard(task, snapshot = {}) {
  const { project: p, items = [], review, delivery, history = [] } = snapshot;
  const { live } = task;
  const name = id => short(task.members.find(m => m.id === id)?.name || id, 20);
  const version = p?.status_version ?? 0;
  // 飞书 SDK 仅用 value 的前 128 个字符去重；长提案 ID 必须放在动作和版本后面。
  const button = (choice, label, type = 'default') => ({ tag: 'button', text: plain(label), type,
    behaviors: [{ type: 'callback', value: { cmd: 'collab_progress', choice, version, rev: live.rev, id: task.id } }] });
  let title = phases[p?.status] || '已启用团队协作';
  const lines = [`任务：${short(p?.title || task.requirement, 180)}`];
  const controls = [];
  if (p) {
    if (p.status === 'ACCEPTED' && delivery?.issues) title = '已验收，投递待核对';
    if (p.status === 'REVIEWING' && !items.some(w => w.status === 'REVIEWING')) title = '团队协作中';
    const accepted = items.filter(w => w.status === 'ACCEPTED').length;
    const reworks = items.reduce((n, w) => n + w.reworks, 0);
    lines.push(`${accepted}/${items.length} 已通过验收 · 审查 ${review?.total || 0} 次 · 整改 ${reworks} 次`);
    if (terminal.has(p.status)) {
      const seconds = Math.max(0, Math.round((p.updated_at - snapshot.confirmedAt) / 1000));
      lines.push(`耗时 ${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`);
    }
    if (p.status === 'DELIVERED') lines.push('完整成果已在本话题交付。');
    if (p.status === 'ACCEPTED') lines.push(`已确认送达 ${delivery.sent || 0}/${delivery.total} 页${delivery.issues ? '，请用 /collab status 核对。' : ''}`);
    if (p.status === 'PAUSED') lines.push('暂停领取新任务，已开始的调用可能仍在运行。');
    if (p.status === 'BLOCKED') lines.push(`阻塞原因：${blockReason(p.blocked_reason || '请核对工作项')}`);
    const limit = live.details ? 14 : 6;
    for (const [i, w] of items.slice(0, limit).entries()) {
      const state = w.reworks && ['READY', 'RUNNING'].includes(w.status) ? `第 ${w.reworks} 轮整改 · ` : '';
      const reviewing = w.status === 'REVIEWING';
      const assignee = reviewing ? short(JSON.parse(w.pending_reviewers).map(name).join('、'), 48) || '汇总审查结果' : name(w.worker_bot_id);
      lines.push(`${i + 1}. ${short(w.title, 36)} · ${state}${labels[w.status] || w.status} · ${assignee}`);
      if (live.details) {
        const role = reviewing ? `提交：${name(w.worker_bot_id)}` : `审查配置：${short(JSON.parse(w.reviewer_bot_ids_json).map(name).join('、'), 48)}`;
        lines.push(`${w.current_attempt ? `第 ${w.current_attempt} 轮` : '尚未开始'} · ${role}${w.blocked_reason ? ` · ${blockReason(w.blocked_reason)}` : ''}`);
      }
    }
    if (items.length > limit) lines.push(`另有 ${items.length - limit} 个工作项`);
    if (review) {
      const finding = JSON.parse(review.findings_json)?.[0];
      const issue = short(typeof finding === 'string' ? finding : finding?.issue, 140);
      lines.push(`最近审查：${name(review.reviewer_bot_id)} · ${{ PASS: '通过', REWORK: '退回整改', BLOCKED: '阻塞' }[review.verdict]}${issue ? ` · ${issue}` : ''}`);
    }
    if (live.details) {
      lines.push('执行记录 · 最近 10 条（北京时间）');
      for (const event of history) {
        const time = new Date(event.created_at + 8 * 3600_000).toISOString().slice(11, 19);
        lines.push(`${time} ${events[event.type] || short(event.type)}${event.actor_type === 'bot' ? ` · ${name(event.actor_id)}` : ''}`);
      }
    }
    lines.push(p.project_id);
    controls.push(button('details', live.details ? '收起详情' : terminal.has(p.status) ? '查看执行记录' : '查看详情'));
    if (['RUNNING', 'REVIEWING'].includes(p.status)) controls.push(button('pause', '暂停任务'));
    if (p.status === 'PAUSED') controls.push(button('resume', '继续任务', 'primary'));
  } else if (live.notice) {
    title = live.cancelled ? '已取消' : '协作未启动';
    lines.push(live.notice);
  } else {
    lines.push(`${name(live.bot)} · 正在核对需求并拆解任务`);
    for (const [role, state] of [['worker', '等待分配'], ['reviewer', '等待审查']]) {
      lines.push(`${short(task.members.filter(m => m[role]).map(m => m.name).join('、'), 80)} · ${state}`);
    }
  }
  if (!live.notice && (!p || ['RUNNING', 'REVIEWING', 'PAUSED', 'BLOCKED'].includes(p.status))) {
    if (live.confirm === version) {
      lines.push('确定取消此任务？取消后不能恢复。');
      controls.splice(0, controls.length, button('back', '返回'), button('cancel', '确认取消', 'danger'));
    } else controls.push(button('ask', '取消任务', 'danger'));
  }
  return { schema: '2.0', config: { update_multi: true },
    header: { title: plain(title), template: p?.status === 'DELIVERED' ? 'green' : 'blue' },
    body: { elements: [{ tag: 'div', text: plain(lines.join('\n')) }, ...controls] } };
}

async function snapshot(db, task, confirmedAt) {
  if (!task.projectId) return {};
  const params = [task.projectId];
  const [project, items, review, delivery, history] = await db.transaction([
    { method: 'get', sql: 'SELECT project_id,team_id,chat_id,status,status_version,title,updated_at,blocked_reason FROM projects WHERE project_id=?', params },
    { method: 'all', sql: `SELECT work_item_id,title,status,worker_bot_id,reviewer_bot_ids_json,reworks,current_attempt,blocked_reason,
      CASE WHEN w.status='BLOCKED' THEN (SELECT r.findings_json FROM reviews r JOIN attempts a USING(attempt_id)
        WHERE a.work_item_id=w.work_item_id AND a.attempt_number=w.current_attempt ORDER BY r.created_at DESC LIMIT 1) END AS findings,
      CASE WHEN w.status='REVIEWING' THEN (SELECT json_group_array(r.reviewer_bot_id ORDER BY r.rowid)
        FROM attempts a JOIN review_assignments r ON r.attempt_id=a.attempt_id
        WHERE a.work_item_id=w.work_item_id AND a.attempt_number=w.current_attempt AND r.status='pending') END AS pending_reviewers
      FROM work_items w WHERE project_id=? ORDER BY created_at,rowid`, params },
    { method: 'get', sql: `SELECT COUNT(*) OVER () AS total,reviewer_bot_id,verdict,findings_json FROM reviews
      WHERE project_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1`, params },
    { method: 'get', sql: `SELECT COUNT(*) total,SUM(status='confirmed') sent,SUM(status IN ('unknown','failed')) issues
      FROM outbox WHERE project_id=? AND event_type='project.accepted'`, params },
    ...(task.live.details ? [{ method: 'all', sql: `SELECT created_at,type,actor_type,actor_id FROM events
      WHERE project_id=? ORDER BY created_at DESC,rowid DESC LIMIT 10`, params }] : []),
  ]);
  if (!project || project.team_id !== task.teamId || project.chat_id !== task.chatId) throw new Error('进度卡项目不匹配');
  return { project, items, review, delivery, history, confirmedAt };
}

function transient(err) {
  const status = err?.response?.status ?? err?.status;
  const code = err?.response?.data?.code ?? err?.code ?? err?.cause?.code;
  return status === 429 || status >= 500 || status === 408 ||
    /^(2200|230020|99991400|ETIMEDOUT|ECONNRESET|ECONNABORTED|EAI_AGAIN|EPIPE|ENETUNREACH)$/.test(String(code)) ||
    /network error|timed? ?out|socket hang up|\b(429|5\d\d)\b/i.test(err?.message || '');
}

// 只处理新确认且显式绑定 live.bot 的卡。每次从共享库重建快照，不重放派单或成果投递。
export function createProgress({ db, channel, localBotId, tenantId, teams, log, pollIntervalMs, now = Date.now }) {
  let stopped = false;
  const pending = new Map();
  const planning = new Map();
  const bound = `tenant_id=? AND token_hash='task' AND json_extract(payload_json,'$.live.bot')=?
    AND json_extract(payload_json,'$.cardId') IS NOT NULL AND json_extract(payload_json,'$.choice')='team'`;
  const unplanned = `${bound} AND status='confirmed' AND json_extract(payload_json,'$.projectId') IS NULL
    AND json_extract(payload_json,'$.live.notice') IS NULL`;

  // 只有抢到确认权的实例续租，其他 Manager 即使在刷新同一张卡也不能复活规划。
  function endPlanning(id) {
    clearInterval(planning.get(id));
    planning.delete(id);
  }
  function trackPlanning(id) {
    if (stopped) return;
    const heartbeat = setInterval(async () => {
      const at = now();
      try {
        const result = await db.run(`UPDATE team_proposals SET payload_json=json_set(payload_json,'$.live.planningUntil',?)
          WHERE proposal_id=? AND ${unplanned} AND json_extract(payload_json,'$.live.planningUntil')>?`,
        [at + PLANNING_LEASE_MS, id, tenantId, localBotId, at]);
        if (!result.changes) endPlanning(id);
      } catch { log?.warn?.('协作规划续租失败'); }
    }, PLANNING_LEASE_MS / 3);
    heartbeat.unref?.();
    planning.set(id, heartbeat);
  }

  const eligible = `${bound}
    AND EXISTS (SELECT 1 FROM teams t WHERE t.team_id=json_extract(team_proposals.payload_json,'$.teamId')
      AND t.manager_bot_id=json_extract(team_proposals.payload_json,'$.live.bot') AND t.status='active')
    AND COALESCE(json_extract(payload_json,'$.live.done'),0)=0
    AND COALESCE(json_extract(payload_json,'$.live.retryAt'),0)<=?
    AND COALESCE(json_extract(payload_json,'$.live.until'),0)<=?`;
  const filters = () => [tenantId, localBotId, now(), now()];

  async function sync(id) {
    const token = randomUUID();
    const owned = await db.run(`UPDATE team_proposals SET payload_json=json_set(payload_json,'$.live.lock',?,'$.live.until',?)
      WHERE proposal_id=? AND ${eligible}`, [token, now() + 90_000, id, ...filters()]);
    if (!owned.changes) return;
    const save = (patch, revision = null, done = false) => db.run(`UPDATE team_proposals SET payload_json=json_set(
      json_patch(payload_json,?), '$.live.done', CASE WHEN json_extract(payload_json,'$.live.rev')=? THEN ? ELSE 0 END)
      WHERE proposal_id=? AND json_extract(payload_json,'$.live.lock')=?`,
    [JSON.stringify({ live: { ...patch, lock: null, until: null } }), revision, Number(done), id, token]);
    try {
      const row = await db.get('SELECT payload_json,confirmed_at FROM team_proposals WHERE proposal_id=?', [id]);
      const task = JSON.parse(row.payload_json);
      const { live } = task;
      if (!task.projectId && !live.notice && live.planningUntil <= now()) {
        const notice = '规划中断，未创建项目。请先用 /collab status 核对后再决定是否重发。';
        const expired = await db.run(`UPDATE team_proposals SET status='cancelled',
          payload_json=json_set(json_remove(payload_json,'$.live.planningUntil'),'$.live.notice',?)
          WHERE proposal_id=? AND ${unplanned} AND json_extract(payload_json,'$.live.lock')=?
          AND json_extract(payload_json,'$.live.planningUntil')<=?`, [notice, id, tenantId, localBotId, token, now()]);
        if (!expired.changes) return await save({});
        endPlanning(id);
        live.notice = notice;
      }
      const team = await teams.requireOwner({ teamId: task.teamId, scope: { tenantId, chatId: task.chatId },
        actor: { userType: 'user', userId: task.senderId } });
      if (team.managerBotId !== localBotId || team.status !== 'active' || stopped) return await save({});
      const state = await snapshot(db, task, row.confirmed_at);
      const card = progressCard(task, state);
      const hash = createHash('sha256').update(JSON.stringify(card)).digest('hex');
      // 原生换卡与 PATCH 走不同通道。回调窗口内已经推进的卡，在窗口后按最新状态再覆盖一次。
      const recheck = live.recheckAt && now() >= live.recheckAt;
      const done = terminal.has(state.project?.status) || Boolean(live.notice);
      const settled = done && (!live.recheckAt || recheck);
      if (hash === live.failed) return await save({}, live.rev, done);
      if (hash === live.last && !recheck) return await save({}, live.rev, settled);
      try {
        await channel.updateCard(task.cardId, card);
      } catch (err) {
        const failures = live.retryHash === hash ? live.failures + 1 : 1;
        if (transient(err) && failures <= 3) {
          return await save({ failures, retryHash: hash, retryAt: now() + [1000, 3000, 9000][failures - 1] });
        }
        log?.warn?.('协作进度卡更新失败', { projectId: task.projectId, failures });
        const saved = await save({ failed: hash, retryHash: null, failures: 0, retryAt: 0, notified: true }, live.rev, done);
        if (saved.changes && !live.notified) {
          await channel.send(task.chatId, { markdown: `进度卡更新失败，${card.header.title.content}。请用 /collab status 核对，无需重复派单。` },
            { replyTo: task.messageId, replyInThread: true });
        }
        return;
      }
      const saved = await save({ last: hash, failures: 0, retryHash: null, retryAt: 0, failed: null,
        recheckAt: recheck ? null : live.recheckAt }, live.rev, settled);
      if (!saved.changes) {
        // 旧请求在锁被接管后才完成。飞书 PATCH 不支持版本条件，必须使缓存失效，按最新快照纠正。
        const dirty = await db.run(`UPDATE team_proposals SET payload_json=json_remove(payload_json,'$.live.last','$.live.done')
          WHERE proposal_id=? AND ${bound} AND json_extract(payload_json,'$.live.last') IS NOT ?`,
        [id, tenantId, localBotId, hash]);
        if (dirty.changes) void refresh(id);
      }
    } catch (err) {
      await save({});
      throw err;
    }
  }

  function refresh(id) {
    if (stopped) return Promise.resolve();
    const current = pending.get(id);
    if (current) { current.again = true; return current.promise; }
    const entry = {};
    entry.promise = (async () => {
      do {
        entry.again = false;
        try { await sync(id); } catch { log?.warn?.('同步协作卡失败，等待下次刷新'); }
      } while (entry.again && !stopped);
    })().finally(() => pending.delete(id));
    pending.set(id, entry);
    return entry.promise;
  }

  async function tick() {
    if (stopped) return;
    const rows = await db.all(`SELECT proposal_id FROM team_proposals WHERE ${eligible}`, filters());
    await Promise.all(rows.map(row => refresh(row.proposal_id)));
    return rows.length;
  }
  const poll = createPoller(pollIntervalMs, tick, () => log?.warn?.('扫描协作进度卡失败'));
  return {
    tick, refresh, trackPlanning, endPlanning,
    start: poll.start, wake: poll.wake,
    async stop() {
      stopped = true;
      await poll.stop();
      for (const id of planning.keys()) endPlanning(id);
      await Promise.allSettled([...pending.values()].map(entry => entry.promise));
    },
  };
}
