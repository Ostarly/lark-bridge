import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createCollaborationService } from '../src/collaboration/service.js';
import { OutboxService } from '../src/collaboration/outbox.js';

const TENANT = 'default';
const CHAT_A = 'oc_chat_a';
const CHAT_B = 'oc_chat_b';
const OWNER = 'ou_owner';
const BOTS = ['bot_a', 'bot_shared', 'bot_d'];

function fakeRuntime({ type, calls }) {
  let seq = 0;
  return {
    type,
    label: type === 'claude' ? 'Claude' : 'DSH',
    model: 'fake-model',
    dsh: type === 'dsh' ? { installDir: '/tmp/fake-dsh' } : undefined,
    guestCwd: type === 'claude' ? '/tmp/fake-claude-guest' : undefined,
    runTask(invocation) {
      const prompt = String(invocation.task || '');
      const role = prompt.includes('协作团队中的 Worker') ? 'worker' : 'reviewer';
      const sessionId = `sess_${type}_${seq += 1}`;
      calls.push({ role, prompt });
      const text = role === 'worker'
        ? `成果内容（${type}）`
        : JSON.stringify({ verdict: 'PASS', findings: [], evidence: { runtime: type } });
      queueMicrotask(() => {
        invocation.onEvent({ type: 'session', sessionId });
        invocation.onEvent({ type: 'final', sessionId, text });
      });
      return { pid: null, stop() {}, done: Promise.resolve({ code: 0, signal: null }) };
    },
  };
}

