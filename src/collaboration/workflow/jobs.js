import { CollabError } from '../errors.js';
import { ACTIVE_JOB_STATUSES, newId, required, money, eventOp, blockIfStalled } from './shared.js';

// 候选查询与事务内抢占共用条件，避免不可运行的队首占满候选窗口。
const runnableProject = `(status IN ('RUNNING', 'REVIEWING') OR (status = 'BLOCKED' AND blocked_reason = 'reviewer_unavailable'))`;
const eligibleJob = `status = 'pending' AND available_at <= ?
      AND (SELECT status FROM teams WHERE team_id = jobs.team_id) = 'active'
      AND (SELECT status FROM bots WHERE bot_id = jobs.target_bot_id) = 'active'
      AND EXISTS (SELECT 1 FROM team_bot_roles r WHERE r.team_id = jobs.team_id
                  AND r.bot_id = jobs.target_bot_id AND r.role = jobs.job_type)
      AND NOT EXISTS (SELECT 1 FROM task_dependencies d JOIN work_items w ON w.work_item_id = d.depends_on_work_item_id
                      WHERE d.work_item_id = jobs.work_item_id AND w.status <> 'ACCEPTED')
      AND (SELECT COUNT(*) FROM jobs j2
           WHERE j2.target_bot_id = jobs.target_bot_id
             AND j2.status IN ${ACTIVE_JOB_STATUSES}) <
          (SELECT max_concurrency FROM bots WHERE bot_id = jobs.target_bot_id)
      AND (CASE jobs.job_type
        WHEN 'worker' THEN
          (SELECT COUNT(*) FROM jobs j2
           WHERE j2.team_id = jobs.team_id AND j2.job_type = 'worker'
             AND j2.status IN ${ACTIVE_JOB_STATUSES}) <
          (SELECT CAST(json_extract(policy_json, '$.maxConcurrentWorkers') AS INTEGER)
             FROM teams WHERE team_id = jobs.team_id)
          AND (jobs.repository IS NULL OR (SELECT COUNT(*) FROM jobs j2
               WHERE j2.repository = jobs.repository AND j2.job_type = 'worker'
                 AND j2.status IN ${ACTIVE_JOB_STATUSES}) <
               (SELECT CAST(json_extract(policy_json, '$.maxConcurrentWritesPerRepo') AS INTEGER)
                  FROM teams WHERE team_id = jobs.team_id))
        WHEN 'reviewer' THEN
          (SELECT COUNT(*) FROM jobs j2
           WHERE j2.team_id = jobs.team_id AND j2.job_type = 'reviewer'
             AND j2.status IN ${ACTIVE_JOB_STATUSES}) <
          (SELECT CAST(json_extract(policy_json, '$.maxConcurrentReviews') AS INTEGER)
             FROM teams WHERE team_id = jobs.team_id)
        ELSE 1
      END) = 1`;

function claimSql() {
  // 租约、团队/Bot 状态、Bot 全局并发、团队角色并发、同仓写入和预算都在同一条件更新中核对。
  return `UPDATE jobs
    SET status = 'claimed',
        lease_generation = lease_generation + 1,
        lease_owner = ?,
        lease_expires_at = ?,
        updated_at = ?
    WHERE job_id = ?
      AND ${eligibleJob}`;
}

