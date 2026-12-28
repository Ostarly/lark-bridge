import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createCollaborationService } from '../src/collaboration/service.js';
import { handleCollaboration } from '../src/commands/collaboration.js';

const TENANT = 'default';
const CHAT = 'oc_chat_a';
const OWNER = 'ou_owner';
const BOTS = ['bot_a', 'bot_b', 'bot_d'];

function fakeRuntime({ type, label, plan, calls }) {
  let sessionSeq = 0;
  return {
    type,
    label,
    model: 'fake-model',
    modelLabel: 'fake/fake-model',
    dsh: type === 'dsh' ? { installDir: '/tmp/fake-dsh' } : undefined,
    guestCwd: type === 'claude' ? '/tmp/fake-claude-guest' : undefined,
    runTask(invocation) {
      const prompt = String(invocation.task || '');
      const role = prompt.includes('协作团队的 Manager')
        ? 'manager'
        : prompt.includes('协作团队中的 Worker') ? 'worker' : 'reviewer';
      const sessionId = `sess_${type}_${sessionSeq += 1}`;
      calls.push({ role, cwd: invocation.cwd, sessionKey: invocation.sessionId || null, task: prompt });
      const text = role === 'manager'
        ? JSON.stringify(plan)
        : role === 'worker'
          ? `由 ${type} Worker 产出的成果内容`
          : JSON.stringify({ verdict: 'PASS', findings: [], evidence: { runtime: type } });
      queueMicrotask(() => {
        invocation.onEvent({ type: 'session', sessionId });
        invocation.onEvent({ type: 'final', sessionId, text });
      });
      return {
        pid: null,
        stop() {},
        done: Promise.resolve({ code: 0, signal: null }),
      };
    },
  };
}

async function buildService({ stateDir, runtime, botId, appId, profile, allowedChats = [CHAT] }) {
  const calls = [];
  const sent = [];
  const channel = {
    async getChatBots() { return BOTS.map((id) => ({ id: `ou_${id}` })); },
    async send(chatId, payload, opts) {
      sent.push({ chatId, payload, opts });
      return { messageId: `om_${sent.length}` };
    },
  };
  const config = {
    appId,
    agent: runtime.type,
    workspace: stateDir,
    collaboration: {
      enabled: true,
      tenantId: TENANT,
      botId,
      displayName: botId.toUpperCase(),
      dbPath: join(stateDir, 'collab', 'collab.db'),
      artifactsDir: join(stateDir, 'collab', 'artifacts'),
      isolatedWorkspaceRoot: join(stateDir, 'collab', 'workspaces'),
      allowedUsers: [OWNER],
      allowedChats,
      allowedBotIds: BOTS,
      botOpenIds: Object.fromEntries(BOTS.map((id) => [id, `ou_${id}`])),
      allowWrites: true,
      pollIntervalMs: 10_000,
    },
  };
  const service = await createCollaborationService({
    config,
    agent: runtime,
    channel,
    approvals: null,
    guardUrl: 'http://127.0.0.1:1',
    profileInfo: { name: profile, rootDir: stateDir },
    stateDir,
    profile,
    log: null,
  });
  return { service, channel, sent };
}

test('协作服务默认关闭：不初始化数据库也不启动调度器', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-collab-svc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const service = await createCollaborationService({
    config: { appId: 'cli_x', agent: 'dsh', collaboration: { enabled: false } },
    agent: { type: 'dsh' },
    channel: {},
    profileInfo: { name: 'default', rootDir: dir },
    stateDir: dir,
    profile: 'default',
    log: null,
  });
  assert.equal(service, null);
  assert.equal(existsSync(join(dir, 'collaboration')), false);
});

