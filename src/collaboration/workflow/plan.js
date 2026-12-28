import { CollabError } from '../errors.js';
import { PROJECT_TERMINAL, newId, required, money, jsonList, eventOp } from './shared.js';

export async function createProject(workflow, args) {
  const { ops, projectId } = await workflow._projectOps(args);
  await workflow.db.transaction(ops);
  return workflow.getProjectView(projectId, args.scope);
}

// 计划在内存中构建，只有所有校验通过后才一次提交，避免 Worker 看见部分工作项。
export async function createPlan(workflow, args, items) {
  const { ops, projectId, team } = await workflow._projectOps(args);
  const project = { project_id: projectId, requirement_version: 1 };
  const ids = new Map();
  for (const item of items) {
    const dependsOn = item.dependsOn.map(key => ids.get(key));
    // 默认分工和提交时的版本校验使用同一份团队配置。
    const workerBotId = item.workerBotId || team.workerBotIds[0];
    const work = await workflow._workItemOps({
      ...item, actor: args.actor, dependsOn, workerBotId,
      reviewerBotIds: item.reviewerBotIds ?? team.reviewerBotIds.filter(id => id !== workerBotId),
      reviewMode: item.reviewMode ?? team.policy.reviewMode,
    }, team, project, !dependsOn.length);
    ids.set(item.key, work.workItemId);
    ops.push(...work.ops);
  }
  await workflow.db.transaction(ops);
  return {
    project: await workflow.getProjectView(projectId, args.scope),
    workItems: await Promise.all([...ids.values()].map(id => workflow.getWorkItemView(id))),
    keyToWorkItemId: Object.fromEntries(ids),
  };
}

export async function projectOps(workflow, {
  teamId, scope, actor, title, requirement, budgetLimitUsd = 0, threadRootMessageId = null, managerRun, intake,
} = {}) {
  const team = await workflow.teams.requireOwner({ teamId, scope, actor });
  const cleanTitle = required(title, 'title');
  const cleanRequirement = required(requirement, 'requirement');
  const budget = money(budgetLimitUsd, 'budgetLimitUsd');
  const projectId = newId('project');
  const at = workflow.now();
  const ops = [
    {
      method: 'assertChange',
      message: '团队配置已变化，请重新派单',
      sql: `INSERT INTO projects (
          project_id, team_id, requester_user_id, chat_id, thread_root_message_id,
          title, requirement_text, requirement_version, budget_limit_usd,
          budget_reserved_usd, budget_spent_usd, status, status_version,
          created_at, updated_at
        ) SELECT ?, ?, ?, ?, ?, ?, ?, 1, ?, 0, 0, 'PLANNING', 1, ?, ?
          FROM teams WHERE team_id=? AND config_version=?`,
      params: [
        projectId, team.teamId, team.ownerUserId, team.chatId, threadRootMessageId,
        cleanTitle, cleanRequirement, budget, at, at, team.teamId, team.configVersion,
      ],
    },
    eventOp({
      teamId: team.teamId, projectId, type: 'project.created',
      actorType: 'user', actorId: actor.userId, idempotencyKey: `project.created:${projectId}`,
      payload: { title: cleanTitle, proposalId: intake?.id }, now: at,
    }),
  ];
  if (intake) {
    ops.unshift({
      method: 'assertChange',
      sql: `UPDATE team_proposals SET payload_json=json_set(json_remove(payload_json,'$.live.planningUntil'),'$.projectId',?)
          WHERE proposal_id=? AND tenant_id=? AND chat_id=? AND owner_user_id=? AND status='confirmed'
          AND token_hash='task' AND json_extract(payload_json,'$.teamId')=?
          AND json_extract(payload_json,'$.projectId') IS NULL AND json_extract(payload_json,'$.choice')='team'
          AND json_extract(payload_json,'$.live.notice') IS NULL
          AND (json_extract(payload_json,'$.live') IS NULL OR json_extract(payload_json,'$.live.planningUntil')>?)
          AND json_extract(payload_json,'$.requirement')=?
          AND EXISTS (SELECT 1 FROM teams WHERE team_id=? AND status='active' AND config_version=?)`,
      params: [projectId, intake.id, team.tenantId, team.chatId, team.ownerUserId, teamId,
        at, cleanRequirement, teamId, intake.version],
      message: '提案已派单或团队发生变化',
    });
  }
  if (managerRun) {
    const { botId, sessionKey, startedAt, costUsd } = managerRun;
    const cost = costUsd == null ? null : money(costUsd, 'managerCostUsd');
    const jobId = newId('job');
    ops.push({
      method: 'assertChange',
      sql: `INSERT INTO jobs (job_id, team_id, project_id, target_bot_id, job_type, status,
              idempotency_key, created_at, updated_at)
              SELECT ?, team_id, ?, manager_bot_id, 'manager', 'completed', ?, ?, ? FROM teams
              WHERE team_id = ? AND manager_bot_id = ? AND status = 'active'`,
      params: [jobId, projectId, sessionKey, startedAt, at, teamId, botId],
      message: 'manager_changed',
    }, {
      method: 'run',
      sql: `INSERT INTO runs (run_id, job_id, team_id, project_id, role, bot_id, session_key,
              status, cost_spent_usd, cost_state, started_at, ended_at, duration_ms, updated_at)
              VALUES (?, ?, ?, ?, 'manager', ?, ?, 'completed', ?, ?, ?, ?, ?, ?)`,
      params: [newId('run'), jobId, teamId, projectId, botId, sessionKey, cost,
        cost === null ? 'unknown' : 'settled', startedAt, at, Math.max(0, at - startedAt), at],
    }, {
      method: 'run',
      sql: `UPDATE projects SET budget_spent_usd = ?,
              status = CASE WHEN ? > budget_limit_usd THEN 'BLOCKED' ELSE status END,
              blocked_reason = CASE WHEN ? > budget_limit_usd THEN 'budget_exhausted' END WHERE project_id = ?`,
      params: [cost ?? 0, cost, cost, projectId],
    });
  }
  return { ops, projectId, team };
}

