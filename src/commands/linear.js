import { errorMessage } from '../log.js';

export function splitLinearSubtasks(content) {
  const source = String(content ?? '').trim();
  if (!source) return [];
  return source
    .split(/\r?\n|[;；]|[ \t]+\/[ \t]+/u)
    .map((item) =>
      item
        .trim()
        .replace(/^[-*•]\s+/, '')
        .replace(/^\d+[.)、]\s+/, ''),
    )
    .filter(Boolean);
}

export function parseLinearTaskArg(arg) {
  const source = String(arg ?? '').trim();
  if (!source) return { title: '', content: '' };
  const pipe = source.indexOf('|');
  if (pipe !== -1) {
    return { title: source.slice(0, pipe).trim(), content: source.slice(pipe + 1).trim() };
  }
  if (source[0] === '"' || source[0] === "'") {
    const quote = source[0];
    const end = source.indexOf(quote, 1);
    if (end > 1) {
      return { title: source.slice(1, end).trim(), content: source.slice(end + 1).trim() };
    }
  }
  const match = /^(\S+)\s*([\s\S]*)$/.exec(source);
  return { title: match?.[1] ?? source, content: (match?.[2] ?? '').trim() };
}

export async function handleLinear(ctx, arg, deps) {
  const { linearService, channel, profile, log, reply } = deps;
  if (!linearService) {
    await reply(ctx, '❌ 当前 bot 未启用 Linear，先在 profile 配置 linear 并重启桥。');
    return true;
  }
  const { title: rawTitle, content } = parseLinearTaskArg(arg);
  const title = rawTitle.slice(0, 255);
  if (!title) {
    await reply(
      ctx,
      '用法：`/linear <标题> <任务内容>`（标题含空格时用引号或写成 `标题 | 内容`；内容可按换行、`;` 或 ` / ` 拆成子任务）',
    );
    return true;
  }
  const requesterName =
    ctx.displaySenderName || ctx.msg.senderName || (ctx.isOwner ? '本人' : '访客');
  const description = [
    `**来源**：飞书${ctx.msg.chatType === 'group' ? '群聊' : '私聊'}（/linear 手动添加）`,
    `**触发人**：${requesterName}`,
    `**Bot**：${channel.botIdentity?.name || profile || 'bot'}（profile ${profile || 'default'}）`,
    `**创建时间**：${new Date().toISOString()}`,
    '',
    '**任务内容**',
    content || title,
  ].join('\n');
  try {
    const issue = await linearService.createIssue({ title, description });
    log.info('Linear 手动任务已创建', {
      issue: issue.identifier || issue.id,
      profile: profile || 'default',
    });
    const subtaskTitles = splitLinearSubtasks(content);
    const children = [];
    const failed = [];
    if (subtaskTitles.length > 1) {
      for (const subtaskTitle of subtaskTitles) {
        try {
          const child = await linearService.createIssue({
            title: subtaskTitle.slice(0, 255),
            description: [
              `**主任务**：${issue.identifier || issue.id}（${title}）`,
              ...(issue.url ? [`**主任务链接**：${issue.url}`] : []),
              `**子任务**：${subtaskTitle}`,
            ].join('\n'),
            parentIssue: { id: issue.id, identifier: issue.identifier, url: issue.url },
          });
          children.push(child);
          log.info('Linear 子任务已创建', {
            issue: child.identifier || child.id,
            parent: issue.identifier || issue.id,
          });
        } catch (err) {
          failed.push(subtaskTitle);
          log.warn('创建 Linear 子任务失败', {
            parent: issue.identifier || issue.id,
            title: subtaskTitle,
            error: errorMessage(err),
          });
        }
      }
    }
    const lines = [
      `✅ 已创建 Linear 任务：${issue.identifier || issue.id}（${linearService.project?.name || '当前 Project'}）`,
      issue.url || '',
    ];
    if (children.length > 0) {
      lines.push(`子任务：${children.map((child) => child.identifier || child.id).join('、')}`);
    }
    if (failed.length > 0) {
      lines.push(`⚠️ 部分子任务创建失败：${failed.join('、')}`);
    }
    await reply(ctx, lines.filter(Boolean).join('\n'));
  } catch (err) {
    log.warn('创建 Linear 手动任务失败', { error: errorMessage(err) });
    await reply(ctx, `❌ 创建 Linear 任务失败：${errorMessage(err)}`);
  }
  return true;
}
