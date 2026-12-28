import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export const DEFAULT_POLICY = Object.freeze({
  reviewMode: 'single',
  intakeMode: 'smart',
  allowMemberRequests: false,
  maxConcurrentWorkers: 1,
  maxConcurrentReviews: 1,
  maxConcurrentWritesPerRepo: 1,
});

export const TEAM_STATUSES = Object.freeze(['active', 'paused', 'closed']);
const CAPABILITY_SOURCES = new Set(['runtime', 'plugin', 'label']);

export class TeamError extends Error {
  constructor(message, code = 'team_error') {
    super(message);
    this.name = 'TeamError';
    this.code = code;
  }
}

function id(prefix) {
  return `${prefix}_${randomBytes(8).toString('hex')}`;
}

function hashToken(token) {
  return createHash('sha256').update(String(token)).digest('hex');
}

function sameTokenHash(token, stored) {
  if (typeof token !== 'string' || typeof stored !== 'string') return false;
  const left = Buffer.from(hashToken(token), 'hex');
  const right = Buffer.from(stored, 'hex');
  return left.length === right.length && timingSafeEqual(left, right);
}

function uniqueIds(list, label) {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) throw new TeamError(`${label} 必须是数组`, 'invalid_input');
  const out = [];
  for (const value of list) {
    if (typeof value !== 'string' || !value.trim()) {
      throw new TeamError(`${label} 包含无效 ID`, 'invalid_input');
    }
    if (!out.includes(value.trim())) out.push(value.trim());
  }
  return out.sort();
}

function nonEmpty(value, label) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new TeamError(`${label} 不能为空`, 'invalid_input');
  }
  return value.trim();
}

export function normalizePolicy(input = {}, base = DEFAULT_POLICY) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new TeamError('团队策略格式无效', 'invalid_input');
  }
  const known = new Set(Object.keys(DEFAULT_POLICY));
  for (const key of Object.keys(input)) {
    if (!known.has(key)) throw new TeamError(`未知团队策略字段：${key}`, 'invalid_input');
  }
  const out = { ...base };
  if (input.intakeMode !== undefined) {
    if (!['smart', 'cautious', 'proactive'].includes(input.intakeMode)) {
      throw new TeamError('协作模式只能为 smart、cautious 或 proactive', 'invalid_input');
    }
    out.intakeMode = input.intakeMode;
  }
  if (input.reviewMode !== undefined) {
    if (!['single', 'all'].includes(input.reviewMode)) {
      throw new TeamError('reviewMode 只能为 single 或 all', 'invalid_input');
    }
    out.reviewMode = input.reviewMode;
  }
  if (input.allowMemberRequests !== undefined) {
    if (typeof input.allowMemberRequests !== 'boolean') {
      throw new TeamError('allowMemberRequests 必须是布尔值', 'invalid_input');
    }
    out.allowMemberRequests = input.allowMemberRequests;
  }
  for (const key of ['maxConcurrentWorkers', 'maxConcurrentReviews', 'maxConcurrentWritesPerRepo']) {
    if (input[key] !== undefined) {
      if (!Number.isInteger(input[key]) || input[key] < 1) {
        throw new TeamError(`${key} 必须是正整数`, 'invalid_input');
      }
      out[key] = input[key];
    }
  }
  return out;
}

function buildChecker({ option, fn, keyOf, wildcard = false }) {
  if (typeof fn === 'function') return fn;
  const set = new Set((option || []).map(keyOf));
  if (wildcard) set.add('*');
  return (scope) => set.has(keyOf(scope));
}

/**
 * 群级团队的创建、角色与撤权服务。Owner 身份由可信入口传入，服务端不信任模型或客户端自报字段。
 * 每次读写都绑定 tenant/chat 或 teamId，跨群角色与回复目标互不继承。
 */
