import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openDatabase } from '../src/db/client.js';
import { OutboxService } from '../src/collaboration/outbox.js';
import { TeamService } from '../src/collaboration/teams.js';
import { WorkflowService } from '../src/collaboration/workflow.js';

const TENANT = 'tenant_1';
const CHAT_A = 'oc_chat_a';
const CHAT_B = 'oc_chat_b';
const OWNER = 'ou_owner';
const OTHER = 'ou_other';
const SCOPE_A = { tenantId: TENANT, chatId: CHAT_A };
const SCOPE_B = { tenantId: TENANT, chatId: CHAT_B };
const ACTOR_OWNER = { userId: OWNER, userType: 'user' };
const ALL_BOTS = ['bot_a', 'bot_b', 'bot_c', 'bot_d', 'bot_e'];

async function setup(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'lb-workflow-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = await openDatabase({ dbPath: join(dir, 'collab.db') });
  t.after(async () => { await db.close().catch(() => {}); });
  let clock = 1_000_000;
  const now = () => clock;
  const teams = new TeamService({
    db,
    deployment: {
      allowedUsers: [`${TENANT}:${OWNER}`, `${TENANT}:${OTHER}`],
      allowedChats: [`${TENANT}:${CHAT_A}`, `${TENANT}:${CHAT_B}`],
      allowedBotIds: ALL_BOTS,
    },
    now,
  });
  for (const botId of ALL_BOTS) {
    await teams.registerBot({
      botId,
      appId: `cli_${botId}`,
      profile: `profile_${botId}`,
      runtime: 'claude',
      displayName: botId.toUpperCase(),
      maxConcurrency: options.maxConcurrency?.[botId] ?? 2,
    });
  }
  const outbox = new OutboxService({ db, now });
  const workflow = new WorkflowService({ db, teams, outbox, now });
  return {
    db, teams, outbox, workflow,
    advance(ms) { clock += ms; },
    now,
  };
}

async function createTeam(teams, {
  scope = SCOPE_A,
  actor = ACTOR_OWNER,
  managerBotId = 'bot_a',
  workerBotIds = ['bot_b'],
  reviewerBotIds = ['bot_d'],
  policy,
  joinedBotIds = ALL_BOTS,
} = {}) {
  const proposal = await teams.proposeTeam({
    scope, actor, managerBotId, workerBotIds, reviewerBotIds, policy, joinedBotIds,
  });
  return teams.confirmProposal({
    proposalId: proposal.proposalId,
    token: proposal.token,
    actor,
    joinedBotIds,
  });
}

async function createProject(workflow, team, overrides = {}) {
  return workflow.createProject({
    teamId: team.teamId,
    scope: SCOPE_A,
    actor: ACTOR_OWNER,
    title: '项目',
    requirement: '实现功能',
    budgetLimitUsd: 10,
    ...overrides,
  });
}

async function createItem(workflow, team, project, overrides = {}) {
  return workflow.createWorkItem({
    teamId: team.teamId,
    scope: SCOPE_A,
    actor: ACTOR_OWNER,
    projectId: project.projectId,
    title: '工作项',
    objective: '完成功能',
    workerBotId: 'bot_b',
    reviewerBotIds: ['bot_d'],
    reviewMode: 'single',
    maxReworks: 2,
    ...overrides,
  });
}

const ARTIFACT = { kind: 'patch', location: '/tmp/patch.diff', checksum: 'sha256:abc' };