export async function createWorkItem(workflow, args = {}) {
  const { teamId, scope, actor, projectId } = args;
  const team = await workflow.teams.requireDispatcher({ teamId, scope, actor });
  const project = await workflow.db.get('SELECT * FROM projects WHERE project_id = ?', [projectId]);
  if (!project || project.team_id !== team.teamId) {
    throw new CollabError('项目不存在', 'project_not_found');
  }
  if (PROJECT_TERMINAL.has(project.status)) {
    throw new CollabError(`项目状态 ${project.status} 不允许新增工作项`, 'project_closed');
  }
  let ready = true;
  for (const depId of jsonList(args.dependsOn, 'dependsOn')) {
    const dep = await workflow.db.get('SELECT project_id, status FROM work_items WHERE work_item_id = ?', [depId]);
    if (!dep || dep.project_id !== projectId) {
      throw new CollabError('依赖工作项不存在或不在同一项目', 'invalid_dependency');
    }
    if (dep.status !== 'ACCEPTED') ready = false;
  }
  const { ops, workItemId } = await workflow._workItemOps(args, team, project, ready);
  await workflow.db.transaction(ops);
  return workflow.getWorkItemView(workItemId);
}

export async function workItemOps(workflow, {
  actor,
  title, objective, workerBotId, reviewerBotIds = [], reviewMode = 'single',
  requiredCapabilities = [], repository = null, baseRevision = null,
  allowedPaths = [], constraints = [], acceptance = [], exactOutput = null,
  maxExecutionMinutes = 30, maxReworks = 2,
  estimatedCostUsd = 0, reviewEstimatedCostUsd = 0,
  dependsOn = [],
}, team, project, ready) {
  const cleanTitle = required(title, 'title');
  const cleanObjective = required(objective, 'objective');
  if (exactOutput !== null) required(exactOutput, 'exactOutput');
  const worker = required(workerBotId, 'workerBotId');
  if (!team.workerBotIds.includes(worker)) {
    throw new CollabError('执行 Bot 不是该团队 Worker', 'worker_role_required');
  }
  if (!['single', 'all'].includes(reviewMode)) {
    throw new CollabError('reviewMode 只能为 single 或 all', 'invalid_input');
  }
  const reviewers = jsonList(reviewerBotIds, 'reviewerBotIds');
  for (const botId of reviewers) {
    if (botId === worker) throw new CollabError('执行者不能验收自己的成果', 'self_review_not_allowed');
    if (!team.reviewerBotIds.includes(botId)) {
      throw new CollabError(`Bot 不是该团队 Reviewer：${botId}`, 'reviewer_role_required');
    }
  }
  const capabilities = jsonList(requiredCapabilities, 'requiredCapabilities');
  const available = new Set(await workflow.teams.availableCapabilities(worker));
  for (const cap of capabilities) {
    if (!available.has(cap)) {
      throw new CollabError(`Worker 缺少能力：${cap}`, 'capability_missing');
    }
  }
  if (!Number.isInteger(maxReworks) || maxReworks < 0) {
    throw new CollabError('maxReworks 必须是非负整数', 'invalid_input');
  }
  if (!Number.isFinite(maxExecutionMinutes) || maxExecutionMinutes <= 0) {
    throw new CollabError('maxExecutionMinutes 必须为正数', 'invalid_input');
  }
  const estimated = money(estimatedCostUsd, 'estimatedCostUsd');
  const reviewEstimated = money(reviewEstimatedCostUsd, 'reviewEstimatedCostUsd');
  const deps = jsonList(dependsOn, 'dependsOn');
  const workItemId = newId('item');
  const attemptId = newId('attempt');
  const jobId = newId('job');
  const at = workflow.now();
  const contract = {
    teamId: team.teamId,
    projectId: project.project_id,
    workItemId,
    attempt: 1,
    requirementVersion: project.requirement_version,
    workerBotId: worker,
    reviewerBotIds: reviewers,
    reviewMode,
    objective: cleanObjective,
    requiredCapabilities: capabilities,
    repository: repository ? String(repository) : null,
    baseRevision: baseRevision ? String(baseRevision) : null,
    allowedPaths: jsonList(allowedPaths, 'allowedPaths'),
    constraints: jsonList(constraints, 'constraints'),
    acceptance: jsonList(acceptance, 'acceptance'),
    exactOutput,
    maxExecutionMinutes,
    maxReworks,
    estimatedCostUsd: estimated,
    reviewEstimatedCostUsd: reviewEstimated,
  };
  const payload = {
    workItemId,
    attemptId,
    attemptNumber: 1,
    workerBotId: worker,
    reviewerBotIds: reviewers,
    reviewMode,
    objective: cleanObjective,
    acceptance: contract.acceptance,
    estimatedCostUsd: estimated,
  };
  const ops = [
    {
      method: 'run',
      sql: `INSERT INTO work_items (
          work_item_id, project_id, team_id, title, objective, contract_json,
          required_capabilities_json, worker_bot_id, reviewer_bot_ids_json,
          review_mode, repository, status, current_attempt, reworks, max_reworks,
          status_version, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?, 1, ?, ?)`,
      params: [
        workItemId, project.project_id, team.teamId, cleanTitle, cleanObjective,
        JSON.stringify(contract), JSON.stringify(capabilities), worker,
        JSON.stringify(reviewers), reviewMode, repository ? String(repository) : null,
        ready ? 'READY' : 'CREATED', maxReworks, at, at,
      ],
    },
    {
      method: 'run',
      sql: `INSERT INTO attempts (
          attempt_id, work_item_id, project_id, attempt_number, worker_bot_id,
          requirement_version, base_revision, status, created_at, updated_at
        ) VALUES (?, ?, ?, 1, ?, ?, ?, 'ready', ?, ?)`,
      params: [
        attemptId, workItemId, project.project_id, worker, project.requirement_version,
        contract.baseRevision, at, at,
      ],
    },
    ...deps.map((depId) => ({
      method: 'run',
      sql: `INSERT INTO task_dependencies (
          project_id, work_item_id, depends_on_work_item_id, created_at
        ) VALUES (?, ?, ?, ?)`,
      params: [project.project_id, workItemId, depId, at],
    })),
    ...(ready ? [{
      method: 'run',
      sql: `INSERT INTO jobs (
          job_id, team_id, project_id, work_item_id, attempt_id, target_bot_id,
          job_type, status, available_at, repository, estimated_cost_usd,
          idempotency_key, payload_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'worker', 'pending', ?, ?, ?, ?, ?, ?, ?)`,
      params: [
        jobId, team.teamId, project.project_id, workItemId, attemptId, worker,
        at, contract.repository, estimated, `work:${workItemId}:1`,
        JSON.stringify(payload), at, at,
      ],
    }] : []),
    {
      method: 'run',
      sql: `UPDATE projects SET status = CASE WHEN status = 'PLANNING' THEN 'RUNNING' ELSE status END,
              status_version = CASE WHEN status = 'PLANNING' THEN status_version + 1 ELSE status_version END,
              updated_at = ? WHERE project_id = ?`,
      params: [at, project.project_id],
    },
    eventOp({
      teamId: team.teamId, projectId: project.project_id, workItemId, attemptId,
      type: 'work_item.created', actorType: actor?.userType === 'bot' ? 'bot' : 'user',
      actorId: actor?.botId || actor?.userId,
      idempotencyKey: `work_item.created:${workItemId}`,
      payload: { status: ready ? 'READY' : 'CREATED' }, now: at,
    }),
  ];
  return { ops, workItemId };
}