export class TeamService {
  constructor({
    db,
    deployment = {},
    now = () => Date.now(),
    proposalTtlMs = 10 * 60 * 1000,
    heartbeatTtlMs = 90 * 1000,
  } = {}) {
    if (!db) throw new TeamError('TeamService 需要数据库连接', 'invalid_config');
    this.db = db;
    this.now = now;
    this.joinedBots = deployment.joinedBots;
    this.userIdentity = deployment.userIdentity ?? ((id) => id);
    this.proposalTtlMs = proposalTtlMs;
    this.heartbeatTtlMs = heartbeatTtlMs;
    this.userAllowed = buildChecker({
      option: deployment.allowedUsers,
      fn: deployment.isUserAllowed,
      keyOf: (value) => typeof value === 'string'
        ? value
        : `${value?.tenantId ?? ''}:${value?.userId ?? ''}`,
    });
    this.chatAllowed = buildChecker({
      option: deployment.allowedChats,
      fn: deployment.isChatAllowed,
      keyOf: (value) => typeof value === 'string'
        ? value
        : `${value?.tenantId ?? ''}:${value?.chatId ?? ''}`,
      wildcard: true,
    });
    this.botAllowed = buildChecker({
      option: deployment.allowedBotIds,
      fn: deployment.isBotAllowed,
      keyOf: (value) => String(value),
      wildcard: true,
    });
  }

  _isUserAllowed(tenantId, userId) {
    return this.userAllowed({ tenantId, userId });
  }

  _isChatAllowed(tenantId, chatId) {
    return this.chatAllowed({ tenantId, chatId });
  }

  _isBotAllowed(botId) {
    return this.botAllowed(botId);
  }

  _assertScope(scope) {
    const tenantId = nonEmpty(scope?.tenantId, 'tenantId');
    const chatId = nonEmpty(scope?.chatId, 'chatId');
    if (!this._isChatAllowed(tenantId, chatId)) {
      throw new TeamError('该群未获准启用协作', 'scope_not_allowed');
    }
    return { tenantId, chatId };
  }

  _assertUserActor(actor, tenantId) {
    const userId = nonEmpty(actor?.userId, 'actor.userId');
    if (actor?.userType !== 'user') {
      throw new TeamError('只有真人才可执行管理操作', 'human_only');
    }
    if (!this._isUserAllowed(tenantId, userId)) {
      throw new TeamError('该用户未获准使用协作', 'user_not_allowed');
    }
    return this.userIdentity(userId);
  }

  async _assertUsableBot(botId, { joinedBotIds } = {}) {
    const bot = await this.db.get('SELECT * FROM bots WHERE bot_id = ?', [botId]);
    if (!bot) throw new TeamError(`Bot 不存在：${botId}`, 'bot_not_found');
    if (bot.status !== 'active') throw new TeamError(`Bot 不可用：${botId}`, 'bot_disabled');
    if (!this._isBotAllowed(botId)) throw new TeamError(`Bot 未获准参与协作：${botId}`, 'bot_not_allowed');
    if (joinedBotIds && !joinedBotIds.has(botId)) {
      throw new TeamError(`Bot 不在当前群内：${botId}`, 'bot_not_in_chat');
    }
    return bot;
  }

  _validateRolesConfig({ managerBotId, workerBotIds, reviewerBotIds, joinedBotIds }) {
    const manager = nonEmpty(managerBotId, 'managerBotId');
    const workers = uniqueIds(workerBotIds, 'workerBotIds');
    const reviewers = uniqueIds(reviewerBotIds, 'reviewerBotIds');
    if (joinedBotIds) {
      for (const botId of new Set([manager, ...workers, ...reviewers])) {
        if (!joinedBotIds.has(botId)) {
          throw new TeamError(`Bot 不在当前群内：${botId}`, 'bot_not_in_chat');
        }
      }
    }
    return { manager, workers, reviewers };
  }

  async _validateBots({ manager, workers, reviewers, managerBotId, workerBotIds, reviewerBotIds, joinedBotIds }) {
    const all = [manager ?? managerBotId, ...(workers ?? workerBotIds ?? []), ...(reviewers ?? reviewerBotIds ?? [])];
    for (const botId of new Set(all)) {
      await this._assertUsableBot(botId, { joinedBotIds });
    }
  }

  _rolesConfig(workerBotIds, reviewerBotIds) {
    const rows = [];
    for (const botId of uniqueIds(workerBotIds, 'workerBotIds')) rows.push({ botId, role: 'worker' });
    for (const botId of uniqueIds(reviewerBotIds, 'reviewerBotIds')) rows.push({ botId, role: 'reviewer' });
    return rows;
  }

  async _rolesOf(teamId) {
    const rows = await this.db.all(
      'SELECT bot_id, role FROM team_bot_roles WHERE team_id = ? ORDER BY role, bot_id',
      [teamId],
    );
    return {
      workers: rows.filter((row) => row.role === 'worker').map((row) => row.bot_id),
      reviewers: rows.filter((row) => row.role === 'reviewer').map((row) => row.bot_id),
    };
  }

