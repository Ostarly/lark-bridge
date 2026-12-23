export async function handleModel(ctx, _arg, deps) {
  const { runtime, channel, modelChoices, buildModelCard, reply } = deps;
  if (!runtime.supportsModelSwitch) {
    await reply(ctx, `当前 agent（${runtime.label}）不支持在会话里切换模型。`);
    return true;
  }
  if (modelChoices().length === 0) {
    await reply(ctx, '没有找到可选的模型列表（检查 Claude 设置里的 modelPicker）。');
    return true;
  }
  const card = buildModelCard({
    scope: ctx.scope,
    chatId: ctx.chatId,
    isGroup: ctx.msg?.chatType === 'group',
    view: 'menu',
  });
  await channel.send(ctx.chatId, { card }, ctx.sendOpts);
  return true;
}
