export async function handleAllowRevoke(ctx, arg, deps, cmd) {
  const { access, getOwnerId, log, reply } = deps;
  if (arg.toLowerCase() !== 'group') {
    await reply(ctx, `用法：\`/${cmd} group\`（在要操作的群聊里发送）`);
    return true;
  }
  if (ctx.msg.chatType !== 'group') {
    await reply(ctx, '请在群聊里发送该命令。');
    return true;
  }
  if (cmd === 'allow') {
    access.enableGroup(ctx.chatId, getOwnerId());
    log.info('开启群访客只读', { chatId: ctx.chatId });
    await reply(
      ctx,
      '✅ 已开启本群访客只读访问：群成员 @我 即可使用只读模式；访问你的本地文件、飞书文档/消息仍需在私聊里授权（已对本群开放的文档免授权）。',
    );
  } else {
    access.disableGroup(ctx.chatId);
    log.info('关闭群访客只读', { chatId: ctx.chatId });
    await reply(ctx, '✅ 已关闭本群访客只读访问：本群重新仅本人可触发。');
  }
  return true;
}

export async function handleApproval(ctx, arg, deps, cmd) {
  const { approvals, reply } = deps;
  const parts = arg.split(/\s+/).filter(Boolean);
  if (parts.length === 0) {
    await reply(ctx, `用法：\`/${cmd} <编号> [round]\`（编号见私聊授权卡）`);
    return true;
  }
  const decision =
    cmd === 'deny'
      ? parts[1] === 'round'
        ? 'deny-round'
        : 'deny'
      : parts[1] === 'round'
        ? 'round'
        : 'once';
  const res = approvals.decide(parts[0], decision, ctx.senderId);
  await reply(ctx, res.ok ? `✅ ${res.message}` : `❌ ${res.message}`);
  return true;
}
