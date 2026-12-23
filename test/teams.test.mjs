import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openDatabase } from '../src/db/client.js';
import { TeamService, normalizePolicy } from '../src/collaboration/teams.js';

const TENANT = 'tenant_1';
const CHAT_A = 'oc_chat_a';
const CHAT_B = 'oc_chat_b';
const OWNER = 'ou_owner';
const OTHER = 'ou_other';

const SCOPE_A = { tenantId: TENANT, chatId: CHAT_A };
const SCOPE_B = { tenantId: TENANT, chatId: CHAT_B };
const ACTOR_OWNER = { userId: OWNER, userType: 'user' };
const ACTOR_OTHER = { userId: OTHER, userType: 'user' };

async function setup(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'lb-teams-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = await openDatabase({ dbPath: join(dir, 'collab.db') });
  t.after(async () => { await db.close().catch(() => {}); });
  let clock = 1_000_000;
  const service = new TeamService({
    db,
    deployment: {
      allowedUsers: [`${TENANT}:${OWNER}`, `${TENANT}:${OTHER}`],
      allowedChats: [`${TENANT}:${CHAT_A}`, `${TENANT}:${CHAT_B}`],
      allowedBotIds: ['bot_a', 'bot_b', 'bot_c', 'bot_d'],
      ...(options.deployment || {}),
    },
    now: () => clock,
    proposalTtlMs: options.proposalTtlMs ?? 10_000,
  });
  const bots = options.bots || ['bot_a', 'bot_b', 'bot_c', 'bot_d'];
  for (const botId of bots) {
    await service.registerBot({
      botId,
      appId: `cli_${botId}`,
      profile: `profile_${botId}`,
      runtime: 'claude',
      displayName: botId.toUpperCase(),
      maxConcurrency: 2,
    });
  }
  return {
    db,
    service,
    advance(ms) { clock += ms; },
    now() { return clock; },
  };
}

async function createTeam(service, overrides = {}) {
  const proposal = await service.proposeTeam({
    scope: SCOPE_A,
    actor: ACTOR_OWNER,
    managerBotId: 'bot_a',
    workerBotIds: ['bot_b'],
    reviewerBotIds: ['bot_a', 'bot_d'],
    joinedBotIds: ['bot_a', 'bot_b', 'bot_c', 'bot_d'],
    ...overrides,
  });
  return service.confirmProposal({
    proposalId: proposal.proposalId,
    token: proposal.token,
    actor: overrides.actor || ACTOR_OWNER,
    joinedBotIds: ['bot_a', 'bot_b', 'bot_c', 'bot_d'],
  });
}