  async _teamView(teamId, existing) {
    const team = existing ?? await this.db.get('SELECT * FROM teams WHERE team_id = ?', [teamId]);
    if (!team) throw new TeamError('团队不存在', 'team_not_found');
    const { workers, reviewers } = await this._rolesOf(teamId);
    return {
      teamId: team.team_id,
      tenantId: team.tenant_id,
      chatId: team.chat_id,
      ownerUserId: team.owner_user_id,
      managerBotId: team.manager_bot_id,
      workerBotIds: workers,
      reviewerBotIds: reviewers,
      policy: { ...DEFAULT_POLICY, ...JSON.parse(team.policy_json) },
      configVersion: team.config_version,
      managementGeneration: team.management_generation,
      status: team.status,
      createdAt: team.created_at,
      updatedAt: team.updated_at,
    };
  }

  async _ownedTeam(teamId, scope, actor) {
    const trusted = this._assertScope(scope);
    const team = await this.db.get('SELECT * FROM teams WHERE team_id = ?', [teamId]);
    if (!team || team.tenant_id !== trusted.tenantId || team.chat_id !== trusted.chatId) {
      throw new TeamError('团队不存在', 'team_not_found');
    }
    const userId = this._assertUserActor(actor, team.tenant_id);
    if (userId !== team.owner_user_id) throw new TeamError('只有团队 Owner 可管理', 'owner_only');
    return team;
  }

  // ---- Bot 与能力 ----

  async registerBot({ botId, appId, profile, runtime, displayName, maxConcurrency = 1 } = {}) {
    const idValue = nonEmpty(botId, 'botId');
    const app = nonEmpty(appId, 'appId');
    const profileValue = nonEmpty(profile, 'profile');
    const runtimeValue = nonEmpty(runtime, 'runtime');
    const name = nonEmpty(displayName, 'displayName');
    if (!Number.isInteger(maxConcurrency) || maxConcurrency < 1) {
      throw new TeamError('maxConcurrency 必须是正整数', 'invalid_input');
    }
    const at = this.now();
    try {
      await this.db.run(
        `INSERT INTO bots (
          bot_id, app_id, profile, runtime, display_name, status,
          max_concurrency, heartbeat_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'active', ?, NULL, ?, ?)
        ON CONFLICT(bot_id) DO UPDATE SET
          app_id = excluded.app_id,
          profile = excluded.profile,
          runtime = excluded.runtime,
          display_name = excluded.display_name,
          max_concurrency = excluded.max_concurrency,
          updated_at = excluded.updated_at`,
        [idValue, app, profileValue, runtimeValue, name, maxConcurrency, at, at],
      );
    } catch (err) {
      if (/UNIQUE constraint failed: bots\.app_id/i.test(err.message)) {
        throw new TeamError('该应用已绑定其他 Bot', 'app_already_bound');
      }
      throw err;
    }
    return this.getBot(idValue);
  }

  async setBotStatus(botId, status) {
    const idValue = nonEmpty(botId, 'botId');
    if (!['active', 'disabled'].includes(status)) {
      throw new TeamError('Bot 状态只能为 active 或 disabled', 'invalid_input');
    }
    const result = await this.db.run(
      'UPDATE bots SET status = ?, updated_at = ? WHERE bot_id = ?',
      [status, this.now(), idValue],
    );
    if (result.changes !== 1) throw new TeamError('Bot 不存在', 'bot_not_found');
    return this.getBot(idValue);
  }

  async heartbeat(botId, at = this.now()) {
    const idValue = nonEmpty(botId, 'botId');
    const result = await this.db.run(
      'UPDATE bots SET heartbeat_at = ?, updated_at = ? WHERE bot_id = ?',
      [at, at, idValue],
    );
    if (result.changes !== 1) throw new TeamError('Bot 不存在', 'bot_not_found');
  }