test('两个 Profile 靠唤醒完成派单、验收和原话题投递，不手动 tick', { timeout: 8000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-collab-wake-'));
  const calls = [];
  const profiles = [];
  t.after(async () => {
    await Promise.all(profiles.map(p => p.service.stop()));
    rmSync(dir, { recursive: true, force: true });
  });
  for (const [botId, type] of [['bot_b', 'dsh'], ['bot_d', 'claude']]) {
    profiles.push(await buildService({ stateDir: dir, runtime: fakeRuntime({ type, label: type, calls }),
      botId, appId: `cli_${botId}`, profile: botId }));
  }
  const [manager, reviewer] = profiles;
  const proposal = await manager.service.proposeForChat({ chatId: CHAT, actorUserId: OWNER,
    managerBotId: 'bot_b', workerBotIds: ['bot_b'], reviewerBotIds: ['bot_d'] });
  await manager.service.confirmForChat({ proposalId: proposal.proposalId, token: proposal.token, actorUserId: OWNER });
  for (const { service } of profiles) service.start();
  const { project } = await manager.service.dispatchConcretePlan({
    chatId: CHAT, actorUserId: OWNER, threadRootMessageId: 'om_wake',
    plan: { requirement: '自动推进', budgetLimitUsd: 1,
      workItems: [{ key: 'one', workerBotId: 'bot_b', reviewerBotIds: ['bot_d'] }] },
  });
  // 轮询基准为 10 秒，测试只等待 5 秒，期间不主动驱动任何调度器。
  const view = () => manager.service.workflow.getProjectView(project.projectId, { tenantId: TENANT, chatId: CHAT });
  const end = Date.now() + 5000;
  while ((await view()).status !== 'DELIVERED' && Date.now() < end) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.equal((await view()).status, 'DELIVERED');
  assert.deepEqual(calls.map(c => c.role), ['worker', 'reviewer']);
  assert.equal(reviewer.sent.length, 0);
  assert.deepEqual(manager.sent.map(m => m.opts), [{ replyTo: 'om_wake', replyInThread: true }]);
});

