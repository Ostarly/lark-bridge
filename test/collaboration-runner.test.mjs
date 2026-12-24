import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openDatabase } from '../src/db/client.js';
import { ArtifactStore } from '../src/collaboration/artifacts.js';
import { OutboxDeliveryWorker } from '../src/collaboration/delivery.js';
import { OutboxService } from '../src/collaboration/outbox.js';
import { dispatchRequirement } from '../src/collaboration/planner.js';
import { CollaborationRunner } from '../src/collaboration/runner.js';
import { TeamService } from '../src/collaboration/teams.js';
import { WorkflowService } from '../src/collaboration/workflow.js';

const TENANT = 'tenant_1';
const CHAT_A = 'oc_chat_a';
const OWNER = 'ou_owner';
const SCOPE = { tenantId: TENANT, chatId: CHAT_A };
const ACTOR_OWNER = { userId: OWNER, userType: 'user' };
const BOTS = ['bot_a', 'bot_b', 'bot_c', 'bot_d', 'bot_e'];

async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'lb-collab-run-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = await openDatabase({ dbPath: join(dir, 'collab.db') });
  t.after(async () => { await db.close().catch(() => {}); });
  let clock = 2_000_000;
  const now = () => clock;
  const teams = new TeamService({
    db,
    deployment: {
      allowedUsers: [`${TENANT}:${OWNER}`],
      allowedChats: [`${TENANT}:${CHAT_A}`],
      allowedBotIds: BOTS,
    },
    now,
  });
  for (const botId of BOTS) {
    await teams.registerBot({
      botId,
      appId: `cli_${botId}`,
      profile: `profile_${botId}`,
      runtime: botId === 'bot_d' ? 'claude' : 'dsh',
      displayName: botId.toUpperCase(),
      maxConcurrency: 2,
    });
  }
  const outbox = new OutboxService({ db, now });
  const workflow = new WorkflowService({ db, teams, outbox, now });
  const artifactStore = new ArtifactStore({ rootDir: join(dir, 'artifacts') });
  return {
    dir, db, teams, outbox, workflow, artifactStore,
    advance(ms) { clock += ms; },
  };
}

async function createTeam(teams, {
  managerBotId = 'bot_a',
  workerBotIds = ['bot_b'],
  reviewerBotIds = ['bot_d'],
  policy,
} = {}) {
  const proposal = await teams.proposeTeam({
    scope: SCOPE,
    actor: ACTOR_OWNER,
    managerBotId,
    workerBotIds,
    reviewerBotIds,
    policy,
    joinedBotIds: BOTS,
  });
  return teams.confirmProposal({
    proposalId: proposal.proposalId,
    token: proposal.token,
    actor: ACTOR_OWNER,
    joinedBotIds: BOTS,
  });
}

const READY_ISOLATION = { readOnlyReady: true, writeReady: true };

