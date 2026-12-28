import { CollabError } from '../errors.js';
import { PROJECT_TERMINAL, ACTIVE_JOB_STATUSES, eventOp } from './shared.js';
import { projectView } from './views.js';

export async function pauseProject(workflow, { teamId, scope, actor, expectedVersion, projectId, reason = 'paused' } = {}) {
  const team = await workflow.teams.requireOwner({ teamId, scope, actor });
  const project = await workflow.db.get('SELECT * FROM projects WHERE project_id = ?', [projectId]);
  if (!project || project.team_id !== team.teamId) {
    throw new CollabError('项目不存在', 'project_not_found');
  }
  if (PROJECT_TERMINAL.has(project.status) || project.status === 'PAUSED') {
    throw new CollabError('项目当前状态不能暂停', 'invalid_state');
  }
  if (expectedVersion != null && project.status_version !== expectedVersion) {
    throw new CollabError('卡片状态已变化', 'stale_state');
  }
  const at = workflow.now();
  try {
    await workflow.db.transaction([
      {
        method: 'assertChange',
        sql: `UPDATE projects SET status = 'PAUSED', blocked_reason = ?, updated_at = ?,
                status_version = status_version + 1
                WHERE project_id = ? AND status = ? AND status_version = ?`,
        params: [String(reason), at, project.project_id, project.status, project.status_version],
        message: 'project_state_changed',
      },
      eventOp({
        teamId: team.teamId, projectId: project.project_id, type: 'project.paused',
        actorType: 'user', actorId: actor.userId, reason: String(reason),
        idempotencyKey: `project.paused:${project.project_id}:${project.status_version + 1}`,
        now: at,
      }),
    ]);
  } catch (err) {
    if (/project_state_changed/.test(err.message)) throw new CollabError('项目状态已变化', 'stale_state');
    throw err;
  }
  return workflow.getProjectView(project.project_id, scope);
}

export async function resumeProject(workflow, { teamId, scope, actor, expectedVersion, projectId } = {}) {
  const team = await workflow.teams.requireOwner({ teamId, scope, actor });
  const project = await workflow.db.get('SELECT * FROM projects WHERE project_id = ?', [projectId]);
  if (!project || project.team_id !== team.teamId) {
    throw new CollabError('项目不存在', 'project_not_found');
  }
  if (project.status !== 'PAUSED') throw new CollabError('只有暂停中的项目可以继续', 'invalid_state');
  const waitingReview = await workflow.db.get(
    `SELECT 1 AS ok FROM review_assignments
       WHERE project_id = ? AND status = 'pending' LIMIT 1`,
    [project.project_id],
  );
  const reviewing = await workflow.db.get(
    `SELECT 1 AS ok FROM work_items
       WHERE project_id = ? AND status = 'REVIEWING' LIMIT 1`,
    [project.project_id],
  );
  const nextStatus = waitingReview || reviewing ? 'REVIEWING' : 'RUNNING';
  if (expectedVersion != null && project.status_version !== expectedVersion) {
    throw new CollabError('卡片状态已变化', 'stale_state');
  }
  const at = workflow.now();
  try {
    await workflow.db.transaction([
      {
        method: 'assertChange',
        sql: `UPDATE projects SET status = ?, blocked_reason = NULL, updated_at = ?,
                status_version = status_version + 1
                WHERE project_id = ? AND status = 'PAUSED' AND status_version = ?`,
        params: [nextStatus, at, project.project_id, project.status_version],
        message: 'project_state_changed',
      },
      eventOp({
        teamId: team.teamId, projectId: project.project_id, type: 'project.resumed',
        actorType: 'user', actorId: actor.userId,
        idempotencyKey: `project.resumed:${project.project_id}:${project.status_version + 1}`,
        now: at,
      }),
    ]);
  } catch (err) {
    if (/project_state_changed/.test(err.message)) throw new CollabError('项目状态已变化', 'stale_state');
    throw err;
  }
  return workflow.getProjectView(project.project_id, scope);
}

