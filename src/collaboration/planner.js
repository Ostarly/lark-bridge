import { randomBytes } from 'node:crypto';
import { CollabError } from './errors.js';

function extractJson(text) {
  if (text && typeof text === 'object') return text;
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  for (const candidate of [trimmed, fenced?.[1]?.trim()].filter(Boolean)) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {
      // 尝试下一个候选
    }
  }
  return null;
}

function normalizePlan(plan) {
  const value = extractJson(plan);
  if (!value || typeof value !== 'object') {
    throw new CollabError('Manager 计划不是合法 JSON 对象', 'invalid_plan');
  }
  if (typeof value.requirement !== 'string' || !value.requirement.trim()) {
    throw new CollabError('Manager 计划缺少 requirement', 'invalid_plan');
  }
  if (!Array.isArray(value.workItems) || value.workItems.length === 0) {
    throw new CollabError('Manager 计划缺少 workItems', 'invalid_plan');
  }
  const keys = new Set();
  const items = value.workItems.map((item, index) => {
    if (!item || typeof item !== 'object') {
      throw new CollabError(`第 ${index + 1} 个工作项格式无效`, 'invalid_plan');
    }
    const key = typeof item.key === 'string' && item.key.trim()
      ? item.key.trim()
      : `item_${index + 1}`;
    if (keys.has(key)) throw new CollabError(`工作项 key 重复：${key}`, 'invalid_plan');
    keys.add(key);
    const dependsOn = Array.isArray(item.dependsOn) ? item.dependsOn.map(String) : [];
    return { ...item, key, dependsOn };
  });
  for (const item of items) {
    for (const dep of item.dependsOn) {
      if (!keys.has(dep)) throw new CollabError(`依赖不存在：${dep}`, 'invalid_plan');
      if (dep === item.key) throw new CollabError('工作项不能依赖自己', 'dependency_cycle');
    }
  }
  // 拓扑排序，保证创建时被依赖项已存在。
  const ordered = [];
  const state = new Map();
  const visit = (item, trail) => {
    const mark = state.get(item.key);
    if (mark === 'done') return;
    if (mark === 'visiting') throw new CollabError(`工作项依赖成环：${trail.join(' → ')}`, 'dependency_cycle');
    state.set(item.key, 'visiting');
    for (const dep of item.dependsOn) {
      visit(items.find((candidate) => candidate.key === dep), [...trail, dep]);
    }
    state.set(item.key, 'done');
    ordered.push(item);
  };
  for (const item of items) visit(item, [item.key]);
  return {
    title: typeof value.title === 'string' && value.title.trim() ? value.title.trim() : '协作项目',
    requirement: value.requirement.trim(),
    budgetLimitUsd: Number.isFinite(Number(value.budgetLimitUsd))
      ? Math.max(0, Number(value.budgetLimitUsd))
      : 0,
    threadRootMessageId: value.threadRootMessageId ?? null,
    workItems: ordered,
  };
}

/**
 * 校验并落地 Manager 计划。先完整校验依赖与字段结构，再按拓扑顺序创建项目与工作项；
 * 中途失败时尽力取消已创建项目，避免留下半派发状态。
 */
export async function dispatchPlan({ workflow, teamId, scope, actor, plan, managerRun, intake } = {}) {
  const normalized = normalizePlan(plan);
  const team = await workflow.teams.getTeamView(teamId, scope);
  const project = await workflow.createProject({
    teamId,
    scope,
    actor,
    title: normalized.title,
    requirement: normalized.requirement,
    budgetLimitUsd: normalized.budgetLimitUsd,
    threadRootMessageId: normalized.threadRootMessageId,
    managerRun,
    intake,
  });
  const ids = new Map();
  const created = [];
  try {
    for (const item of normalized.workItems) {
      const workerBotId =
        item.workerBotId || item.worker_bot_id || (team.workerBotIds.length ? team.workerBotIds[0] : undefined);
      const reviewers =
        item.reviewerBotIds ?? item.reviewer_bot_ids ??
        team.reviewerBotIds.filter((botId) => botId !== workerBotId);
      const workItem = await workflow.createWorkItem({
        teamId,
        scope,
        actor,
        projectId: project.projectId,
        title: item.title || item.objective || item.key,
        objective: item.objective || item.title || item.key,
        workerBotId,
        reviewerBotIds: reviewers,
        reviewMode: item.reviewMode ?? item.review_mode ?? team.policy.reviewMode,
        requiredCapabilities: item.requiredCapabilities ?? item.required_capabilities ?? [],
        repository: item.repository ?? null,
        baseRevision: item.baseRevision ?? item.base_revision ?? null,
        allowedPaths: item.allowedPaths ?? item.allowed_paths ?? [],
        constraints: item.constraints ?? [],
        acceptance: item.acceptance ?? [],
        exactOutput: item.exactOutput,
        maxExecutionMinutes: item.maxExecutionMinutes ?? item.max_execution_minutes ?? 30,
        maxReworks: item.maxReworks ?? item.max_reworks ?? 2,
        estimatedCostUsd: item.estimatedCostUsd ?? item.estimated_cost_usd ?? 0,
        reviewEstimatedCostUsd: item.reviewEstimatedCostUsd ?? item.review_estimated_cost_usd ?? 0,
        dependsOn: item.dependsOn.map((dep) => ids.get(dep)).filter(Boolean),
      });
      ids.set(item.key, workItem.workItemId);
      created.push(workItem);
    }
  } catch (err) {
    try {
      await workflow.cancelProject({
        teamId, scope, actor, projectId: project.projectId, reason: `plan_failed:${err.message}`,
      });
    } catch {
      // 取消失败不掩盖原始错误。
    }
    throw err;
  }
  return {
    project: await workflow.getProjectView(project.projectId, scope),
    workItems: created,
    keyToWorkItemId: Object.fromEntries(ids),
  };
}