test('依赖必须同项目且无环，前置验收后解锁后置并派发；全部验收后项目 ACCEPTED 并写 Outbox', async (t) => {
  const { workflow, teams, db } = await setup(t);
  const team = await createTeam(teams, {
    workerBotIds: ['bot_b', 'bot_c'],
    reviewerBotIds: ['bot_d'],
  });
  const project = await createProject(workflow, team);
  const teamB = await createTeam(teams, {
    scope: SCOPE_B,
    managerBotId: 'bot_a',
    workerBotIds: ['bot_c'],
    reviewerBotIds: ['bot_d'],
  });
  const otherProject = await createProject(workflow, teamB, {
    scope: SCOPE_B,
    teamId: teamB.teamId,
  });

  const itemA = await createItem(workflow, team, project, {
    workerBotId: 'bot_b',
    reviewerBotIds: ['bot_d'],
  });
  assert.equal(itemA.status, 'READY');
  const itemB = await createItem(workflow, team, project, {
    title: '工作项 B',
    workerBotId: 'bot_c',
    reviewerBotIds: ['bot_d'],
    dependsOn: [itemA.workItemId],
  });
  assert.equal(itemB.status, 'CREATED');
  const otherItem = await createItem(workflow, teamB, otherProject, {
    scope: SCOPE_B,
    workerBotId: 'bot_c',
  });
  await assert.rejects(
    workflow.addDependency({
      teamId: team.teamId, scope: SCOPE_A, actor: ACTOR_OWNER,
      workItemId: itemB.workItemId, dependsOnWorkItemId: otherItem.workItemId,
    }),
    (err) => err.code === 'cross_project_dependency',
  );
  await assert.rejects(
    workflow.addDependency({
      teamId: team.teamId, scope: SCOPE_A, actor: ACTOR_OWNER,
      workItemId: itemA.workItemId, dependsOnWorkItemId: itemB.workItemId,
    }),
    (err) => err.code === 'dependency_cycle',
  );

  // 跨群用例的任务也分配给 bot_c，避免它与本用例的后置任务竞争。
  await workflow.pauseProject({ teamId: teamB.teamId, scope: SCOPE_B, actor: ACTOR_OWNER, projectId: otherProject.projectId });
  const workerJob = await workflow.claimJob({ botId: 'bot_b' });
  assert.equal(workerJob.workItemId, itemA.workItemId);
  await workflow.submitJob({
    jobId: workerJob.jobId,
    botId: 'bot_b',
    leaseGeneration: workerJob.leaseGeneration,
    artifacts: [ARTIFACT],
    actualCostUsd: 0.5,
  });
  assert.equal((await workflow.getWorkItemView(itemB.workItemId)).status, 'CREATED');
  assert.equal((await workflow.getJob(workerJob.jobId)).status, 'submitted');

  const reviewJob = await workflow.claimJob({ botId: 'bot_d' });
  assert.equal(reviewJob.jobType, 'reviewer');
  assert.equal(reviewJob.workItemId, itemA.workItemId);
  await workflow.submitReview({
    jobId: reviewJob.jobId,
    botId: 'bot_d',
    leaseGeneration: reviewJob.leaseGeneration,
    verdict: 'PASS',
  });
  assert.equal((await workflow.getWorkItemView(itemA.workItemId)).status, 'ACCEPTED');
  const unlocked = await workflow.getWorkItemView(itemB.workItemId);
  assert.equal(unlocked.status, 'READY');
  assert.equal((await workflow.getProjectView(project.projectId, SCOPE_A)).status, 'REVIEWING');
  const pendingForC = await db.get(
    "SELECT status FROM jobs WHERE work_item_id = ? AND job_type = 'worker'",
    [itemB.workItemId],
  );
  assert.equal(pendingForC.status, 'pending');

  const jobB = await workflow.claimJob({ botId: 'bot_c' });
  assert.equal(jobB.workItemId, itemB.workItemId);
  await workflow.submitJob({
    jobId: jobB.jobId,
    botId: 'bot_c',
    leaseGeneration: jobB.leaseGeneration,
    artifacts: [ARTIFACT],
    actualCostUsd: 0.5,
  });
  const reviewB = await workflow.claimJob({ botId: 'bot_d' });
  await workflow.submitReview({
    jobId: reviewB.jobId,
    botId: 'bot_d',
    leaseGeneration: reviewB.leaseGeneration,
    verdict: 'PASS',
  });
  assert.equal((await workflow.getWorkItemView(itemB.workItemId)).status, 'ACCEPTED');
  const accepted = await workflow.getProjectView(project.projectId, SCOPE_A);
  assert.equal(accepted.status, 'ACCEPTED');
  const outboxRow = await db.get(
    'SELECT * FROM outbox WHERE project_id = ? AND event_type = ?',
    [project.projectId, 'project.accepted'],
  );
  assert.equal(outboxRow.status, 'pending');
  assert.equal(outboxRow.dedupe_key, `project:${project.projectId}:accepted`);
});