test('E：Manager 派单后退出，双 Runtime Worker/Reviewer 在独立会话自动推进，首轮结束不提前完结项目', async (t) => {
  const { workflow, teams, db, artifactStore } = await setup(t);
  const team = await createTeam(teams);
  const calls = [];
  const managerCalls = [];
  const runners = new Map();
  const notify = async (botId) => {
    const runner = runners.get(botId);
    if (runner) await runner.wake();
  };
  const workerRunner = new CollaborationRunner({
    workflow, db, botId: 'bot_b', artifactStore, isolation: READY_ISOLATION,
    notify,
    execute: async (ctx) => {
      calls.push({
        role: ctx.role, runtime: 'dsh', sessionKey: ctx.sessionKey,
        permissionMode: ctx.permissionMode, approvalPolicy: ctx.approvalPolicy,
        prompt: ctx.prompt,
      });
      return {
        text: '已完成实现',
        artifacts: [{ kind: 'patch', name: 'patch.diff', content: 'diff --git a/x b/x\n' }],
        costUsd: 0.5,
      };
    },
  });
  const reviewerRunner = new CollaborationRunner({
    workflow, db, botId: 'bot_d', artifactStore, isolation: READY_ISOLATION,
    notify,
    execute: async (ctx) => {
      calls.push({
        role: ctx.role, runtime: 'claude', sessionKey: ctx.sessionKey,
        permissionMode: ctx.permissionMode, approvalPolicy: ctx.approvalPolicy,
        prompt: ctx.prompt,
      });
      assert.match(ctx.prompt, /sha256:[0-9a-f]{64}/);
      return { verdict: 'PASS', findings: [], evidence: { tests: 'passed' }, costUsd: 0.1 };
    },
  });
  workerRunner.stopped = false;
  reviewerRunner.stopped = false;
  runners.set('bot_b', workerRunner);
  runners.set('bot_d', reviewerRunner);

  const plan = {
    title: '协作交付',
    requirement: '实现功能并独立验收',
    budgetLimitUsd: 3,
    workItems: [
      {
        key: 'impl',
        title: '实现功能',
        objective: '实现并提交成果',
        workerBotId: 'bot_b',
        reviewerBotIds: ['bot_d'],
        reviewMode: 'single',
        acceptance: ['测试通过'],
        estimatedCostUsd: 0.5,
        reviewEstimatedCostUsd: 0.1,
      },
    ],
  };
  const dispatched = await dispatchRequirement({
    workflow,
    teamId: team.teamId,
    scope: SCOPE,
    actor: ACTOR_OWNER,
    requirement: plan.requirement,
    executeManager: async (ctx) => {
      managerCalls.push(ctx);
      assert.equal(ctx.role, 'manager');
      assert.match(ctx.sessionKey, /:manager:plan:/);
      return { costUsd: 0.25, text: `\`\`\`json\n${JSON.stringify(plan)}\n\`\`\`` };
    },
  });
  assert.equal(managerCalls.length, 1);
  assert.equal(dispatched.project.status, 'RUNNING');
  assert.equal(dispatched.workItems.length, 1);
  assert.equal((await db.get('SELECT count(*) AS count FROM outbox')).count, 0, 'Manager 首轮结束不写项目完结通知');
  assert.equal((await workflow.getWorkItemView(dispatched.workItems[0].workItemId)).status, 'READY');

  await workerRunner.tick();
  const roles = calls.map((c) => c.role);
  assert.deepEqual(roles, ['worker', 'reviewer']);
  assert.ok(calls[0].sessionKey.includes(':worker:bot_b'));
  assert.ok(calls[1].sessionKey.includes(':reviewer:bot_d'));
  assert.notEqual(calls[0].sessionKey, calls[1].sessionKey);
  assert.equal(calls[0].permissionMode, 'workspace-write');
  assert.equal(calls[1].permissionMode, 'read-only');
  assert.equal(calls[0].approvalPolicy, 'never');
  assert.equal(calls[1].approvalPolicy, 'never');
  assert.equal(calls[0].runtime, 'dsh');
  assert.equal(calls[1].runtime, 'claude');

  const project = await workflow.getProjectView(dispatched.project.projectId, SCOPE);
  assert.equal(project.status, 'ACCEPTED');
  assert.ok(Math.abs(project.budgetSpentUsd - 0.85) < 1e-6);
  const artifacts = await workflow.listArtifacts(dispatched.workItems[0].workItemId
    ? (await db.get('SELECT attempt_id FROM attempts WHERE work_item_id = ?', [dispatched.workItems[0].workItemId])).attempt_id
    : '');
  assert.equal(artifacts.length, 1);
  assert.equal(existsSync(artifacts[0].location), true);
  assert.equal(readFileSync(artifacts[0].location, 'utf8'), 'diff --git a/x b/x\n');
  const outboxRows = await db.all('SELECT * FROM outbox WHERE project_id = ?', [project.projectId]);
  assert.equal(outboxRows.length, 1);
  assert.equal(outboxRows[0].status, 'pending');
  assert.equal(outboxRows[0].target_chat_id, CHAT_A);
});

