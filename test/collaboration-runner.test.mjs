import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openDatabase } from '../src/db/client.js';
import { ArtifactStore } from '../src/collaboration/artifacts.js';
import { OutboxDeliveryWorker } from '../src/collaboration/delivery.js';
import { OutboxService } from '../src/collaboration/outbox.js';
import { dispatchPlan, dispatchRequirement } from '../src/collaboration/planner.js';
import { CollaborationRunner } from '../src/collaboration/runner.js';
import { createRuntimeExecutor } from '../src/collaboration/runtime-adapter.js';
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

async function reviewFixture(t, work, policy) {
  const env = await setup(t);
  const { workflow, teams, db, artifactStore, dir } = env;
  const { teamId } = await createTeam(teams, { policy });
  const args = { teamId, scope: SCOPE, actor: ACTOR_OWNER };
  const { projectId } = await workflow.createProject({ ...args, title: '研究', requirement: '报告', budgetLimitUsd: 3 });
  const create = (title, dependsOn = []) => workflow.createWorkItem({ ...args, projectId, title, objective: title,
    workerBotId: 'bot_b', reviewerBotIds: ['bot_d'], dependsOn, reviewEstimatedCostUsd: 0.1 });
  const item = await create('市场');
  const opts = { workflow, db, artifactStore, isolation: READY_ISOLATION, workRoot: join(dir, 'work') };
  const review = execute => new CollaborationRunner({ ...opts, botId: 'bot_d', execute });
  const worker = new CollaborationRunner({ ...opts, botId: 'bot_b', execute: work });
  await worker.tick();
  return { ...env, create, worker, review, item, projectId, recover: () => workflow.recoverReviews({
    ...args, projectId, artifactStore, workRoot: opts.workRoot }) };
}

test('按当前轮次指定文件冻结全文，中文终稿、旧稿和笔记并存；空回复用新会话复审不扣整改', async t => {
  const body = '完整正文 https://example.org\n'.repeat(1300);
  const e = await reviewFixture(t, async ({ workdir }) => {
    writeFileSync(join(workdir, '研究_终稿.md'), body);
    writeFileSync(join(workdir, '研究.md'), '旧稿');
    writeFileSync(join(workdir, 'test.md'), '无关');
    return { text: '**权威交付文件（可冻结）**\n- `研究_终稿.md`\n- 初稿 `研究.md`' };
  });
  const calls = [];
  const reviewer = e.review(async ctx => {
    calls.push(ctx);
    if (calls.length === 1) throw Object.assign(new Error('an empty reply — the whole output spent on reasoning (32768 tokens)'), { costUsd: 0.1 });
    return { verdict: 'PASS', costUsd: 0.2 };
  });
  await reviewer.tick();
  assert.ok(calls[0].prompt.includes(body));
  assert.equal(calls[0].artifacts.length, 1);
  e.advance(10000);
  await reviewer.tick();
  assert.equal(calls.length, 2);
  assert.notEqual(calls[0].sessionKey, calls[1].sessionKey);
  assert.ok(calls[1].prompt.includes(body));
  const item = await e.workflow.getWorkItemView(e.item.workItemId);
  assert.equal(item.reworks, 0);
  assert.equal(item.status, 'ACCEPTED');
  assert.equal((await e.db.get('SELECT count(*) n FROM reviews')).n, 1);
  const project = await e.workflow.getProjectView(e.projectId, SCOPE);
  assert.ok(Math.abs(project.budgetSpentUsd - 0.3) < 1e-6);
  assert.equal(project.budgetReservedUsd, 0);
});

test('声明文件缺失时不把交付说明送审', async t => {
  const e = await reviewFixture(t, async () => ({ text: '已写入 `result.md`' }));
  const item = await e.workflow.getWorkItemView(e.item.workItemId);
  assert.match(item.blockedReason, /artifact_freeze_failed/);
  assert.equal(item.reworks, 0);
  assert.equal((await e.db.get('SELECT count(*) n FROM artifacts')).n, 0);
});