/** 让 Manager Bot 在独立会话中生成计划并落地；Manager 结束不等待后续执行。 */
export async function dispatchRequirement({
  workflow, teamId, scope, actor, requirement, executeManager, threadRootMessageId = null, intake,
} = {}) {
  if (typeof executeManager !== 'function') {
    throw new CollabError('dispatchRequirement 需要 executeManager', 'invalid_config');
  }
  const team = await workflow.teams.requireOwner({ teamId, scope, actor });
  const prompt = [
    '你是协作团队的 Manager。请把需求拆成可独立执行和验收的工作项，并只输出 JSON。',
    'objective 只写 Worker 要完成的工作；acceptance 只写能根据冻结成果直接判定的交付标准。',
    '原需求要求参考飞书文档时，把原始文档链接和用途写入需要它的工作项 objective，要求先用 collab_document 申请；不得自行添加链接、访问个人消息或绕过审批。',
    '审查人的独立核对由 Reviewer 执行；角色、任务数、预算及工具限制是流程约束，放在对应字段或 constraints，不要求 Worker 自证。',
    '用户明确要求逐字输出特定字符串时，必须把原文填入工作项 exactOutput 字符串字段，否则省略。不得要求成果包含之后才产生的审查结论。',
    ...(intake ? [`成员显示名与角色映射：${JSON.stringify(intake.members)}。按用户指定分工，字段必须填写 id，必须有独立审查人。`] : []),
    `需求：${String(requirement).trim()}`,
    `可用 Worker：${team.workerBotIds.join('、') || '无'}`,
    `可用 Reviewer：${team.reviewerBotIds.join('、') || '无'}`,
    'JSON 结构：{"title":"","requirement":"","budgetLimitUsd":3,"workItems":[{"key":"item_1","title":"","objective":"","workerBotId":"","reviewerBotIds":[],"reviewMode":"single","constraints":[],"acceptance":[],"dependsOn":[]}]}',
  ].join('\n');
  const sessionKey = `collab:${teamId}:manager:plan:${randomBytes(6).toString('hex')}`;
  const startedAt = workflow.now();
  const result = await executeManager({
    role: 'manager',
    team,
    sessionKey,
    prompt,
    permissionMode: 'read-only',
    approvalPolicy: 'never',
  });
  const plan = extractJson(result?.plan ?? result?.text ?? result);
  if (!plan) throw new CollabError('Manager 未返回合法计划 JSON', 'invalid_plan');
  if (intake) {
    const { workers = [], reviewers: requested = [] } = intake.assigned || {};
    const assignedWorkers = new Set();
    for (const item of plan.workItems || []) {
      const worker = item.workerBotId || item.worker_bot_id || team.workerBotIds[0];
      const eligible = team.reviewerBotIds.filter(id => id !== worker);
      const reviewers = item.reviewerBotIds ?? item.reviewer_bot_ids ?? eligible;
      assignedWorkers.add(worker);
      if ((workers.length && !workers.includes(worker)) || !team.workerBotIds.includes(worker) || !Array.isArray(reviewers) || !reviewers.length ||
          reviewers.some(id => !eligible.includes(id))) {
        throw new CollabError('分工缺少有效 Worker 或独立 Reviewer', 'invalid_plan');
      }
      if (requested.length) {
        if (requested.some(id => !eligible.includes(id))) throw new CollabError('指定审查人不可用', 'invalid_plan');
        item.reviewerBotIds = requested;
        if (requested.length > 1) item.reviewMode = 'all';
      }
      if (team.policy.reviewMode === 'all') {
        item.reviewMode = 'all';
        item.reviewerBotIds = eligible;
      }
    }
    if (workers.some(id => !assignedWorkers.has(id))) throw new CollabError('未按要求分配 Worker', 'invalid_plan');
  }
  // 文档授权范围只认本人原文，不能由模型生成的计划扩大。
  plan.requirement = String(requirement).trim();
  plan.threadRootMessageId = threadRootMessageId;
  return dispatchPlan({
    workflow, teamId, scope, actor, plan, intake,
    managerRun: { botId: team.managerBotId, sessionKey, startedAt, costUsd: result?.costUsd ?? null },
  });
}
