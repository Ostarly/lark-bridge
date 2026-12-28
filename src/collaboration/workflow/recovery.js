import { declaredFile, readDraft, readFrozenText } from '../artifacts.js';
import { CollabError } from '../errors.js';
import { ACTIVE_JOB_STATUSES, newId, eventOp } from './shared.js';

function workerReadyOps(workItemId, attemptId, now) {
  return [
    {
      method: 'run',
      sql: `UPDATE work_items SET status = 'READY', status_version = status_version + 1, updated_at = ?
            WHERE work_item_id = ? AND status IN ('RUNNING', 'DISPATCHED', 'ACKED')`,
      params: [now, workItemId],
    },
    {
      method: 'run',
      sql: `UPDATE attempts SET status = 'ready', updated_at = ? WHERE attempt_id = ? AND status = 'running'`,
      params: [now, attemptId],
    },
  ];
}

// 仅限确认尚未启动模型的领取。租约过期、取消或被接管后不得改写新状态。
export async function releaseUnstarted(workflow, job, botId) {
  const now = workflow.now();
  const run = await workflow.db.get(
    `SELECT * FROM runs WHERE run_id = ? AND job_id = ? AND bot_id = ? AND lease_generation = ? AND status = 'running'`,
    [job.runId, job.jobId, botId, job.leaseGeneration],
  );
  if (!run) return;
  const ops = [{
    method: 'assertChange',
    sql: `UPDATE jobs SET status = 'pending', lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
          WHERE job_id = ? AND lease_owner = ? AND lease_generation = ? AND status = 'claimed' AND lease_expires_at > ?`,
    params: [now, run.job_id, botId, run.lease_generation, now],
    message: 'job_lease_changed',
  }, ...workflow._settleOps({ run, finalStatus: 'interrupted', actualCostUsd: 0, now })];
  if (run.role === 'worker') ops.push(...workerReadyOps(run.work_item_id, run.attempt_id, now));
  ops.push(eventOp({
    teamId: run.team_id, projectId: run.project_id, workItemId: run.work_item_id,
    attemptId: run.attempt_id, type: 'job.released', actorType: 'bot', actorId: botId,
    idempotencyKey: `job.released:${run.run_id}`, now,
  }));
  try {
    await workflow.db.transaction(ops);
  } catch (err) {
    if (!/job_lease_changed/.test(err.message)) throw err;
  }
}