test('F：隔离不达标不传递输入且阻塞；成果被篡改时 Reviewer 不启动并阻塞', async (t) => {
  const { workflow, teams, db, artifactStore } = await setup(t);
  const team = await createTeam(teams);
  const project = await workflow.createProject({
    teamId: team.teamId, scope: SCOPE, actor: ACTOR_OWNER,
    title: '隔离检查', requirement: '验证隔离', budgetLimitUsd: 5,
  });
  const item = await workflow.createWorkItem({
    teamId: team.teamId, scope: SCOPE, actor: ACTOR_OWNER,
    projectId: project.projectId, title: '工作项', objective: '实现',
    workerBotId: 'bot_b', reviewerBotIds: ['bot_d'], reviewMode: 'single',
    estimatedCostUsd: 1,
  });
  let executeCalls = 0;
  const blockedRunner = new CollaborationRunner({
    workflow, db, botId: 'bot_b', artifactStore,
    isolation: { readOnlyReady: true, writeReady: false, reason: '写入隔离未就绪' },
    execute: async () => { executeCalls += 1; return { text: '不应执行' }; },
  });
  await blockedRunner.tick();
  assert.equal(executeCalls, 0, '隔离不达标不调用模型');
  assert.equal((await workflow.getWorkItemView(item.workItemId)).status, 'BLOCKED');
  const failedJob = await db.get(
    "SELECT status FROM jobs WHERE work_item_id = ? AND job_type = 'worker'",
    [item.workItemId],
  );
  assert.equal(failedJob.status, 'failed');

  const project2 = await workflow.createProject({
    teamId: team.teamId, scope: SCOPE, actor: ACTOR_OWNER,
    title: '篡改检查', requirement: '验证冻结成果', budgetLimitUsd: 5,
  });
  const item2 = await workflow.createWorkItem({
    teamId: team.teamId, scope: SCOPE, actor: ACTOR_OWNER,
    projectId: project2.projectId, title: '工作项', objective: '实现',
    workerBotId: 'bot_b', reviewerBotIds: ['bot_d'], reviewMode: 'single',
    estimatedCostUsd: 1,
  });
  const workerRunner = new CollaborationRunner({
    workflow, db, botId: 'bot_b', artifactStore, isolation: READY_ISOLATION,
    execute: async () => ({
      artifacts: [{ kind: 'output', name: 'result.txt', content: '原始成果' }],
      costUsd: 0.2,
    }),
  });
  await workerRunner.tick();
  const attempt = await db.get('SELECT * FROM attempts WHERE work_item_id = ?', [item2.workItemId]);
  const [artifact] = await workflow.listArtifacts(attempt.attempt_id);
  writeFileSync(artifact.location, '被篡改的成果');
  let reviewerCalls = 0;
  const reviewerRunner = new CollaborationRunner({
    workflow, db, botId: 'bot_d', artifactStore,
    isolation: { readOnlyReady: true, writeReady: false },
    execute: async () => { reviewerCalls += 1; return { verdict: 'PASS' }; },
  });
  await reviewerRunner.tick();
  assert.equal(reviewerCalls, 0, '校验失败不把成果交给 Reviewer');
  const reviewJob = await db.get(
    "SELECT * FROM jobs WHERE work_item_id = ? AND job_type = 'reviewer'",
    [item2.workItemId],
  );
  assert.equal(reviewJob.status, 'failed');
  const assignment = await db.get(
    'SELECT * FROM review_assignments WHERE attempt_id = ?',
    [attempt.attempt_id],
  );
  assert.equal(assignment.status, 'failed');
  assert.equal((await workflow.getWorkItemView(item2.workItemId)).status, 'BLOCKED');
});