test('审查持续空回复有上限；恢复只复用成果，不生成虚假审查，依赖仅在双通过后解锁一次', async t => {
  const e = await reviewFixture(t, async () => ({ text: '纯文本正文' }));
  const second = await e.create('竞品');
  const downstream = await e.create('建议', [e.item.workItemId, second.workItemId]);
  await e.worker.tick();
  const failed = e.review(async () => ({ text: '' }));
  for (let i = 0; i < 5; i++) { await failed.tick(); e.advance(10000); }
  assert.equal((await e.db.get("SELECT count(*) n FROM runs WHERE role='reviewer'")).n, 6);
  assert.equal((await e.db.get('SELECT count(*) n FROM reviews')).n, 0);
  assert.equal((await e.workflow.getWorkItemView(downstream.workItemId)).status, 'CREATED');
  await e.recover();
  await assert.rejects(e.recover());
  const reviewer = e.review(async ctx => ({ verdict: ctx.prompt.includes('纯文本正文') ? 'PASS' : 'BLOCKED' }));
  await reviewer.tick();
  assert.equal((await e.db.get('SELECT count(*) n FROM reviews')).n, 2);
  assert.equal((await e.workflow.getWorkItemView(downstream.workItemId)).status, 'READY');
  assert.equal((await e.db.get('SELECT count(*) n FROM jobs WHERE work_item_id=?', [downstream.workItemId])).n, 1);
});

test('一个审查失败不妨碍另一个完成，最后停滞时显示项目阻塞，复审不重跑通过项', async t => {
  const e = await reviewFixture(t, async () => ({ text: '正文' }));
  const second = await e.create('竞品');
  await e.worker.tick();
  const reviewer = e.review(async ctx => {
    if (ctx.job.workItemId === e.item.workItemId) throw new Error('runtime unavailable');
    return { verdict: 'PASS' };
  });
  await reviewer.tick();
  assert.equal((await e.workflow.getWorkItemView(second.workItemId)).status, 'ACCEPTED');
  assert.equal((await e.workflow.getProjectView(e.projectId, SCOPE)).status, 'BLOCKED');
  await e.recover();
  const final = e.review(async () => ({ verdict: 'PASS' }));
  assert.equal((await final.tick()).processed, 1);
  assert.equal((await e.workflow.getProjectView(e.projectId, SCOPE)).status, 'ACCEPTED');
});

test('并发审查通过后只派一次下游，执行和独立审查均能核对两份上游原文', async t => {
  const prompts = [];
  const e = await reviewFixture(t, async ctx => {
    prompts.push(ctx.prompt);
    return { text: `${ctx.workItem.title}的正文` };
  }, { maxConcurrentReviews: 2 });
  const second = await e.create('竞品');
  const third = await e.create('建议', [e.item.workItemId, second.workItemId]);
  await e.worker.tick();
  const reviewer = e.review(async ctx => { prompts.push(ctx.prompt); return { verdict: 'PASS' }; });
  const firstJob = await e.workflow.claimJob({ botId: 'bot_d' });
  const secondJob = await e.workflow.claimJob({ botId: 'bot_d' });
  await Promise.all([reviewer.runJob(firstJob), reviewer.runJob(secondJob)]);
  assert.equal((await e.workflow.getWorkItemView(third.workItemId)).status, 'READY');
  assert.equal((await e.worker.tick()).processed, 1);
  assert.equal((await reviewer.tick()).processed, 1);
  for (const prompt of prompts.slice(-2)) {
    assert.match(prompt, /市场的正文/);
    assert.match(prompt, /竞品的正文/);
  }
  assert.equal((await e.workflow.getProjectView(e.projectId, SCOPE)).status, 'ACCEPTED');
});