test('并发领取只有一个成功；团队/同仓/Bot 并发限制与预算预留结算生效', async (t) => {
  const { workflow, teams, db } = await setup(t, { maxConcurrency: { bot_b: 1, bot_c: 2 } });
  const team = await createTeam(teams, {
    workerBotIds: ['bot_b'],
    reviewerBotIds: ['bot_d'],
    policy: { maxConcurrentWorkers: 2, maxConcurrentReviews: 2, maxConcurrentWritesPerRepo: 1 },
  });
  const team2 = await createTeam(teams, {
    scope: SCOPE_B,
    managerBotId: 'bot_a',
    workerBotIds: ['bot_c'],
    reviewerBotIds: ['bot_d'],
    policy: { maxConcurrentWorkers: 2, maxConcurrentReviews: 2, maxConcurrentWritesPerRepo: 1 },
  });
  const projectA = await createProject(workflow, team, { budgetLimitUsd: 5 });
  const projectB = await createProject(workflow, team2, {
    scope: SCOPE_B, teamId: team2.teamId, budgetLimitUsd: 5,
  });
  const itemA = await createItem(workflow, team, projectA, {
    workerBotId: 'bot_b', reviewerBotIds: [], repository: 'repo-shared',
    estimatedCostUsd: 1,
  });
  const itemB = await createItem(workflow, team2, projectB, {
    scope: SCOPE_B, workerBotId: 'bot_c', reviewerBotIds: [], repository: 'repo-shared',
    estimatedCostUsd: 1,
  });

  const claims = await Promise.all([
    workflow.claimJob({ botId: 'bot_b' }),
    workflow.claimJob({ botId: 'bot_b' }),
  ]);
  assert.equal(claims.filter(Boolean).length, 1);
  const first = claims.find(Boolean);
  assert.equal(first.workItemId, itemA.workItemId);
  assert.equal((await workflow.claimJob({ botId: 'bot_c' })), null, '同仓活跃写入互斥');
  assert.equal((await workflow.getProjectView(projectA.projectId, SCOPE_A)).budgetReservedUsd, 1);
  assert.equal((await workflow.getProjectView(projectB.projectId, SCOPE_B)).budgetReservedUsd, 0);

  await workflow.submitJob({
    jobId: first.jobId, botId: 'bot_b', leaseGeneration: first.leaseGeneration,
    artifacts: [ARTIFACT], actualCostUsd: 0.6,
  });
  const afterSettle = await workflow.getProjectView(projectA.projectId, SCOPE_A);
  assert.equal(afterSettle.budgetReservedUsd, 0);
  assert.equal(afterSettle.budgetSpentUsd, 0.6);

  const second = await workflow.claimJob({ botId: 'bot_c' });
  assert.equal(second.workItemId, itemB.workItemId, '前一项结束后释放同仓写入');
  await workflow.submitJob({
    jobId: second.jobId, botId: 'bot_c', leaseGeneration: second.leaseGeneration,
    artifacts: [ARTIFACT], actualCostUsd: 0.4,
  });

  const projectC = await createProject(workflow, team, { budgetLimitUsd: 0.5 });
  const itemC = await createItem(workflow, team, projectC, {
    workerBotId: 'bot_b', reviewerBotIds: [], estimatedCostUsd: 1,
  });
  assert.equal(await workflow.claimJob({ botId: 'bot_b' }), null, '超过预算不能领取');
  assert.equal((await workflow.getJob(
    (await db.get(
      "SELECT job_id FROM jobs WHERE work_item_id = ? AND job_type = 'worker'",
      [itemC.workItemId],
    )).job_id,
  )).status, 'pending');
  assert.equal((await workflow.getProjectView(projectC.projectId, SCOPE_A)).budgetReservedUsd, 0);
  assert.equal((await workflow.getWorkItemView(itemC.workItemId)).status, 'READY');

  const projectD = await createProject(workflow, team, { budgetLimitUsd: 2 });
  await createItem(workflow, team, projectD, {
    workerBotId: 'bot_b', reviewerBotIds: [], estimatedCostUsd: 1,
  });
  const jobD = await workflow.claimJob({ botId: 'bot_b' });
  assert.ok(jobD);
  const itemD = await workflow.getWorkItemView(jobD.workItemId);
  // Bot 全局并发为 1：team2 上 bot_b 的第二个 Job 不能被同时领取。
  await workflow.submitJob({
    jobId: jobD.jobId, botId: 'bot_b', leaseGeneration: jobD.leaseGeneration,
    artifacts: [ARTIFACT], actualCostUsd: 0.2,
  });
  assert.equal(itemD.workerBotId, 'bot_b');
  assert.equal((await workflow.getProjectView(projectD.projectId, SCOPE_A)).budgetSpentUsd, 0.2);
});

