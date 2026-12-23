export function helpMd(label = 'DSH') {
  return [
    `**飞书 ↔ ${label} 命令**`,
    '- `/new`：清空当前会话上下文（工作目录不变）',
    '- `/status`：查看当前会话、目录、角色与运行状态',
    '- `/stop`：停止正在运行的任务（并清空排队消息）',
    '- `/help`：显示本帮助',
    '',
    '**仅本人可用**',
    '- `/cd <路径>`：切换工作目录并重置会话',
    '- `/allow group`：开启本群访客只读使用',
    '- `/revoke group`：关闭本群访客只读使用',
    '- `/approve <编号> [round]`：允许一次 / 本轮允许（授权卡按钮之外的后备方式）',
    '- `/deny <编号> [round]`：拒绝本次 / 本轮拒绝（授权卡按钮之外的后备方式）',
    '- `/linear <标题> <任务内容>`：在当前 bot 的 Linear Project 建一个 Todo 任务（不执行 agent；标题含空格时用引号或写成 `标题 | 内容`；内容换行、`;` 或 ` / ` 分隔时会自动建子任务）',
    '- `/model`：发一张模型选择卡片，可切换当前会话使用的模型，或把它设为本群默认 / 全局默认',
    '- `/cron list|run <id>|enable <id>|disable <id>`：查看 / 立即执行 / 启停内置定时任务（任务定义在 profile 的 `cron-jobs.json`）',
    '',
    `直接发消息即可与 ${label} 对话；群聊里需要 @我；授权卡发到本人私聊。`,
  ].join('\n');
}

export async function handleHelp(ctx, _arg, deps) {
  await deps.reply(ctx, helpMd(deps.runtime.label));
  return true;
}
