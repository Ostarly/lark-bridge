import { parseJson } from './shared.js';

export function jobView(row) {
  if (!row) return null;
  return {
    jobId: row.job_id,
    teamId: row.team_id,
    projectId: row.project_id,
    workItemId: row.work_item_id,
    attemptId: row.attempt_id,
    assignmentId: row.assignment_id,
    targetBotId: row.target_bot_id,
    jobType: row.job_type,
    status: row.status,
    availableAt: row.available_at,
    leaseGeneration: row.lease_generation,
    leaseOwner: row.lease_owner,
    leaseExpiresAt: row.lease_expires_at,
    retryCount: row.retry_count,
    maxRetries: row.max_retries,
    repository: row.repository,
    estimatedCostUsd: row.estimated_cost_usd,
    idempotencyKey: row.idempotency_key,
    payload: parseJson(row.payload_json, {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function workItemView(row) {
  if (!row) return null;
  return {
    workItemId: row.work_item_id,
    projectId: row.project_id,
    teamId: row.team_id,
    title: row.title,
    objective: row.objective,
    contract: parseJson(row.contract_json, {}),
    requiredCapabilities: parseJson(row.required_capabilities_json, []),
    workerBotId: row.worker_bot_id,
    reviewerBotIds: parseJson(row.reviewer_bot_ids_json, []),
    reviewMode: row.review_mode,
    repository: row.repository,
    status: row.status,
    currentAttempt: row.current_attempt,
    reworks: row.reworks,
    maxReworks: row.max_reworks,
    statusVersion: row.status_version,
    blockedReason: row.blocked_reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function projectView(row) {
  if (!row) return null;
  return {
    projectId: row.project_id,
    teamId: row.team_id,
    requesterUserId: row.requester_user_id,
    chatId: row.chat_id,
    threadRootMessageId: row.thread_root_message_id,
    title: row.title,
    requirementText: row.requirement_text,
    requirementVersion: row.requirement_version,
    budgetLimitUsd: row.budget_limit_usd,
    budgetReservedUsd: row.budget_reserved_usd,
    budgetSpentUsd: row.budget_spent_usd,
    status: row.status,
    statusVersion: row.status_version,
    blockedReason: row.blocked_reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