test('Bot 注册、能力发现与候选过滤：用户标签不授予可执行能力', async (t) => {
  const { service, advance } = await setup(t);
  assert.equal((await service.getBot('bot_a')).displayName, 'BOT_A');
  await assert.rejects(
    service.registerBot({
      botId: 'bot_x', appId: 'cli_bot_a', profile: 'p', runtime: 'claude', displayName: 'X',
    }),
    (err) => err.code === 'app_already_bound',
  );
  await service.setCapability({ botId: 'bot_a', capability: 'code.edit', source: 'runtime' });
  await service.setCapability({ botId: 'bot_a', capability: 'doc.read', source: 'plugin' });
  await service.setCapability({ botId: 'bot_a', capability: 'can-manage', source: 'label', enabled: true });
  await service.setCapability({ botId: 'bot_a', capability: 'disabled.cap', source: 'runtime', enabled: false });
  assert.deepEqual(await service.availableCapabilities('bot_a'), ['code.edit', 'doc.read']);
  const bot = await service.getBot('bot_a');
  assert.equal(bot.availableCapabilities.includes('can-manage'), false);
  assert.equal(bot.capabilities.find((c) => c.capability === 'can-manage').verifiedAt, null);
  assert.equal(bot.availableCapabilities.includes('disabled.cap'), false);

  await service.heartbeat('bot_a');
  const candidates = await service.listCandidates({
    scope: SCOPE_A,
    actor: ACTOR_OWNER,
    joinedBotIds: ['bot_a', 'bot_b'],
  });
  assert.deepEqual(candidates.map((c) => c.botId), ['bot_a', 'bot_b']);
  assert.equal(candidates[0].online, true);
  assert.deepEqual(candidates[0].capabilities, ['code.edit', 'doc.read']);
  assert.equal(candidates[1].online, false);
  advance(90_001);
  const stale = await service.listCandidates({ scope: SCOPE_A, actor: ACTOR_OWNER, joinedBotIds: ['bot_a'] });
  assert.equal(stale[0].online, false);
  await service.heartbeat('bot_a');
  const fresh = await service.listCandidates({ scope: SCOPE_A, actor: ACTOR_OWNER, joinedBotIds: ['bot_a'] });
  assert.equal(fresh[0].online, true);

  await service.setBotStatus('bot_b', 'disabled');
  const afterDisable = await service.listCandidates({
    scope: SCOPE_A,
    actor: ACTOR_OWNER,
    joinedBotIds: ['bot_a', 'bot_b'],
  });
  assert.deepEqual(afterDisable.map((c) => c.botId), ['bot_a']);
  await assert.rejects(
    service.listCandidates({ scope: { tenantId: TENANT, chatId: 'oc_not_allowed' }, actor: ACTOR_OWNER, joinedBotIds: [] }),
    (err) => err.code === 'scope_not_allowed',
  );
  await assert.rejects(
    service.listCandidates({ scope: SCOPE_A, actor: { userId: OWNER, userType: 'bot' }, joinedBotIds: [] }),
    (err) => err.code === 'human_only',
  );
});

test('团队创建必须原创建者本人用一次性凭据确认，重放与过期都失败', async (t) => {
  const { service, advance } = await setup(t, { proposalTtlMs: 1000 });
  const proposal = await service.proposeTeam({
    scope: SCOPE_A,
    actor: ACTOR_OWNER,
    managerBotId: 'bot_a',
    workerBotIds: ['bot_b', 'bot_b'],
    reviewerBotIds: ['bot_a', 'bot_d'],
    joinedBotIds: ['bot_a', 'bot_b', 'bot_d'],
    ownerUserId: 'ou_spoofed',
  });
  assert.equal(proposal.preview.ownerUserId, OWNER);
  assert.deepEqual(proposal.preview.workerBotIds, ['bot_b']);

  await assert.rejects(
    service.confirmProposal({ proposalId: proposal.proposalId, token: 'wrong', actor: ACTOR_OWNER }),
    (err) => err.code === 'invalid_token',
  );
  await assert.rejects(
    service.confirmProposal({ proposalId: proposal.proposalId, token: proposal.token, actor: ACTOR_OTHER }),
    (err) => err.code === 'proposal_owner_only',
  );
  advance(1001);
  await assert.rejects(
    service.confirmProposal({ proposalId: proposal.proposalId, token: proposal.token, actor: ACTOR_OWNER }),
    (err) => err.code === 'proposal_expired',
  );

  const second = await service.proposeTeam({
    scope: SCOPE_A,
    actor: ACTOR_OWNER,
    managerBotId: 'bot_a',
    workerBotIds: ['bot_b'],
    reviewerBotIds: ['bot_a', 'bot_d'],
    joinedBotIds: ['bot_a', 'bot_b', 'bot_d'],
  });
  const team = await service.confirmProposal({
    proposalId: second.proposalId,
    token: second.token,
    actor: ACTOR_OWNER,
  });
  assert.equal(team.ownerUserId, OWNER);
  assert.equal(team.managerBotId, 'bot_a');
  assert.deepEqual(team.workerBotIds, ['bot_b']);
  assert.deepEqual(team.reviewerBotIds, ['bot_a', 'bot_d']);
  assert.equal(team.configVersion, 1);
  assert.equal(team.managementGeneration, 1);
  assert.equal(team.policy.reviewMode, 'single');

  await assert.rejects(
    service.confirmProposal({ proposalId: second.proposalId, token: second.token, actor: ACTOR_OWNER }),
    (err) => err.code === 'proposal_not_pending',
  );
  await assert.rejects(
    service.proposeTeam({
      scope: SCOPE_A,
      actor: ACTOR_OWNER,
      managerBotId: 'bot_a',
      workerBotIds: [],
      reviewerBotIds: [],
      joinedBotIds: ['bot_a'],
    }),
    (err) => err.code === 'team_exists',
  );
  await assert.rejects(
    service.proposeTeam({
      scope: SCOPE_A,
      actor: ACTOR_OWNER,
      managerBotId: 'bot_a',
      workerBotIds: ['bot_unknown'],
      reviewerBotIds: [],
      joinedBotIds: ['bot_a'],
    }),
    (err) => err.code === 'bot_not_in_chat',
  );
  await assert.rejects(
    service.proposeTeam({
      scope: SCOPE_A,
      actor: { userId: OWNER, userType: 'bot' },
      managerBotId: 'bot_a',
      workerBotIds: [],
      reviewerBotIds: [],
      joinedBotIds: ['bot_a'],
    }),
    (err) => err.code === 'human_only',
  );
});