test('Bot 全局并发限制跨团队生效；租约过期后旧代次提交被拒绝，恢复后可续发', async (t) => {
  const { workflow, teams, advance } = await setup(t, { maxConcurrency: { bot_b: 1 } });
  const teamA = await createTeam(teams, {
    managerBotId: 'bot_a',
    workerBotIds: ['bot_b'],
    reviewerBotIds: ['bot_d'],
    policy: { maxConcurrentWorkers: 2, maxConcurrentReviews: 2, maxConcurrentWritesPerRepo: 2 },
  });
  const teamB = await createTeam(teams, {
    scope: SCOPE_B,
    managerBotId: 'bot_a',
    workerBotIds: ['bot_b'],
    reviewerBotIds: ['bot_d'],
    policy: { maxConcurrentWorkers: 2, maxConcurrentReviews: 2, maxConcurrentWritesPerRepo: 2 },
  });
  const pa = await createProject(workflow, teamA);
  const pb = await createProject(workflow, teamB, { scope: SCOPE_B, teamId: teamB.teamId });
  await createItem(workflow, teamA, pa, { workerBotId: 'bot_b', reviewerBotIds: [], estimatedCostUsd: 1 });
  await createItem(workflow, teamB, pb, {
    scope: SCOPE_B, workerBotId: 'bot_b', reviewerBotIds: [], estimatedCostUsd: 1,
  });
  const first = await workflow.claimJob({ botId: 'bot_b', leaseMs: 1000 });
  assert.ok(first);
  assert.equal(await workflow.claimJob({ botId: 'bot_b' }), null, 'Bot 全局并发上限');

  advance(2000);
  await assert.rejects(
    workflow.submitJob({
      jobId: first.jobId, botId: 'bot_b', leaseGeneration: first.leaseGeneration,
      artifacts: [ARTIFACT],
    }),
    (err) => err.code === 'lease_invalid',
  );
  const recovered = await workflow.recoverExpiredLeases();
  assert.equal(recovered.recovered, 1);
  assert.equal((await workflow.getProjectView(first.projectId, first.projectId === pa.projectId ? SCOPE_A : SCOPE_B)).budgetReservedUsd, 0);
  const requeued = await workflow.getJob(first.jobId);
  assert.equal(requeued.status, 'pending');
  assert.equal(requeued.retryCount, 1);
  assert.equal((await workflow.getWorkItemView(first.workItemId)).status, 'READY');

  const second = await workflow.claimJob({ botId: 'bot_b', leaseMs: 1000 });
  assert.equal(second.jobId, first.jobId);
  assert.equal(second.leaseGeneration, first.leaseGeneration + 1);
  assert.notEqual(second.runId, first.runId);
  await workflow.submitJob({
    jobId: first.jobId, botId: 'bot_b', leaseGeneration: first.leaseGeneration,
    artifacts: [ARTIFACT],
  }).then(
    () => assert.fail('旧租约代次不应能提交'),
    (err) => assert.equal(err.code, 'lease_invalid'),
  );
  await workflow.submitJob({
    jobId: second.jobId, botId: 'bot_b', leaseGeneration: second.leaseGeneration,
    artifacts: [ARTIFACT], actualCostUsd: 1,
  });
});