test('E/G：两个 Profile 共享 SQLite，Manager 派单后 Worker/Reviewer 跨进程 Runner 自动推进并投递到原话题', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-collab-svc-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const plan = {
    title: '跨 Bot 项目',
    requirement: '实现跨 Bot 协作',
    budgetLimitUsd: 3,
    workItems: [
      {
        key: 'impl',
        title: '实现',
        objective: '产出成果',
        workerBotId: 'bot_b',
        reviewerBotIds: ['bot_d'],
        reviewMode: 'single',
        acceptance: ['通过审查'],
        estimatedCostUsd: 0.4,
        reviewEstimatedCostUsd: 0.1,
      },
    ],
  };
  const workerCalls = [];
  const reviewerCalls = [];
  const worker = await buildService({
    stateDir: dir,
    runtime: fakeRuntime({ type: 'dsh', label: 'DSH', plan, calls: workerCalls }),
    botId: 'bot_b',
    appId: 'cli_b',
    profile: 'worker',
  });
  const reviewer = await buildService({
    stateDir: dir,
    runtime: fakeRuntime({ type: 'claude', label: 'Claude', plan, calls: reviewerCalls }),
    botId: 'bot_d',
    appId: 'cli_d',
    profile: 'reviewer',
  });
  t.after(async () => {
    await worker.service?.stop();
    await reviewer.service?.stop();
  });
  assert.ok(worker.service);
  assert.ok(reviewer.service);
  await worker.service.teams.registerBot({
    botId: 'bot_a',
    appId: 'cli_a',
    profile: 'manager',
    runtime: 'dsh',
    displayName: 'BOT_A',
    maxConcurrency: 2,
  });
  const getBots = worker.channel.getChatBots;
  worker.channel.getChatBots = async () => [{ id: 'ou_bot_b' }];
  await assert.rejects(worker.service.proposeForChat({
    chatId: CHAT, actorUserId: OWNER, managerBotId: 'bot_b', workerBotIds: ['bot_b'], reviewerBotIds: ['bot_d'],
  }), { code: 'bot_not_in_chat' });
  worker.channel.getChatBots = getBots;
  const proposal = await worker.service.proposeForChat({
    chatId: CHAT,
    actorUserId: OWNER,
    managerBotId: 'bot_b',
    workerBotIds: ['bot_b'],
    reviewerBotIds: ['bot_d'],
  });
  const team = await worker.service.confirmForChat({
    proposalId: proposal.proposalId,
    token: proposal.token,
    actorUserId: OWNER,
  });
  assert.equal(team.managerBotId, 'bot_b');
  assert.deepEqual(team.workerBotIds, ['bot_b']);
  assert.deepEqual(team.reviewerBotIds, ['bot_d']);
  await assert.rejects(reviewer.service.dispatch({ chatId: CHAT, actorUserId: OWNER, requirement: '不应调用模型' }),
    { code: 'manager_only' });
  const dispatched = await worker.service.dispatch({
    chatId: CHAT,
    actorUserId: OWNER,
    requirement: '实现跨 Bot 协作',
    threadRootMessageId: 'om_root_1',
  });
  assert.equal(dispatched.project.status, 'RUNNING');
  assert.equal(workerCalls.length, 1);
  assert.equal(workerCalls[0].role, 'manager');

  await worker.service.runner.tick();
  await reviewer.service.runner.tick();
  const accepted = await worker.service.workflow.getProjectView(dispatched.project.projectId, {
    tenantId: TENANT, chatId: CHAT,
  });
  assert.equal(accepted.status, 'ACCEPTED');
  assert.equal(accepted.budgetSpentUsd, 0.5);
  assert.equal(workerCalls.some((c) => c.role === 'worker'), true);
  assert.equal(workerCalls.some((c) => c.role === 'manager'), true);
  assert.equal(reviewerCalls.some((c) => c.role === 'reviewer'), true);
  assert.equal(workerCalls.length + reviewerCalls.length, 3);

  assert.equal((await reviewer.service.delivery.tick()).processed, 0, '只有 Manager 可以发结果');
  for (const call of [...workerCalls, ...reviewerCalls].filter((c) => c.role !== 'manager')) {
    assert.ok(call.cwd.startsWith(join(dir, 'collab', 'workspaces') + '/'));
  }
  assert.equal((await worker.service.db.get("SELECT count(*) AS n FROM runs WHERE role='manager'")).n, 1);
  const delivered = await worker.service.delivery.tick();
  assert.equal(delivered.processed, 1);
  assert.equal(delivered.results[0].status, 'confirmed');
  assert.equal(delivered.results[0].projectDelivered, true);
  assert.equal(worker.sent.length, 1);
  assert.equal(worker.sent[0].chatId, CHAT);
  assert.deepEqual(worker.sent[0].opts, { replyTo: 'om_root_1', replyInThread: true });
  assert.match(worker.sent[0].payload.markdown, /跨 Bot 项目/);
  const final = await worker.service.workflow.getProjectView(dispatched.project.projectId, {
    tenantId: TENANT, chatId: CHAT,
  });
  assert.equal(final.status, 'DELIVERED');

  // 管理命令路由：状态查询与控制命令走同一共享服务。
  const replies = [];
  const ctx = { chatId: CHAT, senderId: OWNER, msg: { messageId: 'om_cmd' } };
  const deps = { collaboration: worker.service, reply: async (_ctx, text) => replies.push(text), log: null };
  await handleCollaboration(ctx, 'status', deps);
  assert.match(replies[0], /Manager：bot_b/);
  assert.match(replies[0], /最近项目/);
  const secondPlan = {
    title: '暂停测试',
    requirement: '验证命令',
    budgetLimitUsd: 1,
    workItems: [{ key: 'x', title: 'x', objective: 'x', workerBotId: 'bot_b', reviewerBotIds: [] }],
  };
  const second = await worker.service.dispatchConcretePlan({
    chatId: CHAT, actorUserId: OWNER, plan: secondPlan,
  });
  await handleCollaboration(ctx, `pause ${second.project.projectId} 测试暂停`, deps);
  assert.match(replies[1], /PAUSED/);
  await handleCollaboration(ctx, `resume ${second.project.projectId}`, deps);
  assert.match(replies[2], /RUNNING/);
});