test('同一提案并发确认和不同用户同时创建同群团队都只成功一次', async (t) => {
  const { service, db } = await setup(t);
  const same = await service.proposeTeam({
    scope: SCOPE_A,
    actor: ACTOR_OWNER,
    managerBotId: 'bot_a',
    workerBotIds: ['bot_b'],
    reviewerBotIds: ['bot_d'],
    joinedBotIds: ['bot_a', 'bot_b', 'bot_d'],
  });
  const sameResults = await Promise.allSettled([
    service.confirmProposal({ proposalId: same.proposalId, token: same.token, actor: ACTOR_OWNER }),
    service.confirmProposal({ proposalId: same.proposalId, token: same.token, actor: ACTOR_OWNER }),
  ]);
  assert.equal(sameResults.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(sameResults.filter((r) => r.status === 'rejected').length, 1);
  assert.equal((await db.get('SELECT count(*) AS count FROM teams')).count, 1);

  const { service: svc2, db: db2 } = await setup(t);
  const p1 = await svc2.proposeTeam({
    scope: SCOPE_A,
    actor: ACTOR_OWNER,
    managerBotId: 'bot_a',
    workerBotIds: ['bot_b'],
    reviewerBotIds: ['bot_d'],
    joinedBotIds: ['bot_a', 'bot_b', 'bot_d'],
  });
  const p2 = await svc2.proposeTeam({
    scope: SCOPE_A,
    actor: ACTOR_OTHER,
    managerBotId: 'bot_c',
    workerBotIds: ['bot_b'],
    reviewerBotIds: ['bot_d'],
    joinedBotIds: ['bot_b', 'bot_c', 'bot_d'],
  });
  const results = await Promise.allSettled([
    svc2.confirmProposal({ proposalId: p1.proposalId, token: p1.token, actor: ACTOR_OWNER }),
    svc2.confirmProposal({ proposalId: p2.proposalId, token: p2.token, actor: ACTOR_OTHER }),
  ]);
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  const rejected = results.find((r) => r.status === 'rejected');
  assert.equal(rejected.reason.code, 'team_exists');
  assert.equal((await db2.get('SELECT count(*) AS count FROM teams')).count, 1);
  const winner = results.find((r) => r.status === 'fulfilled').value;
  const loser = winner.ownerUserId === OWNER ? ACTOR_OTHER : ACTOR_OWNER;
  assert.equal([OWNER, OTHER].includes(loser.userId), true);
});

test('Owner 不可变、只有 Owner 真人可管理，Manager 切换递增代次且旧 Bot 立即失权', async (t) => {
  const { service, db } = await setup(t);
  const team = await createTeam(service);
  await assert.rejects(
    db.run('UPDATE teams SET owner_user_id = ? WHERE team_id = ?', [OTHER, team.teamId]),
    /immutable/i,
  );
  await assert.rejects(
    service.replaceTeamConfig({
      teamId: team.teamId,
      scope: SCOPE_A,
      actor: ACTOR_OTHER,
      managerBotId: 'bot_b',
      workerBotIds: [],
      reviewerBotIds: [],
      policy: team.policy,
    }),
    (err) => err.code === 'owner_only',
  );
  await assert.rejects(
    service.setTeamStatus({ teamId: team.teamId, scope: SCOPE_A, actor: { userId: OWNER, userType: 'bot' }, status: 'paused' }),
    (err) => err.code === 'human_only',
  );
  await assert.rejects(
    service.setTeamManager({ teamId: team.teamId, scope: SCOPE_B, actor: ACTOR_OWNER, managerBotId: 'bot_b' }),
    (err) => err.code === 'team_not_found',
  );

  const aBefore = await service.getBotTeamContext(team.teamId, 'bot_a');
  assert.deepEqual(aBefore.roles, { manager: true, worker: false, reviewer: true });
  const switched = await service.setTeamManager({
    teamId: team.teamId, scope: SCOPE_A, actor: ACTOR_OWNER, managerBotId: 'bot_b',
  });
  assert.equal(switched.managerBotId, 'bot_b');
  assert.equal(switched.managementGeneration, 2);
  assert.equal(switched.configVersion, 2);
  const aAfter = await service.getBotTeamContext(team.teamId, 'bot_a');
  const bAfter = await service.getBotTeamContext(team.teamId, 'bot_b');
  assert.deepEqual(aAfter.roles, { manager: false, worker: false, reviewer: true });
  assert.deepEqual(bAfter.roles, { manager: true, worker: true, reviewer: false });
  assert.equal(aAfter.managementGeneration, 2);
  assert.equal((await service.getTeamView(team.teamId, SCOPE_A)).reviewerBotIds.includes('bot_a'), true);

  const status = await service.setTeamStatus({
    teamId: team.teamId, scope: SCOPE_A, actor: ACTOR_OWNER, status: 'paused',
  });
  assert.equal(status.status, 'paused');
  assert.equal(status.configVersion, 3);
  await assert.rejects(
    service.setTeamStatus({ teamId: team.teamId, scope: SCOPE_A, actor: ACTOR_OWNER, status: 'invalid' }),
    (err) => err.code === 'invalid_input',
  );
});

test('多角色兼任、增删角色与撤权：Manager 必须先切换才能移除', async (t) => {
  const { service } = await setup(t);
  const team = await createTeam(service, {
    managerBotId: 'bot_a',
    workerBotIds: ['bot_b', 'bot_c'],
    reviewerBotIds: ['bot_a', 'bot_d'],
  });
  assert.equal(team.workerBotIds.includes('bot_b'), true);
  assert.equal(team.reviewerBotIds.includes('bot_a'), true);

  const added = await service.updateTeamRoles({
    teamId: team.teamId,
    scope: SCOPE_A,
    actor: ACTOR_OWNER,
    addWorkers: ['bot_d'],
    removeWorkers: ['bot_c'],
    addReviewers: ['bot_c'],
    removeReviewers: ['bot_d'],
  });
  assert.deepEqual(added.workerBotIds, ['bot_b', 'bot_d']);
  assert.deepEqual(added.reviewerBotIds, ['bot_a', 'bot_c']);
  assert.equal(added.configVersion, 2);
  await assert.rejects(
    service.revokeBot({ teamId: team.teamId, scope: SCOPE_A, actor: ACTOR_OWNER, botId: 'bot_a' }),
    (err) => err.code === 'manager_required',
  );
  const revoked = await service.revokeBot({
    teamId: team.teamId, scope: SCOPE_A, actor: ACTOR_OWNER, botId: 'bot_b',
  });
  assert.deepEqual(revoked.workerBotIds, ['bot_d']);
  await assert.rejects(
    service.getBotTeamContext(team.teamId, 'bot_b'),
    (err) => err.code === 'not_team_member',
  );

  await service.setBotStatus('bot_d', 'disabled');
  await assert.rejects(
    service.getBotTeamContext(team.teamId, 'bot_d'),
    (err) => err.code === 'bot_disabled',
  );
  await assert.rejects(
    service.updateTeamRoles({
      teamId: team.teamId, scope: SCOPE_A, actor: ACTOR_OWNER, addWorkers: ['bot_d'],
    }),
    (err) => err.code === 'bot_disabled',
  );
  await assert.rejects(
    service.updateTeamRoles({
      teamId: team.teamId, scope: SCOPE_A, actor: ACTOR_OWNER, addWorkers: ['bot_unknown'],
    }),
    (err) => err.code === 'bot_not_found',
  );
  assert.throws(() => normalizePolicy({ reviewMode: 'majority' }), (err) => err.code === 'invalid_input');
  assert.throws(() => normalizePolicy({ unknown: true }), (err) => err.code === 'invalid_input');
  assert.equal(normalizePolicy({ maxConcurrentWorkers: 3 }).maxConcurrentWorkers, 3);
});

test('同一 Bot 跨群角色、可见字段与回复目标严格隔离', async (t) => {
  const { service } = await setup(t);
  const teamA = await createTeam(service, {
    scope: SCOPE_A,
    managerBotId: 'bot_a',
    workerBotIds: ['bot_b'],
    reviewerBotIds: ['bot_a', 'bot_d'],
    joinedBotIds: ['bot_a', 'bot_b', 'bot_d'],
  });
  const teamB = await createTeam(service, {
    scope: SCOPE_B,
    actor: ACTOR_OTHER,
    managerBotId: 'bot_b',
    workerBotIds: ['bot_a', 'bot_c'],
    reviewerBotIds: ['bot_b', 'bot_d'],
    joinedBotIds: ['bot_a', 'bot_b', 'bot_c', 'bot_d'],
  });
  assert.equal(teamA.ownerUserId, OWNER);
  assert.equal(teamB.ownerUserId, OTHER);

  const aInA = await service.getBotTeamContext(teamA.teamId, 'bot_a');
  const aInB = await service.getBotTeamContext(teamB.teamId, 'bot_a');
  assert.deepEqual(aInA.roles, { manager: true, worker: false, reviewer: true });
  assert.deepEqual(aInB.roles, { manager: false, worker: true, reviewer: false });
  assert.deepEqual(aInA.replyTarget, { tenantId: TENANT, chatId: CHAT_A });
  assert.deepEqual(aInB.replyTarget, { tenantId: TENANT, chatId: CHAT_B });
  assert.equal(aInA.teamId, teamA.teamId);
  assert.equal(aInB.teamId, teamB.teamId);

  await assert.rejects(
    service.getTeamView(teamA.teamId, SCOPE_B),
    (err) => err.code === 'team_not_found',
  );
  await assert.rejects(
    service.getTeamView(teamB.teamId, SCOPE_A),
    (err) => err.code === 'team_not_found',
  );
  await assert.rejects(
    service.getBotTeamContext(teamA.teamId, 'bot_c'),
    (err) => err.code === 'not_team_member',
  );
  const viewA = await service.getTeamView(teamA.teamId, SCOPE_A);
  const viewB = await service.getTeamView(teamB.teamId, SCOPE_B);
  assert.equal(viewA.chatId, CHAT_A);
  assert.equal(viewB.chatId, CHAT_B);
  assert.equal(viewA.ownerUserId, OWNER);
  assert.equal(viewB.ownerUserId, OTHER);

  assert.throws(() => normalizePolicy({ maxConcurrentReviews: 0 }), (err) => err.code === 'invalid_input');
  await assert.rejects(
    createTeam(service, {
      scope: { tenantId: TENANT, chatId: 'oc_other' },
      actor: ACTOR_OWNER,
      managerBotId: 'bot_a',
      workerBotIds: [],
      reviewerBotIds: [],
      joinedBotIds: ['bot_a'],
    }),
    (err) => err.code === 'scope_not_allowed',
  );
});