test('审查 all 模式等待全部投票；任一 REWORK 进入新轮次；两次整改后转人工阻塞；重复投票被拒绝', async (t) => {
  const { workflow, teams } = await setup(t);
  const team = await createTeam(teams, {
    managerBotId: 'bot_a',
    workerBotIds: ['bot_b'],
    reviewerBotIds: ['bot_a', 'bot_d'],
    policy: { maxConcurrentWorkers: 1, maxConcurrentReviews: 2, maxConcurrentWritesPerRepo: 1 },
  });
  const project = await createProject(workflow, team, { budgetLimitUsd: 20 });
  const item = await createItem(workflow, team, project, {
    workerBotId: 'bot_b',
    reviewerBotIds: ['bot_a', 'bot_d'],
    reviewMode: 'all',
    maxReworks: 2,
    estimatedCostUsd: 1,
    reviewEstimatedCostUsd: 0.1,
  });

  async function runWorkerAttempt(expectedAttempt) {
    const job = await workflow.claimJob({ botId: 'bot_b' });
    assert.equal(job.workItemId, item.workItemId);
    assert.equal(job.payload.attemptNumber, expectedAttempt);
    await workflow.submitJob({
      jobId: job.jobId, botId: 'bot_b', leaseGeneration: job.leaseGeneration,
      artifacts: [ARTIFACT], actualCostUsd: 0.5,
    });
    return job;
  }

  async function submitAllReviews(verdictA, verdictB) {
    const jobA = await workflow.claimJob({ botId: 'bot_a' });
    const jobD = await workflow.claimJob({ botId: 'bot_d' });
    assert.equal(jobA.jobType, 'reviewer');
    assert.equal(jobD.jobType, 'reviewer');
    const r1 = await workflow.submitReview({
      jobId: jobD.jobId, botId: 'bot_d', leaseGeneration: jobD.leaseGeneration,
      verdict: verdictB, findings: verdictB === 'REWORK' ? [{ issue: '缺测试' }] : [],
    });
    if (verdictA === 'PASS' || verdictB !== 'PASS') {
      assert.equal(r1.workItem.status, 'REVIEWING', 'all 模式需等待另一位审查者');
    }
    await workflow.submitReview({
      jobId: jobA.jobId, botId: 'bot_a', leaseGeneration: jobA.leaseGeneration,
      verdict: verdictA,
    });
    return { jobA, jobD };
  }

  await runWorkerAttempt(1);
  assert.equal((await workflow.getWorkItemView(item.workItemId)).status, 'REVIEWING');
  const firstReviewJobs = await submitAllReviews('PASS', 'REWORK');
  const afterRework1 = await workflow.getWorkItemView(item.workItemId);
  assert.equal(afterRework1.status, 'READY');
  assert.equal(afterRework1.currentAttempt, 2);
  assert.equal(afterRework1.reworks, 1);
  await assert.rejects(
    workflow.submitReview({
      jobId: firstReviewJobs.jobD.jobId, botId: 'bot_d',
      leaseGeneration: firstReviewJobs.jobD.leaseGeneration, verdict: 'PASS',
    }),
    (err) => err.code === 'assignment_not_pending' || err.code === 'lease_invalid',
  );

  await runWorkerAttempt(2);
  await submitAllReviews('REWORK', 'REWORK');
  const afterRework2 = await workflow.getWorkItemView(item.workItemId);
  assert.equal(afterRework2.currentAttempt, 3);
  assert.equal(afterRework2.reworks, 2);

  await runWorkerAttempt(3);
  await submitAllReviews('PASS', 'REWORK');
  const blocked = await workflow.getWorkItemView(item.workItemId);
  assert.equal(blocked.status, 'BLOCKED');
  assert.equal(blocked.blockedReason, 'max_reworks_exceeded');
  assert.equal((await workflow.getProjectView(project.projectId, SCOPE_A)).status, 'BLOCKED');
});