export async function recoverExpiredLeases(workflow) {
  const now = workflow.now();
  const expired = await workflow.db.all(
    `SELECT * FROM jobs
       WHERE status IN ${ACTIVE_JOB_STATUSES} AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?
       ORDER BY lease_expires_at`,
    [now],
  );
  let recovered = 0;
  for (const job of expired) {
    const hasRetry = job.retry_count < job.max_retries;
    const operations = [{
      method: 'assertChange',
      sql: `UPDATE jobs
              SET status = ?, lease_owner = NULL, lease_expires_at = NULL,
                  retry_count = retry_count + 1, updated_at = ?
              WHERE job_id = ? AND lease_generation = ? AND status IN ${ACTIVE_JOB_STATUSES}
                AND lease_expires_at <= ?`,
      params: [hasRetry ? 'pending' : 'failed', now, job.job_id, job.lease_generation, now],
      message: 'job_lease_changed',
    }, {
      method: 'run',
      sql: `UPDATE projects SET budget_reserved_usd = MAX(0, budget_reserved_usd - (
                SELECT COALESCE(SUM(cost_reserved_usd), 0) FROM runs
                WHERE job_id = ? AND lease_generation = ? AND status = 'running')) WHERE project_id = ?`,
      params: [job.job_id, job.lease_generation, job.project_id],
    }, {
      method: 'run',
      sql: `UPDATE runs
              SET status = 'interrupted', ended_at = ?, duration_ms = MAX(0, ? - started_at),
                  cost_state = 'unknown', updated_at = ?
              WHERE job_id = ? AND lease_generation = ? AND status = 'running'`,
      params: [now, now, now, job.job_id, job.lease_generation],
    }, eventOp({
      teamId: job.team_id, projectId: job.project_id, workItemId: job.work_item_id,
      attemptId: job.attempt_id, type: hasRetry ? 'job.lease_expired' : 'job.failed',
      actorType: 'system', actorId: 'lease-recovery',
      idempotencyKey: `job.lease_expired:${job.job_id}:${job.lease_generation}`,
      payload: { retry: hasRetry }, now,
    })];
    if (hasRetry && job.job_type === 'worker') {
      operations.push(...workerReadyOps(job.work_item_id, job.attempt_id, now));
    }
    if (!hasRetry) {
      if (job.job_type === 'worker') {
        operations.push(
          {
            method: 'run',
            sql: `UPDATE work_items SET status = 'BLOCKED', blocked_reason = 'lease_expired',
                    status_version = status_version + 1, updated_at = ?
                    WHERE work_item_id = ?`,
            params: [now, job.work_item_id],
          },
          {
            method: 'run',
            sql: `UPDATE attempts SET status = 'failed', updated_at = ? WHERE attempt_id = ?`,
            params: [now, job.attempt_id],
          },
        );
      } else if (job.assignment_id) {
        operations.push({
          method: 'run',
          sql: `UPDATE review_assignments SET status = 'failed', updated_at = ?
                  WHERE assignment_id = ? AND status = 'pending'`,
          params: [now, job.assignment_id],
        });
      }
    }
    try {
      await workflow.db.transaction(operations);
      recovered += 1;
    } catch (err) {
      if (/job_lease_changed/.test(err.message)) continue;
      throw err;
    }
  }
  return { recovered };
}

// 旧版本把指向文件的说明当作正文。只有能从原轮次核实错件时才允许纠正，不能用复审绕过正常整改上限。
export async function misdeliveredDraft(workflow, attempt, workRoot) {
  const artifacts = await workflow.listArtifacts(attempt.attempt_id);
  if (artifacts.length !== 1 || artifacts[0].metadata.sourceName || artifacts[0].metadata.originalChecksum) return null;
  const [{ text }] = readFrozenText(artifacts);
  const file = declaredFile(text);
  if (!file) return null;
  const body = readDraft(workRoot, attempt.project_id, attempt.work_item_id, attempt.attempt_id, file);
  return body.equals(Buffer.from(text)) ? null : { name: file, content: body, metadata: { sourceName: file } };
}