test('F：all 模式必须全员通过；整改意见进入新 Attempt；各轮各角色会话独立，REWORK 缺问题清单判 BLOCKED', async (t) => {
  const { workflow, teams, db, artifactStore } = await setup(t);
  const team = await createTeam(teams, {
    workerBotIds: ['bot_b'],
    reviewerBotIds: ['bot_a', 'bot_d'],
    policy: { maxConcurrentWorkers: 1, maxConcurrentReviews: 2, maxConcurrentWritesPerRepo: 1 },
  });
  const project = await workflow.createProject({
    teamId: team.teamId, scope: SCOPE, actor: ACTOR_OWNER,
    title: '审查整改', requirement: '实现并通过全部审查', budgetLimitUsd: 10,
  });
  const item = await workflow.createWorkItem({
    teamId: team.teamId, scope: SCOPE, actor: ACTOR_OWNER,
    projectId: project.projectId, title: '实现', objective: '写成果',
    workerBotId: 'bot_b', reviewerBotIds: ['bot_a', 'bot_d'], reviewMode: 'all',
    maxReworks: 2, estimatedCostUsd: 0.5, reviewEstimatedCostUsd: 0.1,
    acceptance: ['有测试'],
  });

  const workerSessions = [];
  const workerPrompts = [];
  const reviewerSessions = [];
  let attemptSeen = 0;
  const workerRunner = new CollaborationRunner({
    workflow, db, botId: 'bot_b', artifactStore, isolation: READY_ISOLATION,
    execute: async (ctx) => {
      attemptSeen += 1;
      workerSessions.push(ctx.sessionKey);
      workerPrompts.push(ctx.prompt);
      return {
        artifacts: [{ kind: 'output', name: 'result.txt', content: `v${attemptSeen}` }],
        costUsd: 0.1,
      };
    },
  });
  let phase = 'rework';
  const outcomes = {
    bot_a: () => ({ verdict: 'PASS', findings: [], evidence: { check: 'a' }, costUsd: 0.05 }),
    bot_d: () => phase === 'rework'
      ? { verdict: 'REWORK', findings: [{ issue: '缺测试', priority: 'high' }], evidence: {}, costUsd: 0.05 }
      : { verdict: 'PASS', findings: [], evidence: { check: 'd' }, costUsd: 0.05 },
  };
  const reviewerRunner = (botId) => new CollaborationRunner({
    workflow, db, botId, artifactStore, isolation: { readOnlyReady: true, writeReady: false },
    execute: async (ctx) => {
      reviewerSessions.push(ctx.sessionKey);
      return outcomes[botId]();
    },
  });
  const reviewerA = reviewerRunner('bot_a');
  const reviewerD = reviewerRunner('bot_d');

  await workerRunner.tick();
  await reviewerD.tick();
  assert.equal((await workflow.getWorkItemView(item.workItemId)).status, 'REVIEWING', 'all 模式单个 REWORK 不能提前放行或结束');
  await reviewerA.tick();
  const reworkView = await workflow.getWorkItemView(item.workItemId);
  assert.equal(reworkView.status, 'READY');
  assert.equal(reworkView.currentAttempt, 2);

  phase = 'pass';
  await workerRunner.tick();
  assert.match(workerPrompts[1], /缺测试/);
  await reviewerA.tick();
  assert.equal((await workflow.getWorkItemView(item.workItemId)).status, 'REVIEWING');
  await reviewerD.tick();
  const accepted = await workflow.getWorkItemView(item.workItemId);
  assert.equal(accepted.status, 'ACCEPTED');
  assert.equal(workerSessions.length, 2);
  assert.notEqual(workerSessions[0], workerSessions[1], '每轮新 Attempt 使用独立会话');
  assert.equal(reviewerSessions.length, 4);
  assert.equal(new Set(reviewerSessions).size, 4, '不同 Reviewer 与不同轮次不复用会话');
  const evidence = await db.get(
    'SELECT evidence_json FROM reviews WHERE work_item_id = ? ORDER BY created_at LIMIT 1',
    [item.workItemId],
  );
  assert.ok(JSON.parse(evidence.evidence_json).artifacts[0].checksum.startsWith('sha256:'));

  // REWORK 但没有问题清单：不能被当成有效整改要求，转为 BLOCKED。
  const project2 = await workflow.createProject({
    teamId: team.teamId, scope: SCOPE, actor: ACTOR_OWNER,
    title: '整改约束', requirement: '检查 REWORK 约束', budgetLimitUsd: 5,
  });
  const item2 = await workflow.createWorkItem({
    teamId: team.teamId, scope: SCOPE, actor: ACTOR_OWNER,
    projectId: project2.projectId, title: '缺清单', objective: '检查 REWORK 约束',
    workerBotId: 'bot_b', reviewerBotIds: ['bot_d'], reviewMode: 'single',
    estimatedCostUsd: 0.1,
  });
  await workerRunner.tick();
  outcomes.bot_d = () => ({ verdict: 'REWORK', findings: [], evidence: {} });
  await reviewerD.tick();
  const blocked = await workflow.getWorkItemView(item2.workItemId);
  assert.equal(blocked.status, 'BLOCKED');
  const review = await db.get(
    'SELECT verdict, findings_json FROM reviews WHERE work_item_id = ? ORDER BY created_at DESC LIMIT 1',
    [item2.workItemId],
  );
  assert.equal(review.verdict, 'BLOCKED');
  assert.match(review.findings_json, /REWORK 缺少问题清单/);
});