test('文件协议拒绝歧义、越界、链接、缺失和空文件；忽略未声明的草稿，保留纯文本', async t => {
  const { artifactStore, dir } = await setup(t);
  const workRoot = join(dir, 'work');
  const opts = { teamId: 'team', projectId: 'p', workItemId: 'w', attemptId: 'a', workRoot };
  const cwd = join(workRoot, 'p', 'w', 'a');
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(cwd, 'result.md'), '本轮正文');
  writeFileSync(join(cwd, 'empty.md'), '');
  symlinkSync(join(cwd, 'result.md'), join(cwd, 'link.md'));
  for (const name of ['../old.md', '/tmp/out.md', 'link.md', 'empty.md', 'missing.md', 'wrong.pdf', 'result.md\n交付文件：other.md']) {
    assert.throws(() => artifactStore.freeze({ ...opts, fallbackText: `交付文件：${name}` }));
  }
  assert.throws(() => artifactStore.freeze({ ...opts, artifacts: [{ sourcePath: '../result.md' }] }));
  const [plain] = artifactStore.freeze({ ...opts, fallbackText: '纯文本正文，例子见 result.md。' });
  const [file] = artifactStore.freeze({ ...opts, leaseGeneration: 2, fallbackText: '交付文件：result.md' });
  assert.equal(readFileSync(plain.location, 'utf8'), '纯文本正文，例子见 result.md。');
  assert.equal(readFileSync(file.location, 'utf8'), '本轮正文');
});

