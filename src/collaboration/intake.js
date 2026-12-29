import { createHash } from 'node:crypto';
import { assessIntent, assignments, classifyIntent, discussionOnly, isProgressQuery, proposalCard } from './intent.js';
import { buildScope, buildSendOpts } from '../routing.js';
import { PLANNING_LEASE_MS, progressCard, threadProgress } from './progress.js';

const TTL = 30 * 60_000;
const toast = (content, type = 'error') => ({ toast: { type, content } });
const taskKey = (...parts) => `task_${createHash('sha256').update(JSON.stringify(parts)).digest('hex')}`;

// 和建队提案共用持久化、过期时间与状态；task_ 命名空间不接受建队 token。
export function createTaskIntake({ service, channel, enqueueSolo, log }) {
  const { db, localBotId, teams, scopeForChat } = service;
  async function membersFor(team) {
    const ids = [...new Set([team.managerBotId, ...team.workerBotIds, ...team.reviewerBotIds])];
    const rows = await db.all(`SELECT bot_id,display_name FROM bots WHERE bot_id IN (${ids.map(() => '?')})`, ids);
    return ids.map(id => ({ id, name: rows.find(r => r.bot_id === id)?.display_name || id,
      manager: id === team.managerBotId, worker: team.workerBotIds.includes(id), reviewer: team.reviewerBotIds.includes(id) }));
  }

  async function authorize(team, senderId) {
    if (!team || team.status !== 'active' || team.managerBotId !== localBotId) throw new Error('请向本群当前 Manager 发起协作');
    await teams.requireOwner({ teamId: team.teamId, scope: scopeForChat(team.chatId), actor: { userId: senderId, userType: 'user' } });
  }

  async function update(task, state) {
    if (!task.cardId) return;
    try { await channel.updateCard(task.cardId, proposalCard(task, state)); }
    catch { log.warn('更新协作提案卡片失败'); }
  }

  async function report(task, state) {
    if (task.live) {
      // 已取消或已经建项时，迟到的规划结果不能覆盖实际状态。
      const result = await db.run(`UPDATE team_proposals SET payload_json=json_set(json_remove(payload_json,'$.live.planningUntil'),'$.live.notice',?)
        WHERE proposal_id=? AND status='confirmed' AND json_extract(payload_json,'$.projectId') IS NULL
        AND json_extract(payload_json,'$.live.planningUntil')>?`, [state, task.id, Date.now()]);
      await service.progress.refresh(task.id);
      return Boolean(result.changes);
    }
    if (task.cardId) {
      try { await channel.updateCard(task.cardId, proposalCard(task, state)); return; }
      catch { log.warn('协作状态改为话题回复'); }
    }
    await channel.send(task.chatId, { markdown: state }, { replyTo: task.messageId, replyInThread: true });
  }

  async function offer(task, intent = 'refresh', ctx) {
    const now = Date.now();
    // 判定前占位，重复投递不重复推理，判定期间允许在本话题取消。
    const { changes } = await db.run(`INSERT OR IGNORE INTO team_proposals
      (proposal_id,tenant_id,chat_id,owner_user_id,token_hash,payload_json,expires_at,created_at)
      VALUES (?,?,?,?,'task',?,?,?)`, [task.id, task.tenantId, task.chatId, task.owner, JSON.stringify(task), now + TTL, now]);
    if (!changes) return true;
    if (intent === 'assess' || intent === 'suggest') {
      const result = await assessIntent(service, task.requirement, task.id, log);
      if (result.intent !== 'suggest' && task.sources.length === 1) {
        const released = await db.run(`UPDATE team_proposals SET status='cancelled',payload_json='{}'
          WHERE proposal_id=? AND status='pending'`, [task.id]);
        if (released.changes && result.intent === 'clarify') ctx.needsClarification = true;
        return !released.changes;
      }
      // 更新已有提案时不能因判定不可用而清除上次的待澄清问题。
      if (!result.unavailable) task.question = result.question;
      if (!await db.get(`SELECT 1 FROM team_proposals WHERE proposal_id=? AND status='pending'`, [task.id])) return true;
    }
    try {
      const sent = await channel.send(task.chatId, { card: proposalCard(task) }, { replyTo: task.messageId, replyInThread: true });
      task.cardId = typeof sent === 'string' ? sent : sent?.messageId || sent?.message_id || sent?.data?.message_id;
      if (!task.cardId) throw new Error('未取得确认卡 ID');
      const saved = await db.run(`UPDATE team_proposals SET payload_json=? WHERE proposal_id=? AND status='pending'`, [JSON.stringify(task), task.id]);
      if (!saved.changes) await update(task, '此提案已失效，未执行。');
      return true;
    } catch (err) {
      await cancel(task);
      throw err;
    }
  }

  async function cancel(task) {
    const result = await db.run(`UPDATE team_proposals SET status='cancelled' WHERE proposal_id=? AND status='pending'`, [task.id]);
    return result.changes === 1;
  }

  // 先用单条条件更新竞争唯一执行权，再调用模型；不把飞书请求或模型等待放进 SQLite 事务。
  async function claim(task, choice, callback = false) {
    const now = Date.now();
    if (task.cardId && choice === 'team') {
      task.live = { bot: localBotId, rev: 0, planningUntil: now + PLANNING_LEASE_MS };
      if (callback) task.live.recheckAt = now + 4000;
    }
    const result = await db.run(`UPDATE team_proposals SET status=?, confirmed_at=?,
      payload_json=json_patch(payload_json,?) WHERE proposal_id=? AND status='pending' AND expires_at>?
      AND json_extract(payload_json,'$.waiting') IS NULL
      AND EXISTS (SELECT 1 FROM teams WHERE team_id=? AND status='active' AND manager_bot_id=? AND config_version=?)`,
    ['confirmed', now, JSON.stringify({ choice, live: task.live }), task.id, now, task.teamId, localBotId, task.version]);
    return result.changes === 1;
  }

  async function checkOriginal(task) {
    for (const { messageId, text, botMention = task.botMention } of task.sources) {
      const msg = await channel.fetchMessage(messageId);
      if (msg?.messageId !== messageId || msg.senderId !== task.senderId || (msg.chatId && msg.chatId !== task.chatId) || typeof msg.content !== 'string') return false;
      let content = msg.content;
      for (const mention of msg.mentions || []) {
        if (mention.isBot && mention.name) content = content.replace(`@${mention.name}`, ' ');
      }
      const normalized = content.replace(/[ \t]+/g, ' ').trim();
      const original = text.replace(/[ \t]+/g, ' ').trim();
      // 消息回查可能丢失 mention 的 bot 标记；仅容许入站消息记录的本 Bot 提及位于首尾。
      if (normalized === original) continue;
      if (!botMention || !msg.mentions?.some(m => m.name === botMention && !m.openId)) return false;
      const tag = `@${botMention}`;
      if (!(normalized.startsWith(tag) && normalized.slice(tag.length).trimStart() === original) &&
          !(normalized.endsWith(tag) && normalized.slice(0, -tag.length).trimEnd() === original)) return false;
    }
    return true;
  }

  async function execute(task, choice) {
    let state;
    try {
      if (choice === 'cancel') return await update(task, '已关闭，未执行。');
      if (task.cardId && !await checkOriginal(task)) {
        return await report(task, '原需求已变更或无法核实，未执行。请重新发送完整需求。');
      }
      const team = await service.getTeamForChat(task.chatId);
      await authorize(team, task.senderId);
      if (team.configVersion !== task.version) return await refresh(task, team);
      if (choice === 'solo') {
        const msg = { chatType: 'group', senderType: 'user', senderId: task.senderId, chatId: task.chatId,
          messageId: task.messageId, rootId: task.rootId, threadId: task.threadId, content: task.requirement };
        enqueueSolo({ msg, scope: buildScope(msg, { isOwner: true }), chatId: msg.chatId, senderId: msg.senderId,
          text: msg.content, sendOpts: buildSendOpts(msg), isOwner: true, guest: false, noRelay: true });
        state = '仅由 Manager 处理，已加入单人队列。';
      } else {
        const { project } = await service.dispatch({ chatId: task.chatId, actorUserId: task.senderId,
          requirement: task.requirement, threadRootMessageId: task.messageId, intake: task });
        if (task.live) return service.progress.refresh(task.id);
        state = `已派单：${project.projectId}（${project.status}）`;
      }
    } catch (err) {
      log.warn('处理协作选择失败', { code: err.code });
      state = '未能完成协作请求，未转交其他会话。请先用 /collab status 核对状态。';
    }
    await report(task, state);
  }

  async function refresh(task, team) {
    if (await report(task, '团队配置已变化，旧分工失效。') === false) return;
    await offer({ ...task, live: undefined, id: taskKey(task.id, team.configVersion), version: team.configVersion,
      members: await membersFor(team), assigned: null, cardId: null });
  }

  async function decide(row, senderId, choice, cardId, callback = false) {
    if (!row || row.status !== 'pending' || row.expires_at <= Date.now()) return toast('提案已处理或过期');
    const task = JSON.parse(row.payload_json);
    if (!task.cardId || task.cardId !== cardId || task.senderId !== senderId || !['team', 'solo', 'cancel'].includes(choice)) {
      return toast('请由发起人在原卡片上操作');
    }
    const team = await service.getTeamForChat(task.chatId);
    await authorize(team, senderId);
    if (team.teamId !== task.teamId) return toast('原团队已失效');
    const failed = () => log.warn('协作提案状态通知失败');
    if (task.waiting && choice !== 'cancel') return toast('请在本话题回复「补充：…」，等新卡再确认。');
    if (team.configVersion !== task.version && choice !== 'cancel') {
      if (await cancel(task)) void refresh(task, team).catch(failed);
      return toast('团队已变化，请重新确认分工');
    }
    if (task.question && choice === 'team') {
      // 保持 pending 供原话题补充，但旧按钮和文字确认都不能再取得执行权。
      const waiting = await db.run(`UPDATE team_proposals SET payload_json=json_set(payload_json,'$.waiting',1)
        WHERE proposal_id=? AND status='pending' AND expires_at>? AND json_extract(payload_json,'$.waiting') IS NULL`,
      [task.id, Date.now()]);
      if (!waiting.changes) return toast('提案已处理或失效');
      void report(task, '尚未派单。请在本话题回复「补充：…」，收到新卡后再确认。').catch(failed);
      return toast('请先补充需求，尚未派单', 'success');
    }
    const won = choice === 'cancel' ? await cancel(task) : await claim(task, choice, callback);
    if (!won) return toast('提案已处理或失效');
    if (task.live) service.progress.trackPlanning(task.id);
    void execute(task, choice).catch(failed).finally(() => {
      if (task.live) service.progress.endPlanning(task.id);
    });
    const response = toast(choice === 'cancel' ? '已关闭' : '已收到选择，正在核对需求', 'success');
    if (task.live) response.card = { type: 'raw', data: progressCard(task) };
    return response;
  }

  async function control(row, evt) {
    const { choice, version, rev } = evt.action.value;
    const senderId = evt.operator?.openId;
    const task = JSON.parse(row?.payload_json || '{}');
    const { live, projectId } = task;
    const stale = () => toast('卡片状态已变化，请使用最新按钮');
    if (row?.status !== 'confirmed' || task.choice !== 'team' || !live || live.bot !== localBotId || live.notice ||
        task.senderId !== senderId || task.cardId !== evt.messageId || task.chatId !== evt.chatId ||
        live.rev !== rev || !Number.isSafeInteger(version)) return stale();
    const team = await service.getTeamForChat(task.chatId);
    await authorize(team, senderId);
    if (team.teamId !== task.teamId || team.ownerUserId !== row.owner_user_id) return stale();
    const project = projectId && await service.workflow.getProjectView(projectId, scopeForChat(task.chatId));
    if ((project?.statusVersion ?? 0) !== version || (project && project.teamId !== team.teamId)) return stale();
    const confirming = live.confirm === version;
    const allowed = confirming ? ['back', 'cancel'] : project ? ['details'] : [];
    if (!confirming && (!project || ['RUNNING','REVIEWING','PAUSED','BLOCKED'].includes(project.status))) allowed.push('ask');
    if (!confirming && ['RUNNING','REVIEWING'].includes(project?.status)) allowed.push('pause');
    if (!confirming && project?.status === 'PAUSED') allowed.push('resume');
    if (!allowed.includes(choice)) return stale();
    const cancelPlan = !project && choice === 'cancel';
    const patch = { rev: rev + 1, done: 0, confirm: choice === 'ask' ? version : null };
    if (choice === 'details') patch.details = !live.details;
    if (cancelPlan) Object.assign(patch, { planningUntil: null, cancelled: true, notice: '已取消规划，不会创建项目。' });
    // 与建项争用同一条提案；未建项的取消一旦生效，建项事务必须回滚。
    const won = await db.run(`UPDATE team_proposals SET status=?,payload_json=json_patch(payload_json,?)
      WHERE proposal_id=? AND status='confirmed' AND json_extract(payload_json,'$.live.rev')=?
      AND json_extract(payload_json,'$.live.notice') IS NULL AND json_extract(payload_json,'$.projectId') IS ?`,
    [cancelPlan ? 'cancelled' : 'confirmed', JSON.stringify({ live: patch }), task.id, rev, projectId ?? null]);
    if (!won.changes) return stale();
    if (cancelPlan) service.progress.endPlanning(task.id);
    try {
      if (project && ['pause', 'resume', 'cancel'].includes(choice)) {
        await service.manageProject({ chatId: task.chatId, actorUserId: senderId, projectId, action: choice, expectedVersion: version });
      }
      return toast(choice === 'ask' ? '请再次确认取消' : '已处理', 'success');
    } finally {
      void service.progress.refresh(task.id);
    }
  }

  async function action(evt) {
    const { id, choice } = evt.action.value;
    if (typeof id !== 'string' || !id.startsWith('task_') || !evt.messageId) return toast('无效的协作提案');
    const row = await db.get(`SELECT * FROM team_proposals WHERE proposal_id=? AND tenant_id=? AND chat_id=? AND token_hash='task'`,
      [id, scopeForChat(evt.chatId).tenantId, evt.chatId]);
    if (evt.action.value.cmd === 'collab_progress') return control(row, evt);
    return decide(row, evt.operator?.openId, choice, evt.messageId, true);
  }

  async function handle(ctx) {
    const { msg, text, senderId, chatId } = ctx;
    const team = await service.getTeamForChat(chatId);
    if (!team) return false;
    // 已建队的自然语言只允许正式协作，不能由普通模型自行降级到旧 Relay。
    ctx.noRelay = true;
    if (!ctx.isOwner || msg.senderType !== 'user' || !msg.messageId) return false;
    const members = await membersFor(team);
    const root = msg.rootId || msg.threadId || msg.messageId;
    const query = isProgressQuery(text);
    const progressRoot = msg.rootId || msg.threadId || msg.replyToMessageId || msg.messageId;
    if (query || (progressRoot !== msg.messageId && team.managerBotId === localBotId && team.status === 'active')) {
      await authorize(team, senderId);
      ctx.collabProgress = await threadProgress(service, team, progressRoot, members);
      if (query) {
        await channel.send(chatId, { markdown: ctx.collabProgress || '本话题未关联协作项目，请在原项目话题查看进度。' }, ctx.sendOpts);
        return true;
      }
    }
    const mode = team.policy.intakeMode || 'smart';
    let intent = classifyIntent(text, mode, members);
    const revise = /^(?:请|帮我|把需求|需求)?(?:改成|改为|修改|变更|补充|调整为|再加|加上|新增|去掉|换成)/.test(text);
    const stopPending = /先别执行|不要执行|暂不执行|取消协作|不要协作|不用协作|你自己处理/.test(text);
    const semantic = intent === 'assess';
    if (intent === 'ordinary' && !revise && !stopPending) return false;
    if ((semantic || intent === 'ordinary') && team.managerBotId !== localBotId) return false;
    if (semantic && (team.status !== 'active' || msg.resources?.length)) return false;
    await authorize(team, senderId);
    const id = taskKey(team.teamId, msg.messageId);
    if (await db.get('SELECT 1 FROM team_proposals WHERE proposal_id=?', [id])) return true;
    // 确认消息也要去重。哪怕本次没有唯一候选，之后的重投也不能确认另一条需求。
    if (intent === 'confirm' || intent === 'cancel') {
      const now = Date.now();
      const receipt = await db.run(`INSERT OR IGNORE INTO team_proposals
        (proposal_id,tenant_id,chat_id,owner_user_id,token_hash,payload_json,status,expires_at,created_at)
        VALUES (?,?,?,?,'task','{}','cancelled',?,?)`, [id, team.tenantId, chatId, team.ownerUserId, now, now]);
      if (!receipt.changes) return true;
    }
    const pending = await db.all(`SELECT * FROM team_proposals WHERE tenant_id=? AND chat_id=? AND status='pending'
      AND token_hash='task' AND expires_at>? AND json_extract(payload_json,'$.root')=? AND json_extract(payload_json,'$.senderId')=?`,
    [team.tenantId, chatId, Date.now(), root, senderId]);
    const say = markdown => channel.send(chatId, { markdown }, ctx.sendOpts);
    if (intent === 'confirm' || intent === 'cancel') {
      if (pending.length !== 1) {
        await say(pending.length ? '有多条提案，请在对应卡片操作。' : '本话题没有待确认的协作提案。');
      } else {
        const task = JSON.parse(pending[0].payload_json);
        if (!task.cardId) {
          const cancelled = intent === 'cancel' && await cancel(task);
          await say(cancelled ? '已关闭，未执行。' : '提案尚未就绪，请等待确认卡。');
          return true;
        }
        const result = await decide(pending[0], senderId, intent === 'confirm' ? 'team' : 'cancel', task.cardId);
        if (result.toast.type === 'error') await say(result.toast.content);
        else if (result.card) void service.progress.refresh(task.id);
      }
      return true;
    }
    const botMention = msg.mentions?.find(m => m.isBot)?.name;
    const sources = [{ messageId: msg.messageId, text, botMention }];
    let question;
    const answering = pending.length === 1 && JSON.parse(pending[0].payload_json).waiting;
    if ((revise || stopPending || answering) && pending.length) {
      if (pending.length !== 1) { await say('存在多个提案，请关闭旧提案后重发完整需求。'); return true; }
      const old = JSON.parse(pending[0].payload_json);
      if (!await cancel(old)) { await say('原提案状态已改变，请核对后重发。'); return true; }
      await update(old, '需求已更新，此卡片已失效。');
      if (discussionOnly(text)) return false;
      sources.unshift(...old.sources);
      question = old.question;
      intent = 'suggest';
    } else if (intent === 'ordinary' || (semantic && (root !== msg.messageId || ctx.collabProgress))) {
      // 优先处理已有提案的补充；其余话题续聊由原会话理解，不把片段当作独立需求。
      return false;
    }
    if (msg.resources?.length) { await say('团队派单当前只支持文字，请把附件中的必要内容补充为文字。未启动任务。'); return true; }
    if (!team.workerBotIds.some(w => team.reviewerBotIds.some(r => w !== r))) throw new Error('需要独立审查人');
    const requirement = sources.map(s => s.text).join('\n需求更新：');
    const assigned = assignments(requirement, members);
    return offer({ id, root, sources, assigned, question, messageId: msg.messageId, rootId: msg.rootId, threadId: msg.threadId,
      senderId, chatId, owner: team.ownerUserId, teamId: team.teamId, tenantId: team.tenantId,
      version: team.configVersion, members, requirement }, intent, ctx);
  }
  return { action, handle };
}
