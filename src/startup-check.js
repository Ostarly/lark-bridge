import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseDocument } from 'yaml';

// 导入后的 Magpie 由 headless patch 注册；内置供应商不依赖这份注册表。
function missingAdapter(dsh) {
  if (dsh?.provider !== 'magpie' || !existsSync(join(dsh.home, 'settings.yaml.imported'))) return false;
  try {
    const file = join(dsh.home, 'profiles', 'headless', 'cordis.patch.yml');
    const doc = parseDocument(readFileSync(file, 'utf8'), { prettyErrors: false, logLevel: 'silent' });
    if (doc.errors.length) return true;
    return !doc.contents.items.some((row) => row.get('disabled') !== true &&
      row.getIn(['config', 'providers', dsh.provider]) != null);
  } catch {
    return true;
  }
}

// 自检只启动守卫，不提交用户输入，不调用模型或创建任务。
export async function checkStartup({ agent, pluginRegistry, channel, ownerId, profile, cwd, log }) {
  const issues = [];
  try {
    const started = await pluginRegistry.start();
    if (!started || (pluginRegistry.taskExpected && !pluginRegistry.running('task-assistant'))) {
      issues.push('插件未能启动');
    } else if (pluginRegistry.taskExpected) {
      for (const chatId of pluginRegistry.taskGroups) {
        const tools = pluginRegistry.toolsForRun({
          source: 'user', role: 'owner', chatType: 'group', chatId,
          senderId: ownerId, messageId: 'startup-check', text: '总结今日任务',
        });
        if (!tools.some((item) => item.name === 'task_summary')) {
          issues.push('任务助手群绑定或工具注册异常');
          break;
        }
      }
    }
  } catch {
    issues.push('插件初始化异常');
  }
  if (agent.type === 'dsh') {
    try {
      const result = await agent.runTask({
        probe: true, cwd, role: 'guest', guard: { role: 'guest' },
        permissionMode: 'read-only', approvalPolicy: 'never',
      }).done;
      if (result.spawnError) issues.push('DSH 守卫自检未通过');
    } catch {
      issues.push('DSH 守卫无法启动');
    }
    if (missingAdapter(agent.dsh)) issues.push('模型适配器注册缺失');
  }
  if (!issues.length) {
    log.info('插件与运行时自检通过', { profile });
    return true;
  }
  const reason = issues.join('；');
  log.warn('启动自检未通过', { profile, reason });
  if (ownerId) {
    try {
      await channel.send(ownerId, { markdown: `⚠️ ${profile} 启动自检：${reason}。请检查服务。` }, {});
    } catch {
      log.warn('自检通知发送失败', { profile });
    }
  }
  return false;
}