export async function claimJob(workflow, { botId, leaseMs = 60_000 } = {}) {
  const target = required(botId, 'botId');
  const bot = await workflow.db.get('SELECT * FROM bots WHERE bot_id = ?', [target]);
  if (!bot) throw new CollabError('Bot 不存在', 'bot_not_found');
  if (bot.status !== 'active') throw new CollabError('Bot 已停用', 'bot_disabled');
  const now = workflow.now();
  const candidates = await workflow.db.all(
    `SELECT * FROM jobs
       WHERE target_bot_id = ? AND ${eligibleJob}
         AND EXISTS (SELECT 1 FROM projects WHERE project_id = jobs.project_id AND ${runnableProject}
           AND budget_spent_usd + budget_reserved_usd + jobs.estimated_cost_usd <= budget_limit_usd + 0.000001)
         AND NOT EXISTS (SELECT 1 FROM work_items w WHERE w.work_item_id = jobs.work_item_id AND w.status = 'CREATED')
       ORDER BY available_at, created_at, rowid LIMIT 20`,
    [target, now],
  );
  for (const job of candidates) {
    const nextGeneration = job.lease_generation + 1;
    const runId = newId('run');
    const expiresAt = now + leaseMs;
    const reserve = job.estimated_cost_usd;
    const operations = [
      {
        method: 'assertChange',
        sql: `UPDATE projects
                SET budget_reserved_usd = budget_reserved_usd + ?, updated_at = ?
                WHERE project_id = ?
                  AND ${runnableProject}
                  AND budget_spent_usd + budget_reserved_usd + ? <= budget_limit_usd + 0.000001`,
        params: [reserve, now, job.project_id, reserve],
        message: 'budget_exhausted',
      },
      {
        method: 'assertChange',
        sql: claimSql(),
        params: [target, expiresAt, now, job.job_id, now],
        message: 'job_not_claimable',
      },
      {
        method: 'run',
        sql: `INSERT INTO runs (
            run_id, job_id, team_id, project_id, work_item_id, attempt_id,
            role, bot_id, lease_generation, session_key, status,
            cost_reserved_usd, cost_state, started_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, 'reserved', ?, ?)`,
        params: [
          runId, job.job_id, job.team_id, job.project_id, job.work_item_id,
          job.attempt_id, job.job_type, target, nextGeneration,
          `collab:${job.team_id}:${job.project_id}:${job.work_item_id || '-'}:${job.attempt_id || '-'}:${job.job_type}:${target}:${runId}`,
          reserve, now, now,
        ],
      },
    ];
    if (job.job_type === 'worker') {
      operations.push(
        {
          method: 'assertChange',
          sql: `UPDATE work_items
                  SET status = 'RUNNING', status_version = status_version + 1, updated_at = ?
                  WHERE work_item_id = ? AND status IN ('READY', 'DISPATCHED', 'ACKED', 'REWORK')`,
          params: [now, job.work_item_id],
          message: 'work_item_not_runnable',
        },
        {
          method: 'assertChange',
          sql: `UPDATE attempts SET status = 'running', updated_at = ?
                  WHERE attempt_id = ? AND status = 'ready'`,
          params: [now, job.attempt_id],
          message: 'attempt_not_runnable',
        },
      );
    }
    operations.push(eventOp({
      teamId: job.team_id, projectId: job.project_id, workItemId: job.work_item_id,
      attemptId: job.attempt_id, type: 'job.claimed', actorType: 'bot', actorId: target,
      idempotencyKey: `job.claimed:${job.job_id}:${nextGeneration}`,
      payload: { jobType: job.job_type, runId }, now,
    }));
    try {
      await workflow.db.transaction(operations);
    } catch (err) {
      if (/budget_exhausted|job_not_claimable|work_item_not_runnable|attempt_not_runnable/.test(err.message)) {
        continue;
      }
      throw err;
    }
    const claimed = await workflow.getJob(job.job_id);
    return { ...claimed, runId };
  }
  return null;
}

export async function ackJob(workflow, { jobId, botId, leaseGeneration } = {}) {
  const id = required(jobId, 'jobId');
  const bot = required(botId, 'botId');
  const generation = Number(leaseGeneration);
  const now = workflow.now();
  try {
    await workflow.db.transaction([{
      method: 'assertChange',
      sql: `UPDATE jobs SET status = 'acked', updated_at = ?
              WHERE job_id = ? AND target_bot_id = ? AND lease_generation = ?
                AND status = 'claimed' AND lease_expires_at > ?`,
      params: [now, id, bot, generation, now],
      message: 'lease_invalid',
    }]);
  } catch (err) {
    if (/lease_invalid/.test(err.message)) throw new CollabError('租约无效或已过期', 'lease_invalid');
    throw err;
  }
  return workflow.getJob(id);
}

export async function renewLease(workflow, { jobId, botId, leaseGeneration, leaseMs = 60_000 } = {}) {
  const id = required(jobId, 'jobId');
  const bot = required(botId, 'botId');
  const generation = Number(leaseGeneration);
  const now = workflow.now();
  try {
    await workflow.db.transaction([{
      method: 'assertChange',
      sql: `UPDATE jobs SET lease_expires_at = ?, updated_at = ?
              WHERE job_id = ? AND target_bot_id = ? AND lease_generation = ?
                AND status IN ${ACTIVE_JOB_STATUSES} AND lease_expires_at > ?`,
      params: [now + leaseMs, now, id, bot, generation, now],
      message: 'lease_invalid',
    }]);
  } catch (err) {
    if (/lease_invalid/.test(err.message)) throw new CollabError('租约无效或已过期', 'lease_invalid');
    throw err;
  }
  return workflow.getJob(id);
}