export async function addDependency(workflow, {
  teamId, scope, actor, workItemId, dependsOnWorkItemId,
} = {}) {
  const team = await workflow.teams.requireDispatcher({ teamId, scope, actor });
  const itemId = required(workItemId, 'workItemId');
  const depId = required(dependsOnWorkItemId, 'dependsOnWorkItemId');
  if (itemId === depId) throw new CollabError('工作项不能依赖自己', 'dependency_cycle');
  const item = await workflow.db.get('SELECT * FROM work_items WHERE work_item_id = ?', [itemId]);
  const dep = await workflow.db.get('SELECT * FROM work_items WHERE work_item_id = ?', [depId]);
  if (!item || item.team_id !== team.teamId) {
    throw new CollabError('工作项不存在', 'work_item_not_found');
  }
  if (!dep) throw new CollabError('依赖工作项不存在', 'invalid_dependency');
  if (item.project_id !== dep.project_id) {
    throw new CollabError('依赖必须位于同一项目', 'cross_project_dependency');
  }
  const existing = await workflow.db.get(
    'SELECT 1 AS ok FROM task_dependencies WHERE work_item_id = ? AND depends_on_work_item_id = ?',
    [itemId, depId],
  );
  if (existing) return workflow.getWorkItemView(itemId);
  if (!['CREATED', 'READY'].includes(item.status)) {
    throw new CollabError('工作项已经开始，不能新增依赖', 'invalid_state');
  }
  const edges = await workflow.db.all(
    'SELECT work_item_id, depends_on_work_item_id FROM task_dependencies WHERE project_id = ?',
    [item.project_id],
  );
  const graph = new Map();
  for (const edge of edges) {
    if (!graph.has(edge.work_item_id)) graph.set(edge.work_item_id, []);
    graph.get(edge.work_item_id).push(edge.depends_on_work_item_id);
  }
  if (!graph.has(itemId)) graph.set(itemId, []);
  graph.get(itemId).push(depId);
  const stack = [depId];
  const seen = new Set();
  while (stack.length) {
    const current = stack.pop();
    if (current === itemId) throw new CollabError('新增依赖会形成环', 'dependency_cycle');
    if (seen.has(current)) continue;
    seen.add(current);
    for (const next of graph.get(current) || []) stack.push(next);
  }
  const at = workflow.now();
  await workflow.db.transaction([{
    method: 'assertChange',
    sql: `UPDATE work_items SET status = CASE WHEN
              (SELECT status FROM work_items WHERE work_item_id = ?) <> 'ACCEPTED'
              THEN 'CREATED' ELSE status END, status_version = status_version + 1, updated_at = ?
            WHERE work_item_id = ? AND status IN ('CREATED','READY') AND status_version = ?`,
    params: [depId, at, itemId, item.status_version],
    message: 'work_item_state_changed',
  }, {
    method: 'run',
    sql: `INSERT INTO task_dependencies (
        project_id, work_item_id, depends_on_work_item_id, created_at
      ) VALUES (?, ?, ?, ?)`,
    params: [item.project_id, itemId, depId, at],
  }]);
  return workflow.getWorkItemView(itemId);
}