test('历史交付说明可按原轮次复审，只有误送消耗的整改返还一次，保留原始记录', async t => {
  const env = await setup(t);
  const { db, workflow, teams, dir, artifactStore, advance } = env;
  const { teamId } = await createTeam(teams);
  const args = { teamId, scope: SCOPE, actor: ACTOR_OWNER };
  const { projectId } = await workflow.createProject({ ...args, title: '旧项目', requirement: '报告', budgetLimitUsd: 5 });
  const { workItemId } = await workflow.createWorkItem({ ...args, projectId, title: '旧稿', objective: '报告',
    maxReworks: 1, workerBotId: 'bot_b', reviewerBotIds: ['bot_d'] });
  const workRoot = join(dir, 'work');
  const opts = { db, workflow, artifactStore, workRoot, isolation: READY_ISOLATION };
  const review = execute => new CollaborationRunner({ ...opts, botId: 'bot_d', execute });
  const recover = () => workflow.recoverReviews({ ...args, projectId, workRoot, artifactStore });
  const redo = review(async () => ({ verdict: 'REWORK', findings: [{ issue: '正文需修订' }] }));
  const originals = [];
  for (let i = 1; i <= 2; i++) {
    const job = await workflow.claimJob({ botId: 'bot_b' });
    const workdir = join(workRoot, projectId, workItemId, job.attemptId);
    mkdirSync(workdir, { recursive: true });
    writeFileSync(join(workdir, 'result.md'), `正文第${i}版`);
    const artifacts = artifactStore.freeze({ teamId, projectId, workItemId, attemptId: job.attemptId, fallbackText: '已写入 `result.md`' });
    originals.push(artifacts[0].location);
    await workflow.submitJob({ jobId: job.jobId, botId: 'bot_b', leaseGeneration: job.leaseGeneration, artifacts });
    await redo.tick();
  }
  const results = await Promise.allSettled([recover(), recover()]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal((await workflow.getWorkItemView(workItemId)).reworks, 0);
  assert.equal((await db.get("SELECT count(*) n FROM jobs WHERE status='pending'")).n, 1);
  for (const file of originals) assert.equal(readFileSync(file, 'utf8'), '已写入 `result.md`');
  const prompts = [];
  await review(async ctx => { prompts.push(ctx.prompt); return { verdict: 'REWORK', findings: ['真实问题'] }; }).tick();
  assert.ok(prompts[0].includes('正文第2版'));
  assert.equal((await workflow.getWorkItemView(workItemId)).reworks, 1);
  await new CollaborationRunner({ ...opts, botId: 'bot_b', execute: async () => ({ text: '修订后完整正文' }) }).tick();
  const empty = review(async () => ({ text: '' }));
  for (let i = 0; i < 3; i++) { await empty.tick(); advance(5000); }
  await recover();
  assert.equal((await workflow.getWorkItemView(workItemId)).reworks, 1);
  await redo.tick();
  await assert.rejects(recover(), /不能自动恢复/);
});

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
      assert.equal(ctx.timeoutMs, 300_000);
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


test('暂停和超预算项目占满前 20 条时仍能领取后续任务', async t => {
  const { workflow, teams } = await setup(t);
  const { teamId } = await createTeam(teams);
  const ctx = { teamId, scope: SCOPE, actor: ACTOR_OWNER };
  const create = async (title, n, budgetLimitUsd) => {
    const { projectId } = await workflow.createProject({ ...ctx, title, requirement: title, budgetLimitUsd });
    for (let i = 0; i < n; i++) await workflow.createWorkItem({ ...ctx, projectId, title, objective: title,
      workerBotId: 'bot_b', reviewerBotIds: ['bot_d'], estimatedCostUsd: 1 });
    return projectId;
  };
  await workflow.pauseProject({ ...ctx, projectId: await create('暂停', 20, 10) });
  await create('预算不足', 20, 0);
  const next = await create('正常', 1, 10);
  assert.equal((await workflow.claimJob({ botId: 'bot_b' }))?.projectId, next);
});

test('计划末项失败时没有可见项目或提前派出的任务，成功时依赖保持锁定', async t => {
  const { workflow, teams, db } = await setup(t);
  const { teamId } = await createTeam(teams);
  const dispatch = last => dispatchPlan({ workflow, teamId, scope: SCOPE, actor: ACTOR_OWNER,
    plan: { requirement: 'plan', workItems: [{ key: 'one' }, { key: 'two', dependsOn: ['one'], ...last }] } });
  await assert.rejects(dispatch({ requiredCapabilities: ['missing'] }), { code: 'capability_missing' });
  for (const table of ['projects', 'work_items', 'attempts', 'jobs', 'events']) {
    assert.equal((await db.get(`SELECT COUNT(*) n FROM ${table}`)).n, 0, table);
  }
  const { workItems, keyToWorkItemId } = await dispatch({});
  assert.deepEqual(workItems.map(w => w.status), ['READY', 'CREATED']);
  assert.equal((await workflow.claimJob({ botId: 'bot_b' })).workItemId, keyToWorkItemId.one);
  assert.equal(await workflow.claimJob({ botId: 'bot_b' }), null);
});

test('停止期间等在途任务完成，Runner 与 Outbox 均不再领取下一项', async () => {
  for (const kind of ['runner', 'delivery']) {
    const queue = [1, 2];
    const claim = async () => queue.shift();
    const worker = kind === 'runner'
      ? new CollaborationRunner({ workflow: { claimJob: claim }, db: {}, botId: 'b', execute() {}, artifactStore: { rootDir: '.' } })
      : new OutboxDeliveryWorker({ outbox: { claimNext: claim }, workflow: {}, send() {} });
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    worker[kind === 'runner' ? 'runJob' : '_deliver'] = async () => {
      entered.resolve(); await release.promise; return { status: 'confirmed' };
    };
    worker.start(); await entered.promise;
    const draining = worker.stop();
    release.resolve(); await draining;
    await worker.tick();
    assert.deepEqual(queue, [2]);
    assert.equal(worker.running, false);
  }
});


test('领取期间关停，未启动的 Worker 归还租约和预算，不消耗重试次数', async t => {
  const { workflow, teams, db, artifactStore } = await setup(t);
  const { teamId } = await createTeam(teams);
  const args = { teamId, scope: SCOPE, actor: ACTOR_OWNER };
  const { projectId } = await workflow.createProject({ ...args, title: '领取', requirement: '关停', budgetLimitUsd: 1 });
  const item = await workflow.createWorkItem({ ...args, projectId, title: '领取', objective: '关停',
    workerBotId: 'bot_b', reviewerBotIds: ['bot_d'], estimatedCostUsd: 1 });
  let calls = 0;
  const runner = new CollaborationRunner({ db, workflow, artifactStore, isolation: READY_ISOLATION,
    botId: 'bot_b', execute: async () => { calls++; return { text: '意外执行' }; } });
  await Promise.all([runner.tick(), runner.stop()]);
  assert.equal(calls, 0);
  assert.equal((await workflow.getProjectView(projectId, SCOPE)).budgetReservedUsd, 0);
  assert.equal((await workflow.getWorkItemView(item.workItemId)).status, 'READY');
  const job = await workflow.claimJob({ botId: 'bot_b' });
  assert.equal(job.retryCount, 0);
  assert.equal(job.leaseGeneration, 2);
});

test('等待价格快照时关停，Runtime 不启动也不把任务标成失败', async t => {
  const { workflow, teams, db, artifactStore, dir } = await setup(t);
  const { teamId } = await createTeam(teams);
  const { workItems } = await dispatchPlan({ workflow, teamId, scope: SCOPE, actor: ACTOR_OWNER,
    plan: { requirement: '价格快照', workItems: [{ key: 'one' }] } });
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  let calls = 0;
  const execute = createRuntimeExecutor({ stateDir: dir, config: { workspace: dir },
    runtime: { type: 'dsh', runTask() { calls++; } },
    pricingSnapshot: async () => { entered.resolve(); await resume.promise; return () => undefined; } });
  const runner = new CollaborationRunner({ db, workflow, artifactStore, isolation: READY_ISOLATION, botId: 'bot_b', execute });
  const tick = runner.tick();
  await entered.promise;
  const stopped = runner.stop();
  execute.stopAll();
  resume.resolve();
  await Promise.all([tick, stopped]);
  assert.equal(calls, 0);
  assert.equal((await workflow.getWorkItemView(workItems[0].workItemId)).status, 'READY');
});

test('Reviewer 准备上下文时关停，保留待审分配且不启动模型', async t => {
  const { workflow, review, projectId } = await reviewFixture(t, async () => ({ text: '结果' }));
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  workflow.dependencyText = async () => { entered.resolve(); await resume.promise; return ''; };
  let calls = 0;
  const runner = review(async () => { calls++; return { verdict: 'PASS' }; });
  const tick = runner.tick();
  await entered.promise;
  const stopped = runner.stop();
  resume.resolve();
  await Promise.all([tick, stopped]);
  assert.equal(calls, 0);
  assert.equal((await workflow.getProjectView(projectId, SCOPE)).budgetReservedUsd, 0);
  assert.equal((await workflow.claimJob({ botId: 'bot_d' })).retryCount, 0);
});

test('领取投递记录期间关停，未发分片回到队首，过期领取不能撤销新一轮发送', async t => {
  const { workflow, teams, outbox, db } = await setup(t);
  const { teamId } = await createTeam(teams);
  await outbox.enqueue({ teamId, eventType: 'test', targetChatId: CHAT_A, dedupeKey: 'stop', chunks: ['a', 'b'] });
  let sends = 0;
  const worker = new OutboxDeliveryWorker({ workflow, db, outbox, send: async () => { sends++; return 'om_a'; } });
  await Promise.all([worker.tick(), worker.stop()]);
  assert.equal(sends, 0);
  const record = await outbox.claimNext();
  assert.equal(record.chunkIndex, 0);
  assert.equal(record.attemptCount, 2);
  await outbox.releaseUnsent({ ...record, attemptCount: 1 });
  assert.equal((await outbox.get(record.outboxId)).status, 'sending');
  assert.equal(await outbox.claimNext(), null);
});

test('一个长任务占用槽位时，丢失唤醒的第二项仍能通过轮询补位', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const queue = [1], started = [], gate = Promise.withResolvers();
  const runner = new CollaborationRunner({ workflow: { claimJob: async () => queue.shift() }, db: {},
    botId: 'b', execute() {}, artifactStore: { rootDir: '.' }, maxConcurrency: 2, pollIntervalMs: 100 });
  runner.runJob = async id => { started.push(id); await gate.promise; };
  t.after(async () => { gate.resolve(); await runner.stop(); });
  runner.start();
  await new Promise(resolve => setImmediate(resolve));
  queue.push(2);
  t.mock.timers.tick(100);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(started, [1, 2]);
});

test('同一 Runner 按可用槽位补位，不超过 Bot 并发上限', { timeout: 3000 }, async () => {
  const queue = [1, 2, 3], started = [], gates = queue.map(() => Promise.withResolvers());
  const worker = new CollaborationRunner({ workflow: { claimJob: async () => queue.shift() }, db: {},
    botId: 'b', execute() {}, artifactStore: { rootDir: '.' }, maxConcurrency: 2 });
  worker.runJob = async id => { started.push(id); await gates[id - 1].promise; };
  const done = worker.tick();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(started, [1, 2]);
  await worker.tick();
  assert.deepEqual(started, [1, 2]);
  gates[1].resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(started, [1, 2, 3]);
  gates[0].resolve(); gates[2].resolve();
  assert.equal((await done).processed, 3);
  await worker.stop();
});
