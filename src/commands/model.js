import { getGroupModel, getGlobalModel } from '../sessions.js';

export async function handleModel(ctx, _arg, deps) {
  const { runtime, store, channel, modelChoices, buildModelCard, reply } = deps;
  if (!runtime.supportsModelSwitch) {
    await reply(ctx, `当前 agent（${runtime.label}）不支持在会话里切换模型。`);
    return true;
  }
  if (modelChoices().length === 0) {
    await reply(ctx, '没有找到可选的模型列表（检查 Claude 设置里的 modelPicker）。');
    return true;
  }
  const saved = store.get(ctx.scope) ?? {};
  const card = buildModelCard({
    scope: ctx.scope,
    chatId: ctx.chatId,
    currentModel:
      saved.model ||
      (ctx.msg?.chatType === 'group' ? getGroupModel(store, ctx.chatId) : undefined) ||
      getGlobalModel(store) ||
      runtime.model ||
      runtime.modelLabel,
  });
  await channel.send(ctx.chatId, { card }, ctx.sendOpts);
  return true;
}