export async function failJob(workflow, { jobId, botId, leaseGeneration, reason = 'job failed', actualCostUsd = 0 } = {}) {
  const id = required(jobId, 'jobId');
  const bot = required(botId, 'botId');
  const generation = Number(leaseGeneration);
  const actual = actualCostUsd === null ? null : money(actualCostUsd, 'actualCostUsd');
  const at = workflow.now();
  const job = await workflow.db.get('SELECT * FROM jobs WHERE job_id = ?', [id]);
  if (!job) throw new CollabError('Job 不存在', 'job_not_found');
  if (job.target_bot_id !== bot) throw new CollabError('Bot 与 Job 不匹配', 'job_owner_mismatch');
  if (job.lease_generation !== generation) throw new CollabError('租约代次不匹配', 'lease_invalid');
  const run = await workflow.db.get(
    `SELECT * FROM runs WHERE job_id = ? AND lease_generation = ? AND status = 'running'
       ORDER BY started_at DESC LIMIT 1`,
    [id, generation],
  );
  if (!run) throw new CollabError('运行记录不存在或已结束', 'run_not_running');
  // 同一分配、不同租约：异常只结算本次运行，不产生审查结论或整改轮次。
  const retry = job.job_type === 'reviewer' && job.retry_count < job.max_retries &&
    /^reviewer_execute_failed:.*(?:empty reply|answered nothing|spent on reasoning|empty or invalid review|输出预算耗尽|空响应)/is.test(reason);
  const event = retry ? 'job.retry' : 'job.failed';
  const ops = [
    {
      method: 'assertChange',
      sql: `UPDATE jobs SET status = ?, updated_at = ?, lease_owner = NULL, lease_expires_at = NULL,
                retry_count = retry_count + ?, available_at = ?
              WHERE job_id = ? AND target_bot_id = ? AND lease_generation = ?
                AND status IN ${ACTIVE_JOB_STATUSES} AND lease_expires_at > ?`,
      params: [retry ? 'pending' : 'failed', at, retry ? 1 : 0, retry ? at + 1000 * (job.retry_count + 1) : at,
        id, bot, generation, at],
      message: 'lease_invalid',
    },
    ...workflow._settleOps({ run, finalStatus: 'failed', actualCostUsd: actual, now: at }),
    eventOp({
      teamId: job.team_id, projectId: job.project_id, workItemId: job.work_item_id,
      attemptId: job.attempt_id, type: event, actorType: 'system',
      actorId: 'job-runner', reason: String(reason),
      idempotencyKey: `${event}:${id}:${generation}`, now: at,
    }),
  ];
  if (job.job_type === 'worker') {
    ops.push(
      {
        method: 'run',
        sql: `UPDATE work_items SET status = 'BLOCKED', blocked_reason = ?, updated_at = ?,
                status_version = status_version + 1 WHERE work_item_id = ? AND status NOT IN ('ACCEPTED', 'CANCELLED')`,
        params: [String(reason), at, job.work_item_id],
      },
      {
        method: 'run',
        sql: `UPDATE attempts SET status = 'failed', updated_at = ?
                WHERE attempt_id = ? AND status IN ('ready', 'running')`,
        params: [at, job.attempt_id],
      },
    );
  } else if (!retry && job.assignment_id) {
    ops.push(
      {
        method: 'run',
        sql: `UPDATE review_assignments SET status = 'failed', updated_at = ?
                WHERE assignment_id = ? AND status = 'pending'`,
        params: [at, job.assignment_id],
      },
      {
        method: 'run',
        sql: `UPDATE work_items SET status = 'BLOCKED', blocked_reason = ?, updated_at = ?,
                status_version = status_version + 1
                WHERE work_item_id = ? AND status = 'REVIEWING'`,
        params: [String(reason), at, job.work_item_id],
      },
      {
        method: 'run',
        sql: `UPDATE attempts SET status = 'blocked', updated_at = ?
                WHERE attempt_id = ? AND status = 'reviewing'`,
        params: [at, job.attempt_id],
      },
    );
  }
  if (!retry && (job.job_type === 'worker' || job.assignment_id)) ops.push(blockIfStalled(job.project_id, at));
  try {
    await workflow.db.transaction(ops);
  } catch (err) {
    if (/lease_invalid/.test(err.message)) throw new CollabError('租约无效', 'lease_invalid');
    throw err;
  }
  return workflow.getJob(id);
}