test('G：交付分片顺序、未知结果对账与必要分片全部确认后才 DELIVERED；暂停/继续与管理交接生效', async (t) => {
  const { workflow, teams, outbox, db, artifactStore, advance } = await setup(t);
  const team = await createTeam(teams, {
    managerBotId: 'bot_a',
    workerBotIds: ['bot_b', 'bot_c'],
    reviewerBotIds: ['bot_d'],
  });
  const longRequirement = Array.from(
    { length: 55 },
    (_, i) => `需求条目 ${i + 1}：${'详细说明'.repeat(18)}`,
  ).join('\n');
  const project = await workflow.createProject({
    teamId: team.teamId, scope: SCOPE, actor: ACTOR_OWNER,
    title: '长交付项目', requirement: longRequirement, budgetLimitUsd: 5,
    threadRootMessageId: 'om_root_1',
  });
  const item = await workflow.createWorkItem({
    teamId: team.teamId, scope: SCOPE, actor: ACTOR_OWNER,
    projectId: project.projectId, title: '实现', objective: '完成',
    workerBotId: 'bot_b', reviewerBotIds: ['bot_d'], reviewMode: 'single',
    estimatedCostUsd: 0.5,
  });
  const workerRunner = new CollaborationRunner({
    workflow, db, botId: 'bot_b', artifactStore, isolation: READY_ISOLATION,
    execute: async () => ({ artifacts: [{ kind: 'output', name: 'out.txt', content: 'done' }], costUsd: 0.3 }),
  });
  const reviewerRunner = new CollaborationRunner({
    workflow, db, botId: 'bot_d', artifactStore,
    isolation: { readOnlyReady: true, writeReady: false },
    execute: async () => ({ verdict: 'PASS', findings: [], evidence: {}, costUsd: 0.1 }),
  });
  await workerRunner.tick();
  await reviewerRunner.tick();
  assert.equal((await workflow.getProjectView(project.projectId, SCOPE)).status, 'ACCEPTED');
  const acceptedRows = await db.all(
    'SELECT * FROM outbox WHERE project_id = ? ORDER BY chunk_index',
    [project.projectId],
  );
  assert.ok(acceptedRows.length > 1, '长交付应拆成主卡与续卡');
  assert.equal(acceptedRows.every((row) => row.status === 'pending'), true);

  const sent = [];
  let failFirst = true;
  const delivery = new OutboxDeliveryWorker({
    outbox,
    workflow,
    db,
    send: async (payload) => {
      if (failFirst && sent.length === 0) {
        failFirst = false;
        const err = new Error('网络超时，结果未知');
        throw err;
      }
      sent.push({
        chatId: payload.chatId,
        threadId: payload.threadId,
        chunkIndex: payload.record.chunkIndex,
        text: payload.text,
      });
      return { messageId: `om_delivery_${payload.record.chunkIndex}` };
    },
  });
  let tick = await delivery.tick();
  assert.equal(tick.results[0].status, 'unknown');
  assert.equal((await workflow.getProjectView(project.projectId, SCOPE)).status, 'ACCEPTED', '未知结果不能标记已交付');
  assert.equal(sent.length, 0);

  advance(1000);
  const firstUnknown = (await outbox.list(acceptedRows[0].dedupe_key))[0];
  assert.equal(firstUnknown.status, 'unknown');
  await outbox.reconcile({ outboxId: firstUnknown.outboxId, result: 'not_found' });
  tick = await delivery.tick();
  assert.equal(tick.results.every((row) => row.status === 'confirmed'), true);
  assert.deepEqual(sent.map((row) => row.chunkIndex), acceptedRows.map((row) => row.chunk_index));
  assert.equal(sent.every((row) => row.chatId === CHAT_A), true);
  assert.equal(sent.every((row) => row.threadId === 'om_root_1'), true);
  assert.equal((await workflow.getProjectView(project.projectId, SCOPE)).status, 'DELIVERED');
  const deliveredEvents = await db.all(
    "SELECT event_id FROM events WHERE project_id = ? AND type = 'project.delivered'",
    [project.projectId],
  );
  assert.equal(deliveredEvents.length, 1);

  // 暂停后不能领取新 Job，继续后恢复。
  const project2 = await workflow.createProject({
    teamId: team.teamId, scope: SCOPE, actor: ACTOR_OWNER,
    title: '暂停项目', requirement: '验证暂停', budgetLimitUsd: 5,
  });
  const item2 = await workflow.createWorkItem({
    teamId: team.teamId, scope: SCOPE, actor: ACTOR_OWNER,
    projectId: project2.projectId, title: '实现', objective: '完成',
    workerBotId: 'bot_b', reviewerBotIds: [], estimatedCostUsd: 0.5,
  });
  await workflow.pauseProject({
    teamId: team.teamId, scope: SCOPE, actor: ACTOR_OWNER,
    projectId: project2.projectId, reason: '人工暂停',
  });
  assert.equal(await workflow.claimJob({ botId: 'bot_b' }), null);
  await workflow.resumeProject({
    teamId: team.teamId, scope: SCOPE, actor: ACTOR_OWNER, projectId: project2.projectId,
  });
  const claimed = await workflow.claimJob({ botId: 'bot_b' });
  assert.equal(claimed.workItemId, item2.workItemId);

  // 管理交接：旧 Manager 立即失权，新 Manager 可以派单。
  await teams.setTeamManager({
    teamId: team.teamId, scope: SCOPE, actor: ACTOR_OWNER, managerBotId: 'bot_c',
  });
  await assert.rejects(
    workflow.createWorkItem({
      teamId: team.teamId, scope: SCOPE,
      actor: { userType: 'bot', botId: 'bot_a' },
      projectId: project2.projectId, title: '旧 Manager', objective: '应被拒绝',
      workerBotId: 'bot_b', reviewerBotIds: [],
    }),
    (err) => err.code === 'manager_only',
  );
  const byNewManager = await workflow.createWorkItem({
    teamId: team.teamId, scope: SCOPE,
    actor: { userType: 'bot', botId: 'bot_c' },
    projectId: project2.projectId, title: '新 Manager 派单', objective: '允许',
    workerBotId: 'bot_b', reviewerBotIds: [],
  });
  assert.equal(byNewManager.status, 'READY');
  assert.equal((await workflow.getWorkItemView(item.workItemId)).status, 'ACCEPTED');
});