  async setCapability({
    botId, capability, source = 'runtime', enabled = true, verifiedAt,
  } = {}) {
    const idValue = nonEmpty(botId, 'botId');
    const name = nonEmpty(capability, 'capability');
    if (!CAPABILITY_SOURCES.has(source)) {
      throw new TeamError('能力来源只能为 runtime、plugin 或 label', 'invalid_input');
    }
    if (typeof enabled !== 'boolean') throw new TeamError('enabled 必须是布尔值', 'invalid_input');
    const at = this.now();
    const verified = source === 'label'
      ? null
      : (verifiedAt === undefined ? at : verifiedAt);
    const bot = await this.db.get('SELECT bot_id FROM bots WHERE bot_id = ?', [idValue]);
    if (!bot) throw new TeamError('Bot 不存在', 'bot_not_found');
    await this.db.run(
      `INSERT INTO bot_capabilities (
        bot_id, capability, source, enabled, verified_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(bot_id, capability) DO UPDATE SET
        source = excluded.source,
        enabled = excluded.enabled,
        verified_at = excluded.verified_at,
        updated_at = excluded.updated_at`,
      [idValue, name, source, enabled ? 1 : 0, verified, at],
    );
    return this.getBot(idValue);
  }

  async removeCapability(botId, capability) {
    await this.db.run(
      'DELETE FROM bot_capabilities WHERE bot_id = ? AND capability = ?',
      [nonEmpty(botId, 'botId'), nonEmpty(capability, 'capability')],
    );
  }

  async availableCapabilities(botId) {
    const rows = await this.db.all(
      `SELECT capability FROM bot_capabilities
       WHERE bot_id = ? AND enabled = 1 AND verified_at IS NOT NULL
         AND source IN ('runtime', 'plugin')
       ORDER BY capability`,
      [botId],
    );
    return rows.map((row) => row.capability);
  }

  async getBot(botId) {
    const bot = await this.db.get('SELECT * FROM bots WHERE bot_id = ?', [botId]);
    if (!bot) throw new TeamError('Bot 不存在', 'bot_not_found');
    const capabilities = await this.db.all(
      'SELECT capability, source, enabled, verified_at FROM bot_capabilities WHERE bot_id = ? ORDER BY capability',
      [botId],
    );
    return {
      botId: bot.bot_id,
      appId: bot.app_id,
      profile: bot.profile,
      runtime: bot.runtime,
      displayName: bot.display_name,
      status: bot.status,
      maxConcurrency: bot.max_concurrency,
      heartbeatAt: bot.heartbeat_at,
      capabilities: capabilities.map((item) => ({
        capability: item.capability,
        source: item.source,
        enabled: Boolean(item.enabled),
        verifiedAt: item.verified_at,
      })),
      availableCapabilities: capabilities
        .filter((item) => item.enabled && item.verified_at !== null && item.source !== 'label')
        .map((item) => item.capability),
    };
  }

  async listCandidates({ scope, actor, joinedBotIds = [] } = {}) {
    const { tenantId } = this._assertScope(scope);
    this._assertUserActor(actor, tenantId);
    const joined = new Set(uniqueIds(joinedBotIds, 'joinedBotIds'));
    const bots = await this.db.all('SELECT * FROM bots WHERE status = ? ORDER BY bot_id', ['active']);
    const candidates = [];
    for (const bot of bots) {
      if (!joined.has(bot.bot_id)) continue;
      if (!this._isBotAllowed(bot.bot_id)) continue;
      const capabilities = await this.availableCapabilities(bot.bot_id);
      const online = Number.isFinite(bot.heartbeat_at) &&
        this.now() - bot.heartbeat_at <= this.heartbeatTtlMs;
      candidates.push({
        botId: bot.bot_id,
        displayName: bot.display_name,
        profile: bot.profile,
        runtime: bot.runtime,
        status: bot.status,
        online,
        capabilities,
      });
    }
    return candidates;
  }

  // ---- 团队创建确认 ----

