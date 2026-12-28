import { createWakeSignal } from './poll.js';
import { dirname, join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { errorMessage } from '../log.js';
import { openDatabase } from '../db/client.js';
import { MIGRATIONS } from '../db/migrations.js';
import { ArtifactStore } from './artifacts.js';
import { createDelegation } from './delegation.js';
import { OutboxDeliveryWorker } from './delivery.js';
import { resolveIsolation } from './isolation.js';
import { OutboxService } from './outbox.js';
import { dispatchPlan, dispatchRequirement } from './planner.js';
import { createProgress } from './progress.js';
import { CollaborationRunner } from './runner.js';
import { createRuntimeExecutor } from './runtime-adapter.js';
import { TeamService } from './teams.js';
import { WorkflowService } from './workflow.js';

function containsAllow(list, value) {
  return list.includes('*') || list.includes(value);
}

function allowList(values) {
  return new Set(values);
}

/** 部署级协作服务：默认关闭；启用时共享 SQLite、启动本机 Runner 与 Outbox 投递。 */
export async function createCollaborationService({
  config, agent, channel, approvals, guardUrl, pricingSnapshot, profileInfo, stateDir, profile, log, readDoc,
} = {}) {
  const cfg = config?.collaboration;
  if (!cfg?.enabled) return null;
  const baseDir = join(stateDir, 'collaboration');
  const dbPath = cfg.dbPath || join(baseDir, 'collab.db');
  const backupDir = join(dirname(dbPath), 'backups');
  const artifactsDir = cfg.artifactsDir || join(baseDir, 'artifacts');
  mkdirSync(dirname(dbPath), { recursive: true });
  const db = await openDatabase({ dbPath, backupDir, migrations: MIGRATIONS });

  const localBotId = cfg.botId || profile || profileInfo?.name || 'default';
  const users = allowList(cfg.allowedUsers || []);
  const chats = allowList(cfg.allowedChats || []);
  const identities = new Map(Object.entries(cfg.userIdentities || {}));
  const botIds = Object.entries(cfg.botOpenIds || {});
  async function joinedBots(chatId) {
    const roster = await channel.getChatBots(chatId, { force: true });
    const ids = new Set(roster.map((bot) => bot.id));
    const joined = botIds.filter(([, id]) => ids.has(id));
    if (new Set(joined.map(([, id]) => id)).size !== joined.length) {
      throw new Error('同一群机器人不能映射到多个 Bot');
    }
    return new Set(joined.map(([botId]) => botId));
  }
  const teams = new TeamService({
    db,
    deployment: {
      joinedBots,
      userIdentity: (id) => identities.get(id) || id,
      isUserAllowed: ({ tenantId, userId }) =>
        containsAllow([...users], userId) || containsAllow([...users], `${tenantId}:${userId}`),
      isChatAllowed: ({ tenantId, chatId }) =>
        containsAllow([...chats], chatId) || containsAllow([...chats], `${tenantId}:${chatId}`),
      isBotAllowed: (botId) => containsAllow(cfg.allowedBotIds || [], String(botId)),
    },
    heartbeatTtlMs: 90_000,
  });
  try {
    await teams.registerBot({
      botId: localBotId,
      appId: config.appId,
      profile: profile || profileInfo?.name || 'default',
      runtime: agent?.type || config.agent || 'dsh',
      displayName: cfg.displayName || profileInfo?.name || localBotId,
      maxConcurrency: cfg.maxConcurrency || 2,
    });
    for (const capability of cfg.capabilities || []) {
      await teams.setCapability({ botId: localBotId, capability, source: 'runtime', enabled: true });
    }
  } catch (err) {
    await db.close();
    throw err;
  }

  const outbox = new OutboxService({ db, senderBotId: localBotId, tenantId: cfg.tenantId || 'default' });
  const workflow = new WorkflowService({ db, teams, outbox });
  const artifactStore = new ArtifactStore({ rootDir: artifactsDir });
  const isolation = resolveIsolation({ config, runtime: agent, guardUrl });
  const signal = createWakeSignal(dbPath, () => {
    void runner.wake().catch(err => log?.warn?.('协作唤醒失败', { error: errorMessage(err) }));
    delivery.poll.wake();
    delegation.wake();
    progress.wake();
  }, log);
  const delegation = createDelegation({ notify: signal.notify, db, teams, localBotId, tenantId: cfg.tenantId || 'default', config, isolation,
    root: isolation.isolatedWorkspaceRoot || join(artifactStore.rootDir, 'work'),
    channel, approvals, log, readDoc, assess: ctx => execute(ctx), pollIntervalMs: cfg.pollIntervalMs || 2000 });
  const execute = createRuntimeExecutor({
    runtime: agent, config, stateDir, profile, guardUrl, approvals, pricingSnapshot, log, delegation,
  });
  const runner = new CollaborationRunner({
    workflow,
    db,
    botId: localBotId,
    execute,
    artifactStore,
    isolation,
    pollIntervalMs: cfg.pollIntervalMs || 2000,
    log,
    maxConcurrency: cfg.maxConcurrency || 2,
    onSettled: signal.notify,
  });
  const delivery = new OutboxDeliveryWorker({
    outbox,
    workflow,
    db,
    log,
    pollIntervalMs: cfg.pollIntervalMs || 2000,
    send: async ({ chatId, threadId, text, format, content }) => {
      const sendOpts = threadId ? { replyTo: threadId, replyInThread: true } : {};
      const sent = await channel.send(chatId, format === 'card' ? { card: content.card } : { markdown: text }, sendOpts);
      return {
        messageId:
          (typeof sent === 'string' ? sent : null) ||
          sent?.messageId ||
          sent?.message_id ||
          sent?.data?.message_id,
      };
    },
  });
  const progress = createProgress({ db, channel, localBotId, tenantId: cfg.tenantId || 'default', teams, log,
    pollIntervalMs: cfg.pollIntervalMs || 2000 });
  let heartbeatTimer = null;

  const scopeForChat = (chatId) => ({ tenantId: cfg.tenantId || 'default', chatId });
  const actorFor = (userId) => ({ userId, userType: 'user' });

  async function getTeamForChat(chatId) {
    const scope = scopeForChat(chatId);
    const row = await db.get(
      'SELECT team_id FROM teams WHERE tenant_id = ? AND chat_id = ?',
      [scope.tenantId, scope.chatId],
    );
    if (!row) return null;
    return teams.getTeamView(row.team_id, scope);
  }

  async function listProjects(teamId, chatId) {
    const rows = await db.all(
      'SELECT * FROM projects WHERE team_id = ? ORDER BY created_at DESC LIMIT 10',
      [teamId],
    );
    return Promise.all(rows.map((row) => workflow.getProjectView(row.project_id, scopeForChat(chatId))));
  }

  async function proposeForChat({ chatId, actorUserId, managerBotId, workerBotIds, reviewerBotIds, policy }) {
    const scope = scopeForChat(chatId);
    return teams.proposeTeam({
      scope,
      actor: actorFor(actorUserId),
      managerBotId,
      workerBotIds,
      reviewerBotIds,
      policy,
    });
  }

  async function confirmForChat({ chatId, proposalId, token, actorUserId }) {
    return teams.confirmProposal({
      chatId, proposalId,
      token,
      actor: actorFor(actorUserId),
    });
  }

  async function requireManager(chatId, actorUserId) {
    const team = await getTeamForChat(chatId);
    if (!team) throw Object.assign(new Error('本群尚未创建协作团队'), { code: 'team_not_found' });
    if (team.managerBotId !== localBotId) {
      throw Object.assign(new Error(`请向本群 Manager ${team.managerBotId} 派单`), { code: 'manager_only' });
    }
    await teams.requireOwner({ teamId: team.teamId, scope: scopeForChat(chatId), actor: actorFor(actorUserId) });
    const joined = await joinedBots(chatId);
    for (const bot of [localBotId, ...team.workerBotIds, ...team.reviewerBotIds]) {
      if (!joined.has(bot)) throw new Error(`Bot 不在当前群内：${bot}`);
    }
    return team;
  }

  async function dispatch({ chatId, actorUserId, requirement, threadRootMessageId = null, intake }) {
    const team = await requireManager(chatId, actorUserId);
    const result = await dispatchRequirement({
      workflow,
      teamId: team.teamId,
      scope: scopeForChat(chatId),
      actor: actorFor(actorUserId),
      requirement,
      threadRootMessageId,
      executeManager: execute,
      intake,
    });
    signal.notify();
    return result;
  }

  async function dispatchConcretePlan({ chatId, actorUserId, plan, threadRootMessageId = null }) {
    const team = await requireManager(chatId, actorUserId);
    const result = await dispatchPlan({
      workflow,
      teamId: team.teamId,
      scope: scopeForChat(chatId),
      actor: actorFor(actorUserId),
      plan: { ...plan, threadRootMessageId },
    });
    signal.notify();
    return result;
  }

  async function listUnresolved(teamId, chatId) {
    await teams.getTeamView(teamId, scopeForChat(chatId));
    return db.all(`SELECT outbox_id, status, chunk_index, project_id FROM outbox
      WHERE team_id = ? AND status IN ('unknown', 'failed') ORDER BY created_at LIMIT 20`, [teamId]);
  }

  async function reconcileForChat({ chatId, actorUserId, outboxId, result, remoteMessageId }) {
    const row = await outbox.get(outboxId);
    if (!row || row.targetChatId !== chatId) throw new Error('本群没有该投递记录');
    await teams.requireOwner({ teamId: row.teamId, scope: scopeForChat(chatId), actor: actorFor(actorUserId) });
    if (!['confirmed', 'not_found'].includes(result)) throw new Error('请先核对平台实际送达情况');
    const updated = await outbox.reconcile({ outboxId, result, remoteMessageId });
    if (updated.status === 'confirmed') await delivery.recoverConfirmed();
    signal.notify();
    return updated;
  }

  let recovering = null;
  function recover() {
    if (recovering) return recovering;
    recovering = (async () => {
      await teams.heartbeat(localBotId);
      await workflow.recoverExpiredLeases();
      await workflow.reconcileReviews();
      await outbox.recoverStale({ staleBefore: Date.now() - 120_000 });
      await delivery.recoverConfirmed();
    })().catch((err) => log?.warn?.('协作恢复失败', { error: errorMessage(err) }))
      .finally(() => { recovering = null; });
    return recovering;
  }

  async function manageProject({ chatId, actorUserId, projectId, action, reason, expectedVersion }) {
    const team = await getTeamForChat(chatId);
    if (!team) throw Object.assign(new Error('本群尚未创建协作团队'), { code: 'team_not_found' });
    const scope = scopeForChat(chatId);
    if (action === 'recover') {
      await requireManager(chatId, actorUserId);
      return workflow.recoverReviews({ teamId: team.teamId, scope, actor: actorFor(actorUserId), projectId,
        artifactStore, workRoot: runner.workRoot });
    }
    if (action === 'pause') {
      return workflow.pauseProject({ teamId: team.teamId, scope, actor: actorFor(actorUserId), projectId, reason, expectedVersion });
    }
    if (action === 'resume') {
      const result = await workflow.resumeProject({ teamId: team.teamId, scope, actor: actorFor(actorUserId), projectId, expectedVersion });
      signal.notify();
      return result;
    }
    if (action === 'cancel') {
      return workflow.cancelProject({ teamId: team.teamId, scope, actor: actorFor(actorUserId), projectId, reason, expectedVersion });
    }
    throw Object.assign(new Error('未知项目操作'), { code: 'invalid_action' });
  }

  return {
    db,
    teams,
    outbox,
    workflow,
    artifactStore,
    isolation,
    execute,
    runner,
    delivery,
    localBotId,
    dbPath,
    scopeForChat,
    getTeamForChat,
    listProjects,
    listUnresolved,
    reconcileForChat,
    proposeForChat,
    confirmForChat,
    dispatch,
    dispatchConcretePlan,
    manageProject,
    progress,
    delegation,
    start() {
      if (heartbeatTimer) return;
      void recover();
      signal.start();
      runner.start();
      delivery.start();
      progress.start();
      delegation.start();
      heartbeatTimer = setInterval(recover, 30_000);
      heartbeatTimer.unref?.();
    },
    async stop() {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      heartbeatTimer = null;
      signal.stop();
      const draining = [runner.stop(), delivery.stop()];
      execute.stopAll?.();
      await Promise.allSettled([...draining, recovering, progress.stop(), delegation.stop()]);
      await db.close().catch(() => {});
    },
  };
}