test('执行者不能成为自己的审查者；撤权 Reviewer 的审查提交被拒绝；人工验收仅 Owner 可做', async (t) => {
  const { workflow, teams } = await setup(t);
  const team = await createTeam(teams, {
    managerBotId: 'bot_a',
    workerBotIds: ['bot_b'],
    reviewerBotIds: ['bot_d'],
  });
  const project = await createProject(workflow, team);
  await assert.rejects(
    createItem(workflow, team, project, {
      workerBotId: 'bot_b',
      reviewerBotIds: ['bot_d', 'bot_b'],
    }),
    (err) => err.code === 'self_review_not_allowed',
  );

  const item = await createItem(workflow, team, project, {
    workerBotId: 'bot_b', reviewerBotIds: ['bot_d'], reviewMode: 'single',
  });
  const workerJob = await workflow.claimJob({ botId: 'bot_b' });
  await workflow.submitJob({
    jobId: workerJob.jobId, botId: 'bot_b', leaseGeneration: workerJob.leaseGeneration,
    artifacts: [ARTIFACT],
  });
  const reviewJob = await workflow.claimJob({ botId: 'bot_d' });
  await teams.updateTeamRoles({
    teamId: team.teamId, scope: SCOPE_A, actor: ACTOR_OWNER, removeReviewers: ['bot_d'],
  });
  await assert.rejects(
    workflow.submitReview({
      jobId: reviewJob.jobId, botId: 'bot_d', leaseGeneration: reviewJob.leaseGeneration,
      verdict: 'PASS',
    }),
    (err) => err.code === 'reviewer_role_revoked',
  );

  const manualItem = await createItem(workflow, team, project, {
    title: '人工验收项',
    workerBotId: 'bot_b',
    reviewerBotIds: [],
    reviewMode: 'single',
  });
  const manualJob = await workflow.claimJob({ botId: 'bot_b' });
  assert.equal(manualJob.workItemId, manualItem.workItemId);
  await workflow.submitJob({
    jobId: manualJob.jobId, botId: 'bot_b', leaseGeneration: manualJob.leaseGeneration,
    artifacts: [ARTIFACT],
  });
  await assert.rejects(
    workflow.acceptWorkItemManually({
      teamId: team.teamId, scope: SCOPE_A,
      actor: { userId: OTHER, userType: 'user' },
      workItemId: manualItem.workItemId, reason: 'ok',
    }),
    (err) => err.code === 'owner_only',
  );
  await assert.rejects(
    workflow.acceptWorkItemManually({
      teamId: team.teamId, scope: SCOPE_A,
      actor: { userId: OWNER, userType: 'bot' },
      workItemId: manualItem.workItemId, reason: 'ok',
    }),
    (err) => err.code === 'human_only',
  );
  const accepted = await workflow.acceptWorkItemManually({
    teamId: team.teamId, scope: SCOPE_A, actor: ACTOR_OWNER,
    workItemId: manualItem.workItemId, reason: 'Owner 人工验收',
  });
  assert.equal(accepted.status, 'ACCEPTED');
  const events = await workflow.listEvents(project.projectId);
  assert.equal(events.some((row) => row.type === 'work_item.manual_accepted'), true);
});

test('取消项目：pending Job 取消、活跃 Job 请求取消、旧租约不能提交', async (t) => {
  const { workflow, teams } = await setup(t);
  const team = await createTeam(teams);
  const project = await createProject(workflow, team);
  const item = await createItem(workflow, team, project, {
    workerBotId: 'bot_b', reviewerBotIds: ['bot_d'], estimatedCostUsd: 1,
  });
  const job = await workflow.claimJob({ botId: 'bot_b' });
  const cancelled = await workflow.cancelProject({
    teamId: team.teamId, scope: SCOPE_A, actor: ACTOR_OWNER,
    projectId: project.projectId, reason: '需求取消',
  });
  assert.equal(cancelled.status, 'CANCELLED');
  assert.equal(cancelled.budgetReservedUsd, 0);
  assert.equal((await workflow.getWorkItemView(item.workItemId)).status, 'CANCELLED');
  assert.equal((await workflow.getJob(job.jobId)).status, 'cancel_requested');
  await assert.rejects(
    workflow.submitJob({
      jobId: job.jobId, botId: 'bot_b', leaseGeneration: job.leaseGeneration,
      artifacts: [ARTIFACT],
    }),
    (err) => err.code === 'lease_invalid' || err.code === 'run_not_running',
  );
});