  async proposeTeam({ scope, actor, managerBotId, workerBotIds = [], reviewerBotIds = [], policy, joinedBotIds = [] } = {}) {
    const { tenantId, chatId } = this._assertScope(scope);
    const ownerUserId = this._assertUserActor(actor, tenantId);
    const joined = this.joinedBots ? await this.joinedBots(chatId) : new Set(uniqueIds(joinedBotIds, 'joinedBotIds'));
    if (joined.size === 0) throw new TeamError('创建团队需要当前群内已验证的 Bot 列表', 'joined_bots_required');
    const roles = this._validateRolesConfig({
      managerBotId, workerBotIds, reviewerBotIds, joinedBotIds: joined,
    });
    await this._validateBots({ ...roles, joinedBotIds: joined });
    const normalizedPolicy = normalizePolicy(policy);
    const existing = await this.db.get(
      'SELECT team_id FROM teams WHERE tenant_id = ? AND chat_id = ?',
      [tenantId, chatId],
    );
    if (existing) throw new TeamError('该群已有协作团队', 'team_exists');

    const proposalId = id('team_prop');
    const token = randomBytes(24).toString('base64url');
    const at = this.now();
    const expiresAt = at + this.proposalTtlMs;
    const payload = {
      managerBotId: roles.manager,
      workerBotIds: roles.workers,
      reviewerBotIds: roles.reviewers,
      policy: normalizedPolicy,
    };
    await this.db.run(
      `INSERT INTO team_proposals (
        proposal_id, tenant_id, chat_id, owner_user_id, token_hash,
        payload_json, status, expires_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      [proposalId, tenantId, chatId, ownerUserId, hashToken(token), JSON.stringify(payload), expiresAt, at],
    );
    return {
      proposalId,
      token,
      expiresAt,
      createdBy: ownerUserId,
      preview: {
        tenantId,
        chatId,
        ownerUserId,
        managerBotId: roles.manager,
        workerBotIds: roles.workers,
        reviewerBotIds: roles.reviewers,
        policy: normalizedPolicy,
      },
    };
  }

  async cancelProposal({ proposalId, actor } = {}) {
    const pid = nonEmpty(proposalId, 'proposalId');
    const proposal = await this.db.get("SELECT * FROM team_proposals WHERE proposal_id = ? AND token_hash <> 'task'", [pid]);
    if (!proposal) throw new TeamError('创建提案不存在', 'proposal_not_found');
    if (actor?.userType !== 'user' || this._assertUserActor(actor, proposal.tenant_id) !== proposal.owner_user_id) {
      throw new TeamError('只有原创建者可取消提案', 'proposal_owner_only');
    }
    await this.db.run(
      `UPDATE team_proposals SET status = 'cancelled'
       WHERE proposal_id = ? AND status = 'pending'`,
      [pid],
    );
    return { proposalId: pid, status: 'cancelled' };
  }

  async confirmProposal({ proposalId, token, actor, joinedBotIds, chatId } = {}) {
    const pid = nonEmpty(proposalId, 'proposalId');
    const proposal = await this.db.get("SELECT * FROM team_proposals WHERE proposal_id = ? AND token_hash <> 'task'", [pid]);
    if (!proposal) throw new TeamError('创建提案不存在', 'proposal_not_found');
    if (chatId !== undefined && proposal.chat_id !== chatId) throw new TeamError('提案不属于当前群', 'proposal_not_found');
    if (actor?.userType !== 'user' || this.userIdentity(actor.userId) !== proposal.owner_user_id) {
      throw new TeamError('只有原创建者本人可确认创建团队', 'proposal_owner_only');
    }
    this._assertUserActor(actor, proposal.tenant_id);
    if (!sameTokenHash(token, proposal.token_hash)) {
      throw new TeamError('创建确认凭据无效', 'invalid_token');
    }
    if (proposal.status !== 'pending') {
      throw new TeamError('创建提案已处理', 'proposal_not_pending');
    }
    const at = this.now();
    if (proposal.expires_at <= at) {
      throw new TeamError('创建确认已过期', 'proposal_expired');
    }
    const scope = { tenantId: proposal.tenant_id, chatId: proposal.chat_id };
    this._assertScope(scope);

    const payload = JSON.parse(proposal.payload_json);
    const joined = this.joinedBots ? await this.joinedBots(scope.chatId)
      : joinedBotIds === undefined ? null : new Set(uniqueIds(joinedBotIds, 'joinedBotIds'));
    const roles = this._validateRolesConfig({
      managerBotId: payload.managerBotId,
      workerBotIds: payload.workerBotIds,
      reviewerBotIds: payload.reviewerBotIds,
      joinedBotIds: joined,
    });
    await this._validateBots({ ...roles, joinedBotIds: joined });
    const policy = normalizePolicy(payload.policy);
    const teamId = id('team');
    const operations = [
      {
        method: 'assertChange',
        sql: `UPDATE team_proposals SET status = 'confirmed', confirmed_at = ?
              WHERE proposal_id = ? AND status = 'pending' AND expires_at > ?`,
        params: [at, pid, at],
        message: '创建提案已处理或已过期',
      },
      {
        method: 'run',
        sql: `INSERT INTO teams (
          team_id, tenant_id, chat_id, owner_user_id, manager_bot_id,
          policy_json, config_version, management_generation, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 1, 1, 'active', ?, ?)`,
        params: [
          teamId, proposal.tenant_id, proposal.chat_id, proposal.owner_user_id,
          roles.manager, JSON.stringify(policy), at, at,
        ],
      },
      ...this._rolesConfig(roles.workers, roles.reviewers).map((row) => ({
        method: 'run',
        sql: 'INSERT INTO team_bot_roles (team_id, bot_id, role, created_at) VALUES (?, ?, ?, ?)',
        params: [teamId, row.botId, row.role, at],
      })),
    ];
    try {
      await this.db.transaction(operations);
    } catch (err) {
      if (/UNIQUE constraint failed: teams\.tenant_id, teams\.chat_id/i.test(err.message)) {
        throw new TeamError('该群已有协作团队', 'team_exists');
      }
      if (/创建提案已处理或已过期/.test(err.message)) {
        throw new TeamError('创建提案已处理或已过期', 'proposal_not_pending');
      }
      throw err;
    }
    return this._teamView(teamId);
  }

  // ---- 读取与跨群隔离 ----

  async requireOwner({ teamId, scope, actor } = {}) {
    const team = await this._ownedTeam(teamId, scope, actor);
    return this._teamView(teamId, team);
  }

  async requireDispatcher({ teamId, scope, actor } = {}) {
    const trusted = this._assertScope(scope);
    const team = await this.db.get('SELECT * FROM teams WHERE team_id = ?', [teamId]);
    if (!team || team.tenant_id !== trusted.tenantId || team.chat_id !== trusted.chatId) {
      throw new TeamError('团队不存在', 'team_not_found');
    }
    if (actor?.userType === 'user') {
      const userId = this._assertUserActor(actor, team.tenant_id);
      if (userId !== team.owner_user_id) throw new TeamError('只有团队 Owner 或 Manager 可派单', 'owner_or_manager_only');
      return this._teamView(teamId, team);
    }
    if (actor?.userType === 'bot' || actor?.botId) {
      const botId = nonEmpty(actor.botId, 'actor.botId');
      if (botId !== team.manager_bot_id) throw new TeamError('只有当前 Manager 可派单', 'manager_only');
      await this._assertUsableBot(botId);
      return this._teamView(teamId, team);
    }
    throw new TeamError('无权限执行该操作', 'actor_forbidden');
  }

  async getTeamView(teamId, scope) {
    const trusted = this._assertScope(scope);
    const team = await this.db.get('SELECT * FROM teams WHERE team_id = ?', [teamId]);
    if (!team || team.tenant_id !== trusted.tenantId || team.chat_id !== trusted.chatId) {
      throw new TeamError('团队不存在', 'team_not_found');
    }
    return this._teamView(teamId, team);
  }

  async getBotTeamContext(teamId, botId) {
    const team = await this.db.get('SELECT * FROM teams WHERE team_id = ?', [teamId]);
    if (!team) throw new TeamError('团队不存在', 'team_not_found');
    const bot = await this.db.get('SELECT bot_id, status FROM bots WHERE bot_id = ?', [botId]);
    if (!bot) throw new TeamError('Bot 不存在', 'bot_not_found');
    if (bot.status !== 'active') throw new TeamError('Bot 已停用', 'bot_disabled');
    if (!this._isBotAllowed(botId)) throw new TeamError('Bot 未获准参与协作', 'bot_not_allowed');
    const roles = await this.db.all(
      'SELECT role FROM team_bot_roles WHERE team_id = ? AND bot_id = ?',
      [teamId, botId],
    );
    const roleSet = new Set(roles.map((row) => row.role));
    const membership = {
      manager: team.manager_bot_id === botId,
      worker: roleSet.has('worker'),
      reviewer: roleSet.has('reviewer'),
    };
    if (!membership.manager && !membership.worker && !membership.reviewer) {
      throw new TeamError('Bot 不属于该团队', 'not_team_member');
    }
    return {
      teamId: team.team_id,
      tenantId: team.tenant_id,
      chatId: team.chat_id,
      status: team.status,
      roles: membership,
      managementGeneration: team.management_generation,
      replyTarget: { tenantId: team.tenant_id, chatId: team.chat_id },
    };
  }

  // ---- Owner 管理操作 ----

  async setIntakeMode({ teamId, scope, actor, mode }) {
    const team = await this._ownedTeam(teamId, scope, actor);
    const current = JSON.parse(team.policy_json);
    const policy = normalizePolicy({ intakeMode: mode }, current);
    if (mode === (current.intakeMode || 'smart')) return;
    const result = await this.db.run(`UPDATE teams SET policy_json=?, config_version=config_version+1,
      updated_at=? WHERE team_id=? AND config_version=?`,
    [JSON.stringify(policy), this.now(), teamId, team.config_version]);
    if (!result.changes) throw new TeamError('团队配置已变化，请刷新重试', 'config_conflict');
  }

  async replaceTeamConfig({
    teamId, scope, actor, managerBotId, workerBotIds = [], reviewerBotIds = [], policy,
  } = {}) {
    const team = await this._ownedTeam(teamId, scope, actor);
    const roles = this._validateRolesConfig({ managerBotId, workerBotIds, reviewerBotIds });
    await this._validateBots({ ...roles, joinedBotIds: await this.joinedBots?.(scope.chatId) });
    const normalizedPolicy = normalizePolicy(policy, JSON.parse(team.policy_json));
    const managerChanged = roles.manager !== team.manager_bot_id;
    const at = this.now();
    const operations = [
      {
        method: 'assertChange',
        sql: `UPDATE teams SET
                manager_bot_id = ?,
                policy_json = ?,
                config_version = config_version + 1,
                management_generation = management_generation + ?,
                updated_at = ?
              WHERE team_id = ? AND config_version = ?`,
        params: [
          roles.manager, JSON.stringify(normalizedPolicy), managerChanged ? 1 : 0,
          at, teamId, team.config_version,
        ],
        message: '团队配置已变化，请刷新后重试',
      },
      {
        method: 'run',
        sql: 'DELETE FROM team_bot_roles WHERE team_id = ?',
        params: [teamId],
      },
      ...this._rolesConfig(roles.workers, roles.reviewers).map((row) => ({
        method: 'run',
        sql: 'INSERT INTO team_bot_roles (team_id, bot_id, role, created_at) VALUES (?, ?, ?, ?)',
        params: [teamId, row.botId, row.role, at],
      })),
    ];
    operations.push(...this._revokeReviewOps(teamId, at));
    try {
      await this.db.transaction(operations);
    } catch (err) {
      if (/团队配置已变化/.test(err.message)) {
        throw new TeamError('团队配置已变化，请刷新后重试', 'config_conflict');
      }
      throw err;
    }
    return this._teamView(teamId);
  }

  async setTeamManager({ teamId, scope, actor, managerBotId } = {}) {
    const view = await this.getTeamView(teamId, scope);
    await this._ownedTeam(teamId, scope, actor);
    return this.replaceTeamConfig({
      teamId,
      scope,
      actor,
      managerBotId,
      workerBotIds: view.workerBotIds,
      reviewerBotIds: view.reviewerBotIds,
      policy: view.policy,
    });
  }

  async updateTeamRoles({
    teamId, scope, actor,
    addWorkers = [], removeWorkers = [],
    addReviewers = [], removeReviewers = [],
  } = {}) {
    const team = await this._ownedTeam(teamId, scope, actor);
    const addW = uniqueIds(addWorkers, 'addWorkers');
    const removeW = uniqueIds(removeWorkers, 'removeWorkers');
    const addR = uniqueIds(addReviewers, 'addReviewers');
    const removeR = uniqueIds(removeReviewers, 'removeReviewers');
    const joinedBotIds = await this.joinedBots?.(scope.chatId);
    for (const botId of new Set([...addW, ...addR])) await this._assertUsableBot(botId, { joinedBotIds });
    const at = this.now();
    const operations = [{
      method: 'assertChange',
      sql: `UPDATE teams SET config_version = config_version + 1, updated_at = ?
            WHERE team_id = ? AND config_version = ?`,
      params: [at, teamId, team.config_version],
      message: '团队配置已变化，请刷新后重试',
    }];
    for (const botId of removeW) {
      operations.push({
        method: 'run',
        sql: "DELETE FROM team_bot_roles WHERE team_id = ? AND bot_id = ? AND role = 'worker'",
        params: [teamId, botId],
      });
    }
    for (const botId of removeR) {
      operations.push({
        method: 'run',
        sql: "DELETE FROM team_bot_roles WHERE team_id = ? AND bot_id = ? AND role = 'reviewer'",
        params: [teamId, botId],
      });
    }
    for (const botId of addW) {
      operations.push({
        method: 'run',
        sql: "INSERT OR IGNORE INTO team_bot_roles (team_id, bot_id, role, created_at) VALUES (?, ?, 'worker', ?)",
        params: [teamId, botId, at],
      });
    }
    for (const botId of addR) {
      operations.push({
        method: 'run',
        sql: "INSERT OR IGNORE INTO team_bot_roles (team_id, bot_id, role, created_at) VALUES (?, ?, 'reviewer', ?)",
        params: [teamId, botId, at],
      });
    }
    operations.push(...this._revokeReviewOps(teamId, at));
    try {
      await this.db.transaction(operations);
    } catch (err) {
      if (/团队配置已变化/.test(err.message)) {
        throw new TeamError('团队配置已变化，请刷新后重试', 'config_conflict');
      }
      throw err;
    }
    return this._teamView(teamId);
  }

  _revokeReviewOps(teamId, at) {
    const failed = `SELECT attempt_id FROM review_assignments WHERE team_id = ? AND status = 'failed'`;
    return [
      `UPDATE review_assignments SET status = 'failed', updated_at = ? WHERE team_id = ? AND status = 'pending'
       AND NOT EXISTS (SELECT 1 FROM team_bot_roles r WHERE r.team_id = review_assignments.team_id
                       AND r.bot_id = review_assignments.reviewer_bot_id AND r.role = 'reviewer')`,
      `UPDATE jobs SET status = 'cancelled', updated_at = ? WHERE job_type = 'reviewer'
       AND status = 'pending' AND attempt_id IN (${failed})`,
      `UPDATE attempts SET status = 'blocked', updated_at = ? WHERE status = 'reviewing' AND attempt_id IN (${failed})`,
      `UPDATE work_items SET status = 'BLOCKED', blocked_reason = 'reviewer_unavailable',
       status_version = status_version + 1, updated_at = ? WHERE status = 'REVIEWING' AND EXISTS (
         SELECT 1 FROM attempts a WHERE a.work_item_id = work_items.work_item_id
         AND a.attempt_number = work_items.current_attempt AND a.attempt_id IN (${failed}))`,
      `UPDATE projects SET status = 'BLOCKED', blocked_reason = 'reviewer_unavailable',
       status_version = status_version + 1, updated_at = ? WHERE status IN ('RUNNING','REVIEWING') AND project_id IN (
         SELECT project_id FROM work_items WHERE team_id = ? AND status = 'BLOCKED' AND blocked_reason = 'reviewer_unavailable')`,
    ].map((sql) => ({ method: 'run', sql, params: [at, teamId] }));
  }

  async revokeBot({ teamId, scope, actor, botId } = {}) {
    const team = await this._ownedTeam(teamId, scope, actor);
    const target = nonEmpty(botId, 'botId');
    if (target === team.manager_bot_id) {
      throw new TeamError('移除 Manager 前须先切换 Manager', 'manager_required');
    }
    const at = this.now();
    await this.db.transaction([
      {
        method: 'assertChange',
        sql: `UPDATE teams SET config_version = config_version + 1, updated_at = ?
              WHERE team_id = ? AND config_version = ?`,
        params: [at, teamId, team.config_version],
        message: '团队配置已变化，请刷新后重试',
      },
      {
        method: 'run',
        sql: 'DELETE FROM team_bot_roles WHERE team_id = ? AND bot_id = ?',
        params: [teamId, target],
      },
      ...this._revokeReviewOps(teamId, at),
    ]);
    return this._teamView(teamId);
  }

  async setTeamStatus({ teamId, scope, actor, status } = {}) {
    if (!TEAM_STATUSES.includes(status)) {
      throw new TeamError('团队状态无效', 'invalid_input');
    }
    const team = await this._ownedTeam(teamId, scope, actor);
    const at = this.now();
    await this.db.transaction([
      {
        method: 'assertChange',
        sql: `UPDATE teams SET status = ?, config_version = config_version + 1, updated_at = ?
              WHERE team_id = ? AND config_version = ?`,
        params: [status, at, teamId, team.config_version],
        message: '团队配置已变化，请刷新后重试',
      },
    ]);
    return this._teamView(teamId);
  }
}
