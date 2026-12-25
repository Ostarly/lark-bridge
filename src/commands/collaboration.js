import { errorMessage } from '../log.js';

function parseCreateArgs(arg) {
  const out = {};
  const tokens = String(arg ?? '').trim().split(/\s+/).filter(Boolean);
  for (const token of tokens) {
    const index = token.indexOf('=');
    if (index <= 0) continue;
    const key = token.slice(0, index);
    const value = token.slice(index + 1);
    out[key] = value;
  }
  const list = (value) => (value ? value.split(',').map((item) => item.trim()).filter(Boolean) : []);
  return {
    managerBotId: out.manager || out.managerBotId || '',
    workerBotIds: list(out.workers || out.workerBotIds),
    reviewerBotIds: list(out.reviewers || out.reviewerBotIds),
    policy: out.reviewMode ? { reviewMode: out.reviewMode } : undefined,
  };
}

function helpText() {
  return [
    '协作命令：',
    '- `/collab mode [smart|cautious|proactive]` 查看或设置本群自然语言协作模式',
    '- `/collab status` 查看本群团队、最近项目与待对账分片',
    '- `/collab reconcile <outboxId> confirmed <messageId>` 确认已送达；确认未送达用 `not_found`',
    '- `/collab create manager=<bot> workers=<a,b> reviewers=<c,d>` 生成创建预览',
    '- `/collab confirm <proposalId> <token>` 由创建者本人确认',
    '- `/collab dispatch <需求>` 由 Manager 生成计划并派单',
    '- `/collab plan <JSON>` 直接落地经过校验的计划',
    '- `/collab recover <projectId>` 复用已核实成果，恢复异常中断的审查',
    '- `/collab pause|resume|cancel <projectId> [原因]` 管理项目',
  ].join('\n');
}

