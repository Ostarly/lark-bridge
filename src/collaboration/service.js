import { dirname, join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { errorMessage } from '../log.js';
import { openDatabase } from '../db/client.js';
import { MIGRATIONS } from '../db/migrations.js';
import { ArtifactStore } from './artifacts.js';
import { OutboxDeliveryWorker } from './delivery.js';
import { resolveIsolation } from './isolation.js';
import { OutboxService } from './outbox.js';
import { dispatchPlan, dispatchRequirement } from './planner.js';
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
  config, agent, channel, approvals, guardUrl, profileInfo, stateDir, profile, log,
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
  const teams = new TeamService({
    db,
    deployment: {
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
    log?.warn?.('注册本地协作 Bot 失败', { botId: localBotId, error: errorMessage(err) });
  }

  const outbox = new OutboxService({ db });
  const workflow = new WorkflowService({ db, teams, outbox });
  const artifactStore = new ArtifactStore({ rootDir: artifactsDir });
  const isolation = resolveIsolation({ config, runtime: agent, guardUrl });
  const execute = createRuntimeExecutor({
    runtime: agent, config, stateDir, profile, guardUrl, approvals, log,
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
    notify: async (botId) => {
      if (botId === localBotId) await runner.wake();
    },
  });
  const delivery = new OutboxDeliveryWorker({
    outbox,
    workflow,
    db,
    log,
    pollIntervalMs: cfg.pollIntervalMs || 2000,
    send: async ({ chatId, threadId, text }) => {
      const sendOpts = threadId ? { replyTo: threadId, replyInThread: true } : {};
      const sent = await channel.send(chatId, { markdown: text }, sendOpts);
      return {
        messageId:
          (typeof sent === 'string' ? sent : null) ||
          sent?.messageId ||
          sent?.message_id ||
          sent?.data?.message_id,
      };
    },
  });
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
    try {
      return await teams.getTeamView(row.team_id, scope);
    } catch (err) {
      throw err;
    }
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
    const bots = await db.all("SELECT bot_id FROM bots WHERE status = 'active' ORDER BY bot_id");
    const joinedBotIds = bots.map((row) => row.bot_id);
    return teams.proposeTeam({
      scope,
      actor: actorFor(actorUserId),
      managerBotId,
      workerBotIds,
      reviewerBotIds,
      policy,
      joinedBotIds,
    });
  }

  async function confirmForChat({ proposalId, token, actorUserId }) {
    return teams.confirmProposal({
      proposalId,
      token,
      actor: actorFor(actorUserId),
    });
  }

  async function dispatch({ chatId, actorUserId, requirement, threadRootMessageId = null }) {
    const team = await getTeamForChat(chatId);
    if (!team) throw Object.assign(new Error('本群尚未创建协作团队'), { code: 'team_not_found' });
    const result = await dispatchRequirement({
      workflow,
      teamId: team.teamId,
      scope: scopeForChat(chatId),
      actor: actorFor(actorUserId),
      requirement,
      threadRootMessageId,
      executeManager: execute,
    });
    void runner.wake().catch(() => {});
    return result;
  }

  async function dispatchConcretePlan({ chatId, actorUserId, plan, threadRootMessageId = null }) {
    const team = await getTeamForChat(chatId);
    if (!team) throw Object.assign(new Error('本群尚未创建协作团队'), { code: 'team_not_found' });
    const result = await dispatchPlan({
      workflow,
      teamId: team.teamId,
      scope: scopeForChat(chatId),
      actor: actorFor(actorUserId),
      plan: threadRootMessageId && !plan.threadRootMessageId
        ? { ...plan, threadRootMessageId }
        : plan,
    });
    void runner.wake().catch(() => {});
    return result;
  }

  async function manageProject({ chatId, actorUserId, projectId, action, reason }) {
    const team = await getTeamForChat(chatId);
    if (!team) throw Object.assign(new Error('本群尚未创建协作团队'), { code: 'team_not_found' });
    const scope = scopeForChat(chatId);
    if (action === 'pause') {
      return workflow.pauseProject({ teamId: team.teamId, scope, actor: actorFor(actorUserId), projectId, reason });
    }
    if (action === 'resume') {
      const result = await workflow.resumeProject({ teamId: team.teamId, scope, actor: actorFor(actorUserId), projectId });
      void runner.wake().catch(() => {});
      return result;
    }
    if (action === 'cancel') {
      return workflow.cancelProject({ teamId: team.teamId, scope, actor: actorFor(actorUserId), projectId, reason });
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
    proposeForChat,
    confirmForChat,
    dispatch,
    dispatchConcretePlan,
    manageProject,
    start() {
      runner.start();
      delivery.start();
      heartbeatTimer = setInterval(() => {
        void teams.heartbeat(localBotId).catch(() => {});
      }, 30_000);
      heartbeatTimer.unref?.();
    },
    async stop() {
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      heartbeatTimer = null;
      runner.stop();
      delivery.stop();
      execute.stopAll?.();
      await db.close().catch(() => {});
    },
  };
}