export async function recoverReviews(workflow, { teamId, scope, actor, projectId, artifactStore, workRoot } = {}) {
  const team = await workflow.teams.requireOwner({ teamId, scope, actor });
  const project = await workflow.getProjectView(projectId, scope);
  if (team.status !== 'active' || project.teamId !== teamId || project.requesterUserId !== team.ownerUserId ||
      !['BLOCKED', 'REVIEWING', 'RUNNING'].includes(project.status)) {
    throw new CollabError('项目不可复审', 'invalid_state');
  }
  const items = await workflow.db.all(`SELECT * FROM work_items WHERE project_id=? AND status='BLOCKED'`, [projectId]);
  if (!items.length) throw new CollabError('没有待恢复的工作项', 'invalid_state');
  const now = workflow.now();
  const ops = [{ method: 'assertChange', sql: `UPDATE projects SET status='REVIEWING', blocked_reason=NULL,
      updated_at=?, status_version=status_version+1 WHERE project_id=? AND status_version=? AND requirement_version=?
      AND EXISTS (SELECT 1 FROM teams WHERE team_id=? AND status='active' AND config_version=?)`,
  params: [now, projectId, project.statusVersion, project.requirementVersion, teamId, team.configVersion], message: 'project_state_changed' }];
  for (const item of items) {
    const workItemId = item.work_item_id;
    const previous = await workflow.db.get(`SELECT * FROM attempts WHERE work_item_id=? AND attempt_number=?
        AND project_id=? AND requirement_version=? AND status='blocked'`,
    [workItemId, item.current_attempt, projectId, project.requirementVersion]);
    if (!previous || await workflow.db.get(`SELECT 1 FROM jobs WHERE attempt_id=? AND status IN ${ACTIVE_JOB_STATUSES}`, [previous.attempt_id])) {
      throw new CollabError('原轮次已变化或仍在运行', 'invalid_state');
    }
    const from = previous.attempt_id;
    const corrected = await workflow.misdeliveredDraft(previous, workRoot);
    if (!item.blocked_reason?.startsWith('reviewer_execute_failed:') &&
        !(corrected && item.blocked_reason === 'max_reworks_exceeded')) {
      throw new CollabError('不能自动恢复业务退回或未确认的交付错误', 'invalid_state');
    }
    const original = await workflow.listArtifacts(from);
    if (!original.length) throw new CollabError('缺少原始冻结成果', 'artifact_missing');
    const sources = corrected ? [corrected] : readFrozenText(original).map(({ kind, text }, i) => ({
      kind, content: text, metadata: { ...original[i].metadata, originalChecksum: original[i].checksum },
    }));
    let credit = 0;
    if (item.reworks) {
      const prior = await workflow.db.all(`SELECT a.* FROM attempts a WHERE a.work_item_id=? AND a.status='rework'
          AND a.requirement_version=? AND EXISTS (SELECT 1 FROM reviews r WHERE r.attempt_id=a.attempt_id AND r.verdict='REWORK')
          AND NOT EXISTS (SELECT 1 FROM events e JOIN attempts recovered ON recovered.attempt_id=e.attempt_id
            WHERE e.work_item_id=a.work_item_id AND e.type='work_item.recovered' AND recovered.attempt_number>a.attempt_number)`,
      [workItemId, project.requirementVersion]);
      for (const old of prior) {
        try { if (await workflow.misdeliveredDraft(old, workRoot)) credit++; }
        catch { /* 历史材料不足，不返还该次整改 */ }
      }
    }
    credit = Math.min(credit, item.reworks);
    const attemptId = newId('attempt');
    const number = item.current_attempt + 1;
    const frozen = artifactStore.freeze({ teamId, projectId, workItemId, attemptId, artifacts: sources });
    readFrozenText(frozen);
    const attempt = { attempt_id: attemptId, attempt_number: number };
    const ref = { team_id: teamId, project_id: projectId, work_item_id: workItemId };
    ops.push({ method: 'assertChange', sql: `UPDATE work_items SET status='REVIEWING', current_attempt=?,
          blocked_reason=NULL, reworks=MAX(0,reworks-?), status_version=status_version+1, updated_at=?
          WHERE work_item_id=? AND status='BLOCKED' AND status_version=?`,
      params: [number, credit, now, workItemId, item.status_version], message: 'work_item_state_changed' },
    { method: 'run', sql: `INSERT INTO attempts (attempt_id,work_item_id,project_id,attempt_number,worker_bot_id,
        requirement_version,base_revision,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,'reviewing',?,?)`,
    params: [attemptId, workItemId, projectId, number, previous.worker_bot_id, previous.requirement_version, previous.base_revision, now, now] },
    ...await workflow._artifactOps(ref, attempt, frozen, now));
    ops.push({ method: 'run', sql: `UPDATE jobs SET status='cancelled', updated_at=?
        WHERE attempt_id=? AND status='pending'`, params: [now, from] });
    const reviewers = await workflow._assignReviews(ops, ref, item, attempt, now, from);
    if (!reviewers.length || reviewers.some(id => !team.reviewerBotIds.includes(id))) {
      throw new CollabError('原审查配置已变化', 'invalid_state');
    }
    ops.push(eventOp({ teamId, projectId, workItemId, attemptId, type: 'work_item.recovered', actorType: 'user',
      actorId: team.ownerUserId, payload: { from, credit, corrected: Boolean(corrected) },
      idempotencyKey: `work_item.recovered:${from}`, now }));
  }
  await workflow.db.transaction(ops);
  return workflow.getProjectView(projectId, scope);
}