test('Outbox：去重、分片顺序发送、未知结果不盲目重发，可对账后按同幂等键重试', async (t) => {
  const { outbox, teams, advance } = await setup(t);
  const team = await createTeam(teams);
  const markdown = Array.from({ length: 60 }, (_, i) => `第 ${i} 行 ${'x'.repeat(80)}`).join('\n');
  const first = await outbox.enqueue({
    teamId: team.teamId, eventType: 'project.summary', targetChatId: CHAT_A,
    markdown, dedupeKey: 'summary:1',
  });
  assert.equal(first.deduped, false);
  assert.ok(first.chunks.length > 1);
  const again = await outbox.enqueue({
    teamId: team.teamId, eventType: 'project.summary', targetChatId: CHAT_A,
    markdown, dedupeKey: 'summary:1',
  });
  assert.equal(again.deduped, true);
  assert.equal(again.chunks.length, first.chunks.length);

  const c0 = await outbox.claimNext();
  assert.equal(c0.chunkIndex, 0);
  assert.equal(c0.attemptCount, 1);
  assert.equal(await outbox.claimNext(), null, '前序分片未确认时不能领取后序分片');
  await outbox.markConfirmed({ outboxId: c0.outboxId, remoteMessageId: 'om_0' });
  assert.equal((await outbox.markConfirmed({ outboxId: c0.outboxId, remoteMessageId: 'om_0' })).status, 'confirmed');

  const c1 = await outbox.claimNext();
  assert.equal(c1.chunkIndex, 1);
  advance(1000);
  const recovered = await outbox.recoverStale({ staleBefore: 1_000_000 });
  assert.equal(recovered.recovered, 1);
  const afterStale = await outbox.get(c1.outboxId);
  assert.equal(afterStale.status, 'unknown');
  assert.equal(await outbox.claimNext(), null, 'unknown 不能直接重发');

  const ambiguous = await outbox.reconcile({ outboxId: c1.outboxId, result: 'ambiguous' });
  assert.equal(ambiguous.status, 'unknown');
  const notFound = await outbox.reconcile({ outboxId: c1.outboxId, result: 'not_found' });
  assert.equal(notFound.status, 'pending');
  const retried = await outbox.claimNext();
  assert.equal(retried.outboxId, c1.outboxId);
  assert.equal(retried.attemptCount, 2);
  await outbox.markUnknown({ outboxId: retried.outboxId });
  const confirmed = await outbox.reconcile({
    outboxId: retried.outboxId, result: 'confirmed', remoteMessageId: 'om_1',
  });
  assert.equal(confirmed.status, 'confirmed');
  assert.equal(confirmed.remoteMessageId, 'om_1');

  for (let i = 2; i < first.chunks.length; i += 1) {
    const chunk = await outbox.claimNext();
    assert.equal(chunk.chunkIndex, i);
    await outbox.markConfirmed({ outboxId: chunk.outboxId, remoteMessageId: `om_${i}` });
  }
  assert.equal(await outbox.claimNext(), null);
  const all = await outbox.list('summary:1');
  assert.equal(all.every((row) => row.status === 'confirmed'), true);
});


test('补依赖后不能抢跑，前置验收只唤醒一次，已验收项目不能暂停或追加工作', async (t) => {
  const { workflow, teams, outbox } = await setup(t);
  const team = await createTeam(teams, { workerBotIds: ['bot_b', 'bot_c'] });
  const project = await createProject(workflow, team);
  const args = { teamId: team.teamId, scope: SCOPE_A, actor: ACTOR_OWNER, projectId: project.projectId };
  const a = await createItem(workflow, team, project, { reviewerBotIds: [] });
  const b = await createItem(workflow, team, project, { reviewerBotIds: [], workerBotId: 'bot_c' });
  await workflow.addDependency({ ...args, workItemId: b.workItemId, dependsOnWorkItemId: a.workItemId });
  assert.equal(await workflow.claimJob({ botId: 'bot_c' }), null);
  for (const botId of ['bot_b', 'bot_c']) {
    const job = await workflow.claimJob({ botId });
    await workflow.submitJob({ ...job, botId, artifacts: [ARTIFACT] });
    await workflow.acceptWorkItemManually({ ...args, workItemId: job.workItemId, reason: 'ok' });
  }
  const rows = await outbox.list(`project:${project.projectId}:accepted`);
  assert.doesNotMatch(rows[0].content.text, /REVIEWING/);
  await assert.rejects(workflow.pauseProject(args), { code: 'invalid_state' });
  await assert.rejects(createItem(workflow, team, project), { code: 'project_closed' });
});

test('撤销唯一待审 Reviewer 后不能卡在待审或静默通过', async (t) => {
  const { workflow, teams } = await setup(t);
  const team = await createTeam(teams);
  const project = await createProject(workflow, team);
  const item = await createItem(workflow, team, project);
  const job = await workflow.claimJob({ botId: 'bot_b' });
  await workflow.submitJob({ ...job, botId: 'bot_b', artifacts: [ARTIFACT] });
  await teams.revokeBot({ teamId: team.teamId, scope: SCOPE_A, actor: ACTOR_OWNER, botId: 'bot_d' });
  assert.equal((await workflow.getWorkItemView(item.workItemId)).status, 'BLOCKED');
  assert.equal((await workflow.getProjectView(project.projectId, SCOPE_A)).blockedReason, 'reviewer_unavailable');
});