export async function markProjectDelivered(workflow, projectId) {
  const project = await workflow.db.get('SELECT * FROM projects WHERE project_id = ?', [projectId]);
  if (!project) throw new CollabError('项目不存在', 'project_not_found');
  if (project.status === 'DELIVERED') return projectView(project);
  if (project.status !== 'ACCEPTED') {
    throw new CollabError('只有已验收项目可以标记已交付', 'invalid_state');
  }
  const at = workflow.now();
  try {
    await workflow.db.transaction([
      {
        method: 'assertChange',
        sql: `UPDATE projects SET status = 'DELIVERED', updated_at = ?, status_version = status_version + 1
                WHERE project_id = ? AND status = 'ACCEPTED' AND status_version = ?`,
        params: [at, project.project_id, project.status_version],
        message: 'project_state_changed',
      },
      eventOp({
        teamId: project.team_id, projectId: project.project_id, type: 'project.delivered',
        actorType: 'system', actorId: 'outbox-delivery',
        idempotencyKey: `project.delivered:${project.project_id}`,
        now: at,
      }),
    ]);
  } catch (err) {
    if (err.message !== 'project_state_changed') throw err;
    const current = await workflow.db.get('SELECT * FROM projects WHERE project_id = ?', [projectId]);
    if (current?.status !== 'DELIVERED') throw err;
    return projectView(current);
  }
  const updated = await workflow.db.get('SELECT * FROM projects WHERE project_id = ?', [projectId]);
  return projectView(updated);
}

export async function cancelProject(workflow, { teamId, scope, actor, expectedVersion, projectId, reason = 'cancelled' } = {}) {
  const team = await workflow.teams.requireOwner({ teamId, scope, actor });
  const project = await workflow.db.get('SELECT * FROM projects WHERE project_id = ?', [projectId]);
  if (!project || project.team_id !== team.teamId) {
    throw new CollabError('项目不存在', 'project_not_found');
  }
  if (PROJECT_TERMINAL.has(project.status)) {
    throw new CollabError('项目已终态', 'invalid_state');
  }
  if (expectedVersion != null && project.status_version !== expectedVersion) {
    throw new CollabError('卡片状态已变化', 'stale_state');
  }
  const at = workflow.now();
  try {
    await workflow.db.transaction([
      {
        method: 'assertChange',
        sql: `UPDATE projects SET status = 'CANCELLED', budget_reserved_usd = 0, blocked_reason = ?,
                status_version = status_version + 1, updated_at = ?
                WHERE project_id = ? AND status_version = ?`,
        params: [String(reason), at, project.project_id, project.status_version],
        message: 'project_state_changed',
      },
      {
        method: 'run',
        sql: `UPDATE work_items SET status = 'CANCELLED', status_version = status_version + 1, updated_at = ?
                WHERE project_id = ? AND status NOT IN ('ACCEPTED', 'CANCELLED', 'FAILED')`,
        params: [at, project.project_id],
      },
      {
        method: 'run',
        sql: `UPDATE jobs SET status = 'cancelled', updated_at = ?
                WHERE project_id = ? AND status = 'pending'`,
        params: [at, project.project_id],
      },
      {
        method: 'run',
        sql: `UPDATE jobs SET status = 'cancel_requested', updated_at = ?
                WHERE project_id = ? AND status IN ${ACTIVE_JOB_STATUSES}`,
        params: [at, project.project_id],
      },
      {
        method: 'run',
        sql: `UPDATE runs SET status = 'interrupted', cost_state = 'unknown', ended_at = ?, updated_at = ?
                WHERE project_id = ? AND status = 'running'`,
        params: [at, at, project.project_id],
      },
      {
        method: 'run',
        sql: `UPDATE review_assignments SET status = 'superseded', updated_at = ?
                WHERE project_id = ? AND status = 'pending'`,
        params: [at, project.project_id],
      },
      eventOp({
        teamId: team.teamId, projectId: project.project_id, type: 'project.cancelled',
        actorType: 'user', actorId: actor.userId, reason: String(reason),
        idempotencyKey: `project.cancelled:${project.project_id}`,
        now: at,
      }),
    ]);
  } catch (err) {
    if (/project_state_changed/.test(err.message)) {
      throw new CollabError('项目状态已变化', 'stale_state');
    }
    throw err;
  }
  return workflow.getProjectView(project.project_id, scope);
}
