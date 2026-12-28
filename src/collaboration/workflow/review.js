import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { CollabError } from '../errors.js';
import { ACTIVE_JOB_STATUSES, newId, required, money, parseJson, eventOp } from './shared.js';

function artifactChecksum(artifact) {
  if (typeof artifact.checksum === 'string' && artifact.checksum.trim()) return artifact.checksum.trim();
  const location = required(artifact.location, 'artifact.location');
  try {
    return `sha256:${createHash('sha256').update(readFileSync(location)).digest('hex')}`;
  } catch {
    throw new CollabError(`成果不可读：${location}`, 'artifact_unreadable');
  }
}

export async function artifactOps(workflow, job, attempt, artifacts, now) {
  const existingArtifacts = await workflow.db.all(
    'SELECT kind, MAX(version) AS version FROM artifacts WHERE attempt_id = ? GROUP BY kind',
    [attempt.attempt_id],
  );
  const nextVersion = new Map(existingArtifacts.map((row) => [row.kind, Number(row.version) + 1]));
  return (Array.isArray(artifacts) ? artifacts : []).map((artifact) => {
    if (!artifact || typeof artifact !== 'object') {
      throw new CollabError('成果格式无效', 'invalid_input');
    }
    const kind = required(artifact.kind, 'artifact.kind');
    const location = required(artifact.location, 'artifact.location');
    const version = Number.isInteger(artifact.version) && artifact.version > 0
      ? artifact.version
      : (nextVersion.get(kind) || 1);
    nextVersion.set(kind, version + 1);
    return {
      method: 'run',
      sql: `INSERT INTO artifacts (
          artifact_id, team_id, project_id, work_item_id, attempt_id, kind,
          location, version, checksum, metadata_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [
        newId('artifact'), job.team_id, job.project_id, job.work_item_id,
        attempt.attempt_id, kind, location, version, artifactChecksum(artifact),
        JSON.stringify(artifact.metadata || {}), now,
      ],
    };
  });
}

export async function assignReviews(workflow, ops, job, workItem, attempt, now, recoveredFrom) {
  const contract = parseJson(workItem.contract_json, {});
  const allReviewers = parseJson(workItem.reviewer_bot_ids_json, []);
  const history = await workflow.db.all(
    'SELECT DISTINCT worker_bot_id FROM attempts WHERE work_item_id = ?',
    [workItem.work_item_id],
  );
  const executed = new Set(history.map((row) => row.worker_bot_id));
  const eligibleReviewers = allReviewers.filter((botId) => !executed.has(botId));
  const chosen = workItem.review_mode === 'all'
    ? eligibleReviewers
    : eligibleReviewers.slice(0, 1);
  const reviewEstimated = Number(contract.reviewEstimatedCostUsd || 0);
  for (const reviewerBotId of chosen) {
    const assignmentId = newId('assign');
    const reviewJobId = newId('job');
    ops.push(
      {
        method: 'run',
        sql: `INSERT INTO review_assignments (
            assignment_id, team_id, project_id, work_item_id, attempt_id,
            reviewer_bot_id, required, status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, 1, 'pending', ?, ?)`,
        params: [
          assignmentId, job.team_id, job.project_id, job.work_item_id,
          attempt.attempt_id, reviewerBotId, now, now,
        ],
      },
      {
        method: 'run',
        sql: `INSERT INTO jobs (
            job_id, team_id, project_id, work_item_id, attempt_id, assignment_id,
            target_bot_id, job_type, status, available_at, repository,
            estimated_cost_usd, idempotency_key, payload_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'reviewer', 'pending', ?, NULL, ?, ?, ?, ?, ?)`,
        params: [
          reviewJobId, job.team_id, job.project_id, job.work_item_id,
          attempt.attempt_id, assignmentId, reviewerBotId, now, reviewEstimated,
          `review:${attempt.attempt_id}:${reviewerBotId}`,
          JSON.stringify({
            workItemId: job.work_item_id,
            attemptId: attempt.attempt_id,
            attemptNumber: attempt.attempt_number,
            assignmentId,
            reviewerBotId,
            reviewMode: workItem.review_mode,
            recoveredFrom,
          }),
          now, now,
        ],
      },
    );
  }
  return chosen;
}

export async function submitJob(workflow, {
  jobId, botId, leaseGeneration, artifacts = [], actualCostUsd = 0,
} = {}) {
  const id = required(jobId, 'jobId');
  const bot = required(botId, 'botId');
  const generation = Number(leaseGeneration);
  const actual = money(actualCostUsd, 'actualCostUsd');
  const now = workflow.now();
  const job = await workflow.db.get('SELECT * FROM jobs WHERE job_id = ?', [id]);
  if (!job) throw new CollabError('Job 不存在', 'job_not_found');
  if (job.job_type !== 'worker') throw new CollabError('只有 Worker Job 可提交成果', 'invalid_job_type');
  if (job.target_bot_id !== bot) throw new CollabError('Bot 与 Job 不匹配', 'job_owner_mismatch');
  if (job.lease_generation !== generation) throw new CollabError('租约代次不匹配', 'lease_invalid');
  const run = await workflow.db.get(
    `SELECT * FROM runs WHERE job_id = ? AND lease_generation = ? AND status = 'running'
       ORDER BY started_at DESC LIMIT 1`,
    [id, generation],
  );
  if (!run) throw new CollabError('运行记录不存在或已结束', 'run_not_running');
  const workItem = await workflow.db.get('SELECT * FROM work_items WHERE work_item_id = ?', [job.work_item_id]);
  const attempt = await workflow.db.get('SELECT * FROM attempts WHERE attempt_id = ?', [job.attempt_id]);
  if (!workItem || !attempt) throw new CollabError('工作项或轮次不存在', 'work_item_not_found');
  if (workItem.current_attempt !== attempt.attempt_number) {
    throw new CollabError('只能提交当前轮次成果', 'stale_attempt');
  }
  const artifactOps = await workflow._artifactOps(job, attempt, artifacts, now);
  const ops = [
    {
      method: 'assertChange',
      sql: `UPDATE jobs SET status = 'submitted', updated_at = ?
              WHERE job_id = ? AND target_bot_id = ? AND lease_generation = ?
                AND status IN ${ACTIVE_JOB_STATUSES} AND lease_expires_at > ?`,
      params: [now, id, bot, generation, now],
      message: 'lease_invalid',
    },
    ...workflow._settleOps({ run, finalStatus: 'completed', actualCostUsd: actual, now }),
    ...artifactOps,
    {
      method: 'assertChange',
      sql: `UPDATE attempts SET status = 'reviewing', updated_at = ?
              WHERE attempt_id = ? AND status = 'running'`,
      params: [now, attempt.attempt_id],
      message: 'attempt_not_running',
    },
    {
      method: 'assertChange',
      sql: `UPDATE work_items
              SET status = 'REVIEWING', status_version = status_version + 1, updated_at = ?
              WHERE work_item_id = ? AND status IN ('RUNNING', 'DISPATCHED', 'ACKED') AND status_version = ?`,
      params: [now, job.work_item_id, workItem.status_version],
      message: 'work_item_state_changed',
    },
    {
      method: 'run',
      sql: `UPDATE projects SET status = 'REVIEWING', status_version = status_version + 1, updated_at = ?
              WHERE project_id = ? AND status IN ('PLANNING', 'RUNNING')`,
      params: [now, job.project_id],
    },
    eventOp({
      teamId: job.team_id, projectId: job.project_id, workItemId: job.work_item_id,
      attemptId: attempt.attempt_id, type: 'work_item.submitted',
      actorType: 'bot', actorId: bot,
      idempotencyKey: `work_item.submitted:${attempt.attempt_id}`,
      payload: { artifactCount: artifactOps.length, actualCostUsd: actual }, now,
    }),
  ];

  const chosen = await workflow._assignReviews(ops, job, workItem, attempt, now);
  try {
    await workflow.db.transaction(ops);
  } catch (err) {
    if (/lease_invalid/.test(err.message)) throw new CollabError('租约无效或已过期', 'lease_invalid');
    if (/work_item_state_changed/.test(err.message)) throw new CollabError('工作项状态已变化', 'stale_attempt');
    if (/artifact_unreadable/.test(err.message)) throw new CollabError(err.message, 'artifact_unreadable');
    if (/UNIQUE constraint failed: artifacts/i.test(err.message)) {
      throw new CollabError('成果版本冲突', 'artifact_conflict');
    }
    throw err;
  }
  return {
    job: await workflow.getJob(id),
    workItem: await workflow.getWorkItemView(job.work_item_id),
    reviewAssignments: chosen.length,
  };
}

export async function matchesExactOutput(workflow, workItem, attemptId) {
  const { exactOutput } = parseJson(workItem.contract_json, {});
  if (exactOutput == null) return true;
  const artifacts = await workflow.listArtifacts(attemptId);
  if (artifacts.length !== 1 || artifacts[0].kind !== 'output') return false;
  const expected = Buffer.from(exactOutput);
  return artifacts[0].checksum === `sha256:${createHash('sha256').update(expected).digest('hex')}` &&
    readFileSync(artifacts[0].location).equals(expected);
}

export async function submitReview(workflow, {
  jobId, botId, leaseGeneration, verdict, findings = [], evidence = {}, actualCostUsd = 0,
} = {}) {
  const id = required(jobId, 'jobId');
  const bot = required(botId, 'botId');
  const generation = Number(leaseGeneration);
  if (!['PASS', 'REWORK', 'BLOCKED'].includes(verdict)) {
    throw new CollabError('审查结论无效', 'invalid_input');
  }
  const actual = money(actualCostUsd, 'actualCostUsd');
  const now = workflow.now();
  const job = await workflow.db.get('SELECT * FROM jobs WHERE job_id = ?', [id]);
  if (!job) throw new CollabError('Job 不存在', 'job_not_found');
  if (job.job_type !== 'reviewer') throw new CollabError('只有 Reviewer Job 可提交审查', 'invalid_job_type');
  if (job.target_bot_id !== bot) throw new CollabError('Bot 与 Job 不匹配', 'job_owner_mismatch');
  if (job.lease_generation !== generation) throw new CollabError('租约代次不匹配', 'lease_invalid');
  const assignment = await workflow.db.get(
    'SELECT * FROM review_assignments WHERE assignment_id = ?',
    [job.assignment_id],
  );
  if (!assignment) throw new CollabError('审查分配不存在', 'assignment_not_found');
  if (assignment.reviewer_bot_id !== bot) throw new CollabError('审查者与分配不匹配', 'assignment_mismatch');
  const roleRow = await workflow.db.get(
    `SELECT 1 AS ok FROM team_bot_roles
       WHERE team_id = ? AND bot_id = ? AND role = 'reviewer'`,
    [assignment.team_id, bot],
  );
  if (!roleRow) throw new CollabError('审查者已失去该团队 Reviewer 角色', 'reviewer_role_revoked');
  if (assignment.status !== 'pending') {
    throw new CollabError('审查分配已处理或失效', 'assignment_not_pending');
  }
  const workItem = await workflow.db.get('SELECT * FROM work_items WHERE work_item_id = ?', [assignment.work_item_id]);
  const attempt = await workflow.db.get('SELECT * FROM attempts WHERE attempt_id = ?', [assignment.attempt_id]);
  if (!workItem || !attempt || workItem.status !== 'REVIEWING' ||
      workItem.current_attempt !== attempt.attempt_number) {
    throw new CollabError('该轮次审查已失效', 'stale_attempt');
  }
  const history = await workflow.db.all(
    'SELECT DISTINCT worker_bot_id FROM attempts WHERE work_item_id = ?',
    [assignment.work_item_id],
  );
  if (history.some((row) => row.worker_bot_id === bot)) {
    throw new CollabError('实际执行者不能验收自己的成果', 'self_review');
  }
  const team = await workflow.db.get('SELECT status FROM teams WHERE team_id = ?', [assignment.team_id]);
  if (!team || team.status !== 'active') throw new CollabError('团队未处于启用状态', 'team_not_active');
  const run = await workflow.db.get(
    `SELECT * FROM runs WHERE job_id = ? AND lease_generation = ? AND status = 'running'
       ORDER BY started_at DESC LIMIT 1`,
    [id, generation],
  );
  if (!run) throw new CollabError('运行记录不存在或已结束', 'run_not_running');
  if (verdict === 'PASS' && !await workflow._matchesExactOutput(workItem, attempt.attempt_id)) {
    verdict = 'REWORK';
    findings = [{ issue: '完整原文与 exactOutput 不一致，请只交付指定内容，不要加包装或代写验收结论。' }];
    evidence = { ...evidence, modelVerdict: 'PASS', exactMatch: false };
  }
  const reviewId = newId('review');
  const ops = [
    {
      method: 'assertChange',
      sql: `UPDATE review_assignments SET status = 'submitted', updated_at = ?
              WHERE assignment_id = ? AND status = 'pending'`,
      params: [now, assignment.assignment_id],
      message: 'assignment_not_pending',
    },
    {
      method: 'assertChange',
      sql: `UPDATE jobs SET status = 'completed', updated_at = ?
              WHERE job_id = ? AND target_bot_id = ? AND lease_generation = ?
                AND status IN ${ACTIVE_JOB_STATUSES} AND lease_expires_at > ?`,
      params: [now, id, bot, generation, now],
      message: 'lease_invalid',
    },
    ...workflow._settleOps({ run, finalStatus: 'completed', actualCostUsd: actual, now }),
    {
      method: 'run',
      sql: `INSERT INTO reviews (
          review_id, assignment_id, team_id, project_id, work_item_id,
          attempt_id, reviewer_bot_id, verdict, findings_json, evidence_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [
        reviewId, assignment.assignment_id, assignment.team_id, assignment.project_id,
        assignment.work_item_id, assignment.attempt_id, assignment.reviewer_bot_id,
        verdict, JSON.stringify(findings), JSON.stringify(evidence), now,
      ],
    },
    eventOp({
      teamId: assignment.team_id, projectId: assignment.project_id,
      workItemId: assignment.work_item_id, attemptId: assignment.attempt_id,
      type: 'review.submitted', actorType: 'bot', actorId: bot,
      idempotencyKey: `review.submitted:${assignment.assignment_id}`,
      payload: { verdict }, now,
    }),
  ];
  try {
    await workflow.db.transaction(ops);
  } catch (err) {
    if (/lease_invalid/.test(err.message)) throw new CollabError('租约无效或已过期', 'lease_invalid');
    if (/assignment_not_pending/.test(err.message)) {
      throw new CollabError('审查分配已处理或失效', 'assignment_not_pending');
    }
    throw err;
  }
  await workflow._reconcileAttempt(assignment.attempt_id);
  return {
    review: await workflow.db.get('SELECT * FROM reviews WHERE review_id = ?', [reviewId]),
    workItem: await workflow.getWorkItemView(assignment.work_item_id),
  };
}