test('长任务自动续租；即使模型给 PASS，JSON 包装不等于精确输出，整改后按原文验收', async (t) => {
  const { workflow, teams, db, artifactStore, advance } = await setup(t);
  const team = await createTeam(teams);
  const args = { teamId: team.teamId, scope: SCOPE, actor: ACTOR_OWNER };
  const project = await workflow.createProject({ ...args, title: '核对', requirement: '仅输出答案', budgetLimitUsd: 1 });
  const item = await workflow.createWorkItem({ ...args, projectId: project.projectId, title: '计算',
    objective: '17+25', exactOutput: '42', workerBotId: 'bot_b', reviewerBotIds: ['bot_d'] });
  const opts = { workflow, db, artifactStore, isolation: READY_ISOLATION };
  let runs = 0;
  const worker = new CollaborationRunner({ ...opts, botId: 'bot_b', leaseMs: 90, execute: async () => {
    advance(50);
    await new Promise((resolve) => setTimeout(resolve, 70));
    advance(50);
    return { text: ++runs === 1 ? '{"worker":{"output":"42"},"reviewer":"PASS"}' : '42' };
  } });
  const reviewer = new CollaborationRunner({ ...opts, botId: 'bot_d', execute: async () => ({ verdict: 'PASS' }) });
  await worker.tick();
  assert.equal((await workflow.getWorkItemView(item.workItemId)).status, 'REVIEWING');
  await reviewer.tick();
  assert.equal((await workflow.getWorkItemView(item.workItemId)).status, 'READY');
  assert.equal((await db.get('SELECT COUNT(*) AS n FROM outbox')).n, 0);
  await worker.tick();
  await reviewer.tick();
  assert.equal((await workflow.getProjectView(project.projectId, SCOPE)).status, 'ACCEPTED');
  assert.deepEqual((await db.all('SELECT verdict FROM reviews ORDER BY rowid')).map((r) => r.verdict), ['REWORK', 'PASS']);
});

test('末片已获回执后中断，三个投递器并发恢复只收尾一次，不再发消息', async (t) => {
  const { workflow, teams, db, outbox } = await setup(t);
  const team = await createTeam(teams);
  const args = { teamId: team.teamId, scope: SCOPE, actor: ACTOR_OWNER };
  const project = await workflow.createProject({ ...args, title: '收尾', requirement: '验收' });
  const item = await workflow.createWorkItem({ ...args, projectId: project.projectId, title: '工作项',
    objective: '测试', workerBotId: 'bot_b', reviewerBotIds: [] });
  const job = await workflow.claimJob({ botId: 'bot_b' });
  await workflow.submitJob({ ...job, botId: 'bot_b', artifacts: [{ kind: 'output', location: 'result', checksum: 'sha256:abc' }] });
  await workflow.acceptWorkItemManually({ ...args, workItemId: item.workItemId, reason: 'ok' });
  const record = await outbox.claimNext();
  await outbox.markConfirmed({ outboxId: record.outboxId, remoteMessageId: 'om_one' });
  const workers = Array.from({ length: 3 }, () => new OutboxDeliveryWorker({
    workflow, db, outbox, send: async () => assert.fail('不应重发'),
  }));
  await Promise.all(workers.map((w) => w.recoverConfirmed()));
  assert.equal((await workflow.getProjectView(project.projectId, SCOPE)).status, 'DELIVERED');
  assert.equal((await workflow.listEvents(project.projectId)).filter((e) => e.type === 'project.delivered').length, 1);
  assert.equal(await outbox.claimNext(), null);
});