async function buildService({
  stateDir, runtime, botId, appId, profile, channel, allowedChats = [CHAT_A, CHAT_B],
}) {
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
  return createCollaborationService({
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
}

function recordingChannel({ failSecond = false } = {}) {
  const sent = [];
  let calls = 0;
  return {
    sent,
    async getChatBots() { return BOTS.map((id) => ({ id: `ou_${id}` })); },
    async send(chatId, payload, opts) {
      calls += 1;
      if (failSecond && calls === 2) {
        throw new Error('模拟平台回包丢失');
      }
      sent.push({ chatId, payload, opts });
      return { messageId: `om_${sent.length}` };
    },
  };
}

test('H：同一 Bot 在两个群互换 Worker/Reviewer 角色，项目/会话/成果/通知严格隔离', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-collab-e2e-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const callsShared = [];
  const callsD = [];
  const channelShared = recordingChannel();
  const channelD = recordingChannel();
  const shared = await buildService({
    stateDir: dir,
    runtime: fakeRuntime({ type: 'dsh', calls: callsShared }),
    botId: 'bot_shared',
    appId: 'cli_shared',
    profile: 'shared',
    channel: channelShared,
  });
  const botD = await buildService({
    stateDir: dir,
    runtime: fakeRuntime({ type: 'claude', calls: callsD }),
    botId: 'bot_d',
    appId: 'cli_d',
    profile: 'reviewer_bot',
    channel: channelD,
  });
  t.after(async () => {
    await shared?.stop();
    await botD?.stop();
  });
  await shared.teams.registerBot({
    botId: 'bot_a', appId: 'cli_a', profile: 'manager', runtime: 'dsh',
    displayName: 'BOT_A', maxConcurrency: 2,
  });
  const proposeTeam = async (chatId, workerBotIds, reviewerBotIds) => {
    const proposal = await shared.proposeForChat({
      chatId, actorUserId: OWNER, managerBotId: 'bot_shared', workerBotIds, reviewerBotIds,
    });
    return shared.confirmForChat({ proposalId: proposal.proposalId, token: proposal.token, actorUserId: OWNER });
  };
  const teamA = await proposeTeam(CHAT_A, ['bot_shared'], ['bot_d']);
  const teamB = await proposeTeam(CHAT_B, ['bot_d'], ['bot_shared']);
  assert.deepEqual(teamA.workerBotIds, ['bot_shared']);
  assert.deepEqual(teamB.reviewerBotIds, ['bot_shared']);

  const longRequirement = Array.from(
    { length: 55 },
    (_, i) => `条目 ${i + 1}：${'跨群需求说明'.repeat(12)}`,
  ).join('\n');
  const projectA = await shared.dispatchConcretePlan({
    chatId: CHAT_A,
    actorUserId: OWNER,
    threadRootMessageId: 'om_root_a',
    plan: {
      title: '群甲项目', requirement: longRequirement, budgetLimitUsd: 5,
      workItems: [{
        key: 'a', title: '甲实现', objective: '实现', workerBotId: 'bot_shared',
        reviewerBotIds: ['bot_d'], reviewMode: 'single', estimatedCostUsd: 0.3,
      }],
    },
  });
  const projectB = await shared.dispatchConcretePlan({
    chatId: CHAT_B,
    actorUserId: OWNER,
    threadRootMessageId: 'om_root_b',
    plan: {
      title: '群乙项目', requirement: '群乙需求', budgetLimitUsd: 5,
      workItems: [{
        key: 'b', title: '乙实现', objective: '实现', workerBotId: 'bot_d',
        reviewerBotIds: ['bot_shared'], reviewMode: 'single', estimatedCostUsd: 0.3,
      }],
    },
  });
  await shared.runner.tick();
  await botD.runner.tick();
  await shared.runner.tick();
  for (const project of [projectA, projectB]) {
    const view = await shared.workflow.getProjectView(project.project.projectId, {
      tenantId: TENANT, chatId: project.project.projectId === projectA.project.projectId ? CHAT_A : CHAT_B,
    });
    assert.equal(view.status, 'ACCEPTED');
  }
  const rolesShared = callsShared.map((c) => c.role).sort();
  const rolesD = callsD.map((c) => c.role).sort();
  assert.deepEqual(rolesShared, ['reviewer', 'worker']);
  assert.deepEqual(rolesD, ['reviewer', 'worker']);
  const workerShared = callsShared.find((c) => c.role === 'worker');
  const reviewerShared = callsShared.find((c) => c.role === 'reviewer');
  assert.ok(workerShared.prompt.includes('甲实现'));
  assert.equal(workerShared.prompt.includes('乙实现'), false);
  assert.ok(reviewerShared.prompt.includes('乙实现'));
  assert.equal(reviewerShared.prompt.includes('甲实现'), false);

  const outbox = new OutboxService({ db: shared.db });
  const rowsA = await outbox.list(`project:${projectA.project.projectId}:accepted`);
  const rowsB = await outbox.list(`project:${projectB.project.projectId}:accepted`);
  assert.ok(rowsA.length > 1);
  assert.equal(rowsB.length, 1);
  assert.equal(rowsA.every((row) => row.targetChatId === CHAT_A), true);
  assert.equal(rowsA.every((row) => row.targetThreadId === 'om_root_a'), true);
  assert.equal(rowsB.every((row) => row.targetChatId === CHAT_B), true);
  assert.equal(rowsB.every((row) => row.targetThreadId === 'om_root_b'), true);

  await shared.delivery.tick();
  assert.equal(channelShared.sent.length, rowsA.length + rowsB.length);
  const chats = new Set(channelShared.sent.map((item) => item.chatId));
  assert.deepEqual(chats, new Set([CHAT_A, CHAT_B]));
  const sentA = channelShared.sent.filter((item) => item.chatId === CHAT_A);
  const sentB = channelShared.sent.filter((item) => item.chatId === CHAT_B);
  assert.equal(sentA.length, rowsA.length);
  assert.equal(sentA.every((item) => item.opts.replyTo === 'om_root_a'), true);
  assert.equal(sentB.every((item) => item.opts.replyTo === 'om_root_b'), true);
  // 分片顺序：正文按条目顺序到达。
  const positions = sentA.map((item) => {
    const match = item.payload.markdown.match(/条目 (\d+)/);
    return match ? Number(match[1]) : null;
  }).filter((n) => n !== null);
  assert.deepEqual(positions, [...positions].sort((a, b) => a - b));
  for (const project of [projectA, projectB]) {
    const view = await shared.workflow.getProjectView(project.project.projectId, {
      tenantId: TENANT, chatId: project.project.projectId === projectA.project.projectId ? CHAT_A : CHAT_B,
    });
    assert.equal(view.status, 'DELIVERED');
  }
});

test('H：项目验收后重启，只补投未确认分片，不重新执行 Worker/Reviewer', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'lb-collab-restart-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const callsWorker = [];
  const callsReviewer = [];
  const failingChannel = recordingChannel({ failSecond: true });
  const worker1 = await buildService({
    stateDir: dir,
    runtime: fakeRuntime({ type: 'dsh', calls: callsWorker }),
    botId: 'bot_shared',
    appId: 'cli_shared',
    profile: 'worker',
    channel: failingChannel,
    allowedChats: [CHAT_A],
  });
  const reviewer1 = await buildService({
    stateDir: dir,
    runtime: fakeRuntime({ type: 'claude', calls: callsReviewer }),
    botId: 'bot_d',
    appId: 'cli_d',
    profile: 'reviewer',
    channel: recordingChannel(),
    allowedChats: [CHAT_A],
  });
  await worker1.teams.registerBot({
    botId: 'bot_a', appId: 'cli_a', profile: 'manager', runtime: 'dsh',
    displayName: 'BOT_A', maxConcurrency: 2,
  });
  const proposal = await worker1.proposeForChat({
    chatId: CHAT_A, actorUserId: OWNER, managerBotId: 'bot_shared',
    workerBotIds: ['bot_shared'], reviewerBotIds: ['bot_d'],
  });
  await worker1.confirmForChat({ proposalId: proposal.proposalId, token: proposal.token, actorUserId: OWNER });
  const longRequirement = Array.from(
    { length: 200 },
    (_, i) => `重启条目 ${i + 1}：${'投递说明'.repeat(14)}`,
  ).join('\n');
  const dispatched = await worker1.dispatchConcretePlan({
    chatId: CHAT_A,
    actorUserId: OWNER,
    threadRootMessageId: 'om_root_restart',
    plan: {
      title: '重启补投', requirement: longRequirement, budgetLimitUsd: 5,
      workItems: [{
        key: 'r', title: '实现', objective: '实现', workerBotId: 'bot_shared',
        reviewerBotIds: ['bot_d'], reviewMode: 'single', estimatedCostUsd: 0.2,
      }],
    },
  });
  await worker1.runner.tick();
  await reviewer1.runner.tick();
  const accepted = await worker1.workflow.getProjectView(dispatched.project.projectId, {
    tenantId: TENANT, chatId: CHAT_A,
  });
  assert.equal(accepted.status, 'ACCEPTED');
  assert.equal(callsWorker.length, 1);
  assert.equal(callsReviewer.length, 1);
  let tick = await worker1.delivery.tick();
  assert.equal(tick.results[0].status, 'confirmed');
  assert.equal(tick.results[1].status, 'unknown');
  assert.equal(failingChannel.sent.length, 1, '平台已接受第 1 片，第 2 片回包丢失');
  const beforeRestart = await worker1.workflow.getProjectView(dispatched.project.projectId, {
    tenantId: TENANT, chatId: CHAT_A,
  });
  assert.equal(beforeRestart.status, 'ACCEPTED');
  await worker1.stop();
  await reviewer1.stop();

  // 重启：不重跑已验收项目，只对账/补投 Outbox。
  const callsWorker2 = [];
  const callsReviewer2 = [];
  const channel2 = recordingChannel();
  const worker2 = await buildService({
    stateDir: dir,
    runtime: fakeRuntime({ type: 'dsh', calls: callsWorker2 }),
    botId: 'bot_shared',
    appId: 'cli_shared',
    profile: 'worker',
    channel: channel2,
    allowedChats: [CHAT_A],
  });
  const reviewer2 = await buildService({
    stateDir: dir,
    runtime: fakeRuntime({ type: 'claude', calls: callsReviewer2 }),
    botId: 'bot_d',
    appId: 'cli_d',
    profile: 'reviewer',
    channel: recordingChannel(),
    allowedChats: [CHAT_A],
  });
  t.after(async () => {
    await worker2?.stop();
    await reviewer2?.stop();
  });
  await worker2.runner.tick();
  await reviewer2.runner.tick();
  assert.equal(callsWorker2.length, 0, '重启后不重新执行 Worker');
  assert.equal(callsReviewer2.length, 0, '重启后不重新执行 Reviewer');
  const rows = await worker2.outbox.list(`project:${dispatched.project.projectId}:accepted`);
  assert.ok(rows.length > 2);
  assert.equal(rows[0].status, 'confirmed');
  assert.equal(rows[1].status, 'unknown');
  await worker2.reconcileForChat({ chatId: CHAT_A, actorUserId: OWNER, outboxId: rows[1].outboxId, result: 'not_found' });
  tick = await worker2.delivery.tick();
  assert.equal(tick.results.every((row) => row.status === 'confirmed'), true);
  assert.equal(channel2.sent.length, rows.length - 1, '只补投未确认分片，不重发已确认第 1 片');
  assert.equal(channel2.sent[0].opts.replyTo, 'om_root_restart');
  const delivered = await worker2.workflow.getProjectView(dispatched.project.projectId, {
    tenantId: TENANT, chatId: CHAT_A,
  });
  assert.equal(delivered.status, 'DELIVERED');
  assert.equal(callsWorker2.length, 0);
  assert.equal(callsReviewer2.length, 0);
});