export async function handleCollaboration(ctx, arg, deps) {
  const { collaboration, reply, log } = deps;
  if (!collaboration) {
    await reply(ctx, '协作引擎未启用。');
    return true;
  }
  const text = String(arg ?? '').trim();
  if (!text || text === 'help') {
    await reply(ctx, helpText());
    return true;
  }
  const space = text.search(/\s/);
  const action = space === -1 ? text : text.slice(0, space);
  const rest = space === -1 ? '' : text.slice(space + 1).trim();
  try {
    if (action === 'mode') {
      const team = await collaboration.getTeamForChat(ctx.chatId);
      if (!team) throw new Error('本群尚未创建协作团队');
      const modes = new Map([['谨慎', 'cautious'], ['智能', 'smart'], ['主动', 'proactive']]);
      const mode = modes.get(rest) || rest || team.policy.intakeMode;
      if (rest) await collaboration.teams.setIntakeMode({
        teamId: team.teamId, scope: collaboration.scopeForChat(ctx.chatId),
        actor: { userType: 'user', userId: ctx.senderId }, mode,
      });
      await reply(ctx, `本群协作模式：${mode}`);
      return true;
    }
    if (action === 'status') {
      const team = await collaboration.getTeamForChat(ctx.chatId);
      if (!team) {
        await reply(ctx, '本群尚未创建协作团队。');
        return true;
      }
      const projects = await collaboration.listProjects(team.teamId, ctx.chatId);
      const lines = [
        `**本群协作团队**：${team.teamId}`,
        `Owner：${team.ownerUserId}｜Manager：${team.managerBotId}`,
        `Worker：${team.workerBotIds.join('、') || '无'}｜Reviewer：${team.reviewerBotIds.join('、') || '无'}`,
        `状态：${team.status}｜协作模式：${team.policy.intakeMode || 'smart'}｜策略：${team.policy.reviewMode}，执行并发 ${team.policy.maxConcurrentWorkers}，审查并发 ${team.policy.maxConcurrentReviews}`,
      ];
      if (projects.length) {
        lines.push('最近项目：');
        for (const project of projects) {
          lines.push(`- ${project.projectId}｜${project.status}｜${project.title}`);
        }
      } else {
        lines.push('最近没有项目。');
      }
      for (const row of await collaboration.listUnresolved(team.teamId, ctx.chatId)) {
        lines.push(`待对账：${row.outbox_id}｜${row.project_id} 第 ${row.chunk_index + 1} 片｜${row.status}`);
      }
      await reply(ctx, lines.join('\n'));
      return true;
    }
    if (action === 'reconcile') {
      const [outboxId, result, remoteMessageId] = rest.split(/\s+/);
      const updated = await collaboration.reconcileForChat({
        chatId: ctx.chatId, actorUserId: ctx.senderId, outboxId, result, remoteMessageId,
      });
      await reply(ctx, `投递 ${outboxId} 已更新为 ${updated.status}`);
      return true;
    }
    if (action === 'create') {
      const parsed = parseCreateArgs(rest);
      if (!parsed.managerBotId) {
        await reply(ctx, '用法：`/collab create manager=<bot> workers=<a,b> reviewers=<c,d>`');
        return true;
      }
      const proposal = await collaboration.proposeForChat({
        chatId: ctx.chatId,
        actorUserId: ctx.senderId,
        ...parsed,
      });
      await reply(ctx, [
        '**协作团队创建预览**',
        `创建者：${proposal.preview.ownerUserId}`,
        `Manager：${proposal.preview.managerBotId}`,
        `Worker：${proposal.preview.workerBotIds.join('、') || '无'}`,
        `Reviewer：${proposal.preview.reviewerBotIds.join('、') || '无'}`,
        `确认命令：\`/collab confirm ${proposal.proposalId} ${proposal.token}\``,
      ].join('\n'));
      return true;
    }
    if (action === 'confirm') {
      const [proposalId, token] = rest.split(/\s+/);
      if (!proposalId || !token) {
        await reply(ctx, '用法：`/collab confirm <proposalId> <token>`');
        return true;
      }
      const team = await collaboration.confirmForChat({
        chatId: ctx.chatId, proposalId, token, actorUserId: ctx.senderId,
      });
      await reply(ctx, `✅ 已创建协作团队 ${team.teamId}，Manager：${team.managerBotId}。`);
      return true;
    }
    if (action === 'dispatch') {
      if (!rest) {
        await reply(ctx, '用法：`/collab dispatch <需求>`');
        return true;
      }
      const result = await collaboration.dispatch({
        chatId: ctx.chatId,
        actorUserId: ctx.senderId,
        requirement: rest,
        threadRootMessageId: ctx.msg?.rootId || ctx.msg?.messageId || null,
      });
      await reply(ctx, [
        `✅ 已派单：${result.project.projectId}`,
        `工作项 ${result.workItems.length} 个，当前状态 ${result.project.status}。`,
      ].join('\n'));
      return true;
    }
    if (action === 'plan') {
      let plan;
      try {
        plan = JSON.parse(rest);
      } catch {
        await reply(ctx, '计划不是合法 JSON。');
        return true;
      }
      const result = await collaboration.dispatchConcretePlan({
        chatId: ctx.chatId,
        actorUserId: ctx.senderId,
        plan,
        threadRootMessageId: ctx.msg?.rootId || ctx.msg?.messageId || null,
      });
      await reply(ctx, `✅ 已派单：${result.project.projectId}，工作项 ${result.workItems.length} 个。`);
      return true;
    }
    if (['pause', 'resume', 'cancel', 'recover'].includes(action)) {
      const [projectId, ...reasonParts] = rest.split(/\s+/);
      if (!projectId) {
        await reply(ctx, `用法：\`/collab ${action} <projectId> [原因]\``);
        return true;
      }
      const project = await collaboration.manageProject({
        chatId: ctx.chatId,
        actorUserId: ctx.senderId,
        projectId,
        action,
        reason: reasonParts.join(' ').trim() || action,
      });
      await reply(ctx, `项目 ${project.projectId} 当前状态：${project.status}`);
      return true;
    }
    await reply(ctx, '未知协作子命令。\n' + helpText());
  } catch (err) {
    log?.warn?.('执行协作命令失败', { action, error: errorMessage(err) });
    await reply(ctx, `❌ 协作命令失败：${errorMessage(err)}`);
  }
  return true;
}
