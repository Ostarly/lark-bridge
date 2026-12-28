import { newId, parseJson, eventOp } from './shared.js';

export async function reconcileAttempt(workflow, attemptId) {
  const attempt = await workflow.db.get('SELECT * FROM attempts WHERE attempt_id = ?', [attemptId]);
  if (!attempt) return null;
  const workItem = await workflow.db.get('SELECT * FROM work_items WHERE work_item_id = ?', [attempt.work_item_id]);
  const project = await workflow.db.get('SELECT * FROM projects WHERE project_id = ?', [attempt.project_id]);
  if (!workItem || !project || project.status === 'PAUSED') return null;
  if (workItem.status !== 'REVIEWING' || workItem.current_attempt !== attempt.attempt_number) {
    return null;
  }
  const assignments = await workflow.db.all(
    'SELECT * FROM review_assignments WHERE attempt_id = ? ORDER BY assignment_id',
    [attemptId],
  );
  if (assignments.length === 0) return null;
  if (assignments.some((row) => row.status === 'failed')) {
    const at = workflow.now();
    try {
      await workflow.db.transaction([
        {
          method: 'assertChange',
          sql: `UPDATE work_items SET status = 'BLOCKED', blocked_reason = 'reviewer_unavailable',
                  status_version = status_version + 1, updated_at = ?
                  WHERE work_item_id = ? AND status = 'REVIEWING' AND status_version = ?`,
          params: [at, workItem.work_item_id, workItem.status_version],
          message: 'work_item_state_changed',
        },
        {
          method: 'run',
          sql: `UPDATE attempts SET status = 'blocked', updated_at = ? WHERE attempt_id = ?`,
          params: [at, attemptId],
        },
        {
          method: 'run',
          sql: `UPDATE projects SET status = 'BLOCKED', blocked_reason = 'reviewer_unavailable',
                  status_version = status_version + 1, updated_at = ?
                  WHERE project_id = ? AND status IN ('PLANNING', 'RUNNING', 'REVIEWING')`,
          params: [at, project.project_id],
        },
        eventOp({
          teamId: workItem.team_id, projectId: project.project_id,
          workItemId: workItem.work_item_id, attemptId, type: 'work_item.blocked',
          actorType: 'system', actorId: 'review-reconcile',
          reason: 'reviewer_unavailable',
          idempotencyKey: `work_item.blocked:${attemptId}:reviewer_unavailable`,
          now: at,
        }),
      ]);
    } catch (err) {
      if (!/work_item_state_changed/.test(err.message)) throw err;
    }
    return null;
  }
  if (assignments.some((row) => row.status !== 'submitted')) return null;
  const reviews = await workflow.db.all(
    `SELECT r.* FROM reviews r
       JOIN review_assignments a ON a.assignment_id = r.assignment_id
       WHERE a.attempt_id = ?`,
    [attemptId],
  );
  if (reviews.length !== assignments.length) return null;
  const verdicts = reviews.map((row) => row.verdict);
  const at = workflow.now();
  const rework = verdicts.includes('REWORK');
  const blocked = verdicts.includes('BLOCKED');
  if (rework) {
    const findings = reviews.flatMap((row) => parseJson(row.findings_json, []));
    if (workItem.reworks >= workItem.max_reworks) {
      try {
        await workflow.db.transaction([
          {
            method: 'assertChange',
            sql: `UPDATE work_items SET status = 'BLOCKED', blocked_reason = 'max_reworks_exceeded',
                    status_version = status_version + 1, updated_at = ?
                    WHERE work_item_id = ? AND status = 'REVIEWING' AND status_version = ?`,
            params: [at, workItem.work_item_id, workItem.status_version],
            message: 'work_item_state_changed',
          },
          {
            method: 'run',
            sql: `UPDATE attempts SET status = 'blocked', updated_at = ? WHERE attempt_id = ?`,
            params: [at, attemptId],
          },
          {
            method: 'run',
            sql: `UPDATE projects SET status = 'BLOCKED', blocked_reason = 'max_reworks_exceeded',
                    status_version = status_version + 1, updated_at = ?
                    WHERE project_id = ? AND status IN ('PLANNING', 'RUNNING', 'REVIEWING')`,
            params: [at, project.project_id],
          },
          eventOp({
            teamId: workItem.team_id, projectId: project.project_id,
            workItemId: workItem.work_item_id, attemptId, type: 'work_item.blocked',
            actorType: 'system', actorId: 'review-reconcile', reason: 'max_reworks_exceeded',
            idempotencyKey: `work_item.blocked:${attemptId}:max_reworks_exceeded`,
            payload: { findings }, now: at,
          }),
        ]);
      } catch (err) {
        if (!/work_item_state_changed/.test(err.message)) throw err;
      }
      return null;
    }
    const nextNumber = workItem.current_attempt + 1;
    const nextAttemptId = newId('attempt');
    const nextJobId = newId('job');
    const contract = parseJson(workItem.contract_json, {});
    const payload = {
      workItemId: workItem.work_item_id,
      attemptId: nextAttemptId,
      attemptNumber: nextNumber,
      workerBotId: workItem.worker_bot_id,
      reviewerBotIds: parseJson(workItem.reviewer_bot_ids_json, []),
      reviewMode: workItem.review_mode,
      objective: workItem.objective,
      acceptance: contract.acceptance || [],
      estimatedCostUsd: Number(contract.estimatedCostUsd || 0),
      reworkOfAttemptId: attemptId,
      findings,
    };
    try {
      await workflow.db.transaction([
        {
          method: 'assertChange',
          sql: `UPDATE work_items
                  SET status = 'READY', current_attempt = ?, reworks = reworks + 1,
                      status_version = status_version + 1, updated_at = ?
                  WHERE work_item_id = ? AND status = 'REVIEWING' AND status_version = ?`,
          params: [nextNumber, at, workItem.work_item_id, workItem.status_version],
          message: 'work_item_state_changed',
        },
        {
          method: 'run',
          sql: "UPDATE attempts SET status = 'rework', updated_at = ? WHERE attempt_id = ?",
          params: [at, attemptId],
        },
        {
          method: 'run',
          sql: `INSERT INTO attempts (
              attempt_id, work_item_id, project_id, attempt_number, worker_bot_id,
              requirement_version, base_revision, status, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 'ready', ?, ?)`,
          params: [
            nextAttemptId, workItem.work_item_id, project.project_id, nextNumber,
            workItem.worker_bot_id, attempt.requirement_version, attempt.base_revision, at, at,
          ],
        },
        {
          method: 'run',
          sql: `INSERT INTO jobs (
              job_id, team_id, project_id, work_item_id, attempt_id, target_bot_id,
              job_type, status, available_at, repository, estimated_cost_usd,
              idempotency_key, payload_json, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, 'worker', 'pending', ?, ?, ?, ?, ?, ?, ?)`,
          params: [
            nextJobId, workItem.team_id, project.project_id, workItem.work_item_id,
            nextAttemptId, workItem.worker_bot_id, at, workItem.repository,
            Number(contract.estimatedCostUsd || 0),
            `work:${workItem.work_item_id}:${nextNumber}`, JSON.stringify(payload), at, at,
          ],
        },
        {
          method: 'run',
          sql: `UPDATE projects SET status = 'RUNNING', status_version = status_version + 1, updated_at = ?
                  WHERE project_id = ? AND status IN ('REVIEWING', 'PLANNING')`,
          params: [at, project.project_id],
        },
        eventOp({
          teamId: workItem.team_id, projectId: project.project_id,
          workItemId: workItem.work_item_id, attemptId, type: 'work_item.rework',
          actorType: 'system', actorId: 'review-reconcile',
          idempotencyKey: `work_item.rework:${attemptId}`,
          payload: { nextAttempt: nextNumber, findings }, now: at,
        }),
      ]);
    } catch (err) {
      if (!/work_item_state_changed/.test(err.message)) throw err;
    }
    return null;
  }
  if (blocked) {
    try {
      await workflow.db.transaction([
        {
          method: 'assertChange',
          sql: `UPDATE work_items SET status = 'BLOCKED', blocked_reason = 'reviewer_blocked',
                  status_version = status_version + 1, updated_at = ?
                  WHERE work_item_id = ? AND status = 'REVIEWING' AND status_version = ?`,
          params: [at, workItem.work_item_id, workItem.status_version],
          message: 'work_item_state_changed',
        },
        {
          method: 'run',
          sql: "UPDATE attempts SET status = 'blocked', updated_at = ? WHERE attempt_id = ?",
          params: [at, attemptId],
        },
        {
          method: 'run',
          sql: `UPDATE projects SET status = 'BLOCKED', blocked_reason = 'reviewer_blocked',
                  status_version = status_version + 1, updated_at = ?
                  WHERE project_id = ? AND status IN ('PLANNING', 'RUNNING', 'REVIEWING')`,
          params: [at, project.project_id],
        },
        eventOp({
          teamId: workItem.team_id, projectId: project.project_id,
          workItemId: workItem.work_item_id, attemptId, type: 'work_item.blocked',
          actorType: 'system', actorId: 'review-reconcile', reason: 'reviewer_blocked',
          idempotencyKey: `work_item.blocked:${attemptId}:reviewer_blocked`,
          now: at,
        }),
      ]);
    } catch (err) {
      if (!/work_item_state_changed/.test(err.message)) throw err;
    }
    return null;
  }
  const ops = await workflow._acceptanceOps({
    workItem, project, attempt, eventType: 'work_item.accepted',
    actor: { userType: 'system', userId: 'review-reconcile' }, reason: null, evidence: null,
  });
  try {
    await workflow.db.transaction(ops);
  } catch (err) {
    if (/work_item_state_changed|project_state_changed/.test(err.message)) return null;
    throw err;
  }
  return workflow.getWorkItemView(workItem.work_item_id);
}

export async function reconcileReviews(workflow) {
  const rows = await workflow.db.all(`SELECT a.attempt_id FROM attempts a
      JOIN projects p ON p.project_id = a.project_id
      JOIN review_assignments r ON r.attempt_id = a.attempt_id
      WHERE a.status = 'reviewing' AND p.status IN ('REVIEWING','RUNNING')
      GROUP BY a.attempt_id HAVING SUM(r.status = 'pending') = 0 OR SUM(r.status = 'failed') > 0`);
  for (const row of rows) await workflow._reconcileAttempt(row.attempt_id);
}
