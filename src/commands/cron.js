import { errorMessage } from '../log.js';

const CRON_USAGE =
  '用法：`/cron list`、`/cron run <id>`、`/cron enable <id>`、`/cron disable <id>`、`/cron history [id]`';

export async function handleCron(ctx, arg, deps) {
  const { cron, log, reply } = deps;
  if (!cron) {
    await reply(ctx, '❌ 当前 profile 未启用内置定时任务。');
    return true;
  }
  const parts = arg.split(/\s+/).filter(Boolean);
  const action = (parts[0] || 'list').toLowerCase();
  const id = parts[1];
  if (action === 'list') {
    const jobs = cron.listJobs();
    if (jobs.length === 0) {
      await reply(ctx, '没有配置定时任务（profile 状态目录下的 `cron-jobs.json`）。');
      return true;
    }
    const lines = ['**定时任务**'];
    for (const job of jobs) {
      const st = cron.getJobState(job.id) ?? {};
      const flag =
        st.lastStatus === 'ok'
          ? '✅'
          : st.lastStatus === 'error'
            ? '❌'
            : st.lastStatus === 'running'
              ? '⏳'
              : '—';
      const last = st.lastRunAt
        ? new Date(st.lastRunAt).toLocaleString('zh-CN', {
            timeZone: 'Asia/Shanghai',
            hour12: false,
          })
        : '未运行';
      const err = st.lastStatus === 'error' && st.lastError ? `（${st.lastError}）` : '';
      const deps = job.dependsOn?.length ? `｜依赖 ${job.dependsOn.join(', ')}` : '';
      lines.push(
        `- \`${job.id}\` ${job.name}｜${job.enabled ? '启用' : '停用'}｜\`${job.schedule}\`｜${job.action} → \`${job.chatId}\`${deps}｜上次 ${last} ${flag}${err}`,
      );
    }
    lines.push(
      '',
      '`/cron run <id>` 立即执行；`/cron enable <id>` / `/cron disable <id>` 启停；`/cron history [id]` 看最近执行记录。',
    );
    await reply(ctx, lines.join('\n'));
    return true;
  }
  if (action === 'history') {
    if (typeof cron.getHistory !== 'function') {
      await reply(ctx, '❌ 当前版本不支持执行历史。');
      return true;
    }
    const entries = cron.getHistory(id, 10);
    if (!entries.length) {
      await reply(ctx, '暂无定时任务执行记录。');
      return true;
    }
    const lines = [`**定时任务执行历史${id ? `（${id}）` : ''}**`];
    for (const entry of [...entries].reverse()) {
      const time = new Date(entry.finishedAt ?? entry.recordedAt ?? Date.now()).toLocaleString('zh-CN', {
        timeZone: 'Asia/Shanghai',
        hour12: false,
      });
      const flag =
        entry.status === 'ok'
          ? '✅'
          : entry.status === 'skipped'
            ? '⏭'
            : entry.status === 'interrupted'
              ? '⏹'
              : '❌';
      const err = entry.error ? `（${entry.error}）` : '';
      const warning = entry.notificationErrors?.length ? '｜⚠️ 通知异常' : '';
      lines.push(`- ${time} \`${entry.jobId}\` ${entry.status} ${flag}${err}${warning}`);
    }
    await reply(ctx, lines.join('\n'));
    return true;
  }
  if (!id) {
    await reply(ctx, CRON_USAGE);
    return true;
  }
  if (action === 'run') {
    const job = cron.getJob(id);
    if (!job) {
      await reply(ctx, `❌ 找不到定时任务 \`${id}\``);
      return true;
    }
    if (cron.isRunning(id)) {
      await reply(ctx, `⏳ 定时任务 \`${id}\` 正在运行。`);
      return true;
    }
    let started;
    try {
      started = cron.runNow(id);
    } catch (err) {
      await reply(ctx, `❌ 无法触发定时任务 \`${id}\`：${errorMessage(err)}`);
      return true;
    }
    void started.catch((err) => {
      log.warn('手动触发定时任务失败', { job: id, error: errorMessage(err) });
    });
    await reply(ctx, `▶️ 已触发定时任务 \`${id}\`（${job.name}）。`);
    return true;
  }
  if (action === 'enable' || action === 'disable') {
    let job;
    try {
      job = cron.setEnabled(id, action === 'enable');
    } catch (err) {
      await reply(ctx, `❌ 更新定时任务失败：${errorMessage(err)}`);
      return true;
    }
    if (!job) {
      await reply(ctx, `❌ 找不到定时任务 \`${id}\``);
      return true;
    }
    await reply(ctx, `✅ 定时任务 \`${id}\` 已${action === 'enable' ? '启用' : '停用'}。`);
    return true;
  }
  await reply(ctx, CRON_USAGE);
  return true;
}
