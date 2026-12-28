# 定时任务

[返回首页](../README.md)

使用 [聊天命令](usage.md#聊天命令) 查看、启停、手动触发任务或查询历史。

每个 profile 独立读取 `<stateDir>/cron-jobs.json`（默认 profile 即 `~/.lark-dsh-bridge/cron-jobs.json`，其它 profile 在 `profiles/<name>/` 下）。文件编辑后最多 20 秒内热加载生效，无需重启；调度按本机时区计算。

```json
{
  "version": 1,
  "jobs": [
    {
      "id": "status-sheet",
      "name": "状态总表更新",
      "enabled": true,
      "schedule": "0 10,20 * * *",
      "action": "prompt",
      "chatId": "oc_xxx",
      "chatType": "p2p",
      "prompt": "按 runbook 更新状态总表并在卡片里汇报结果",
      "timeoutMinutes": 30
    },
    {
      "id": "panel-refresh",
      "dependsOn": ["status-sheet"],
      "name": "多包面板刷新",
      "schedule": "10 10,20 * * *",
      "action": "exec",
      "chatId": "oc_xxx",
      "chatType": "p2p",
      "command": "/path/to/refresh_and_push.sh",
      "cwd": "/path/to/workspace",
      "notify": "error",
      "timeoutMinutes": 15
    }
  ]
}
```

## 触发与执行

- `schedule`：标准 5 段 cron（分 时 日 月 周，支持 `*`、列表、范围、`/步长`）；周字段 `0`/`7` 都是周日。
- `action: "prompt"`：把 `prompt` 以本人身份排进目标会话的执行队列，走同一套流式卡片 / 超时 / 费用逻辑；每次从新会话开始、不创建 Linear issue、不发群完成通知。
- `action: "exec"`：在 `cwd`（默认 `config.workspace`）下用 `/bin/zsh -lc <command>` 执行；`notify` 控制成功时如何回消息：`output`（默认，stdout 非空才发一般消息）、`always`（无输出也通知）、`error`（成功不打扰）。失败时总会把错误摘要发到目标会话。
- `chatId`：结果要发到的飞书会话（`oc_...`；私聊也以 `oc_` 开头）；`chatType` 可选 `p2p`（默认）或 `group`，`group` 时卡片带群名、prompt 任务仍不会发群完成通知。
- `timeoutMinutes`：任务超时时间（默认 30 分钟）。exec 超时会杀掉整个进程组；prompt 任务会作为任务级 maxTurn 超时传给 bridge，收到模型最终回答后仍监控到进程退出。

## 依赖与补跑

- `dependsOn`：可选，依赖任务 id 数组。按下游「上个计划时刻之后、本次计划时刻及之前」最近一次上游计划执行匹配（最多回看 7 天）。例：10:10 的面板要求同批次 10:00 状态表成功；其他批次或手动成功不能代替。无对应记录、循环依赖、失败、停用或缺失时阻塞并通知；手动 `/cron run` 要求依赖最近成功且不在运行或等待中。
- 等待依赖或并发名额的任务尚未启动，`pendingDueAt` 落盘，每轮（含重启后）按当前计划复核。原时刻不再符合计划、超过 7 天或已有更新批次时，旧等待项记为 `skipped` 并注明原因；只对最新有效批次重新检查错过策略及依赖。等待时拒绝手动重复触发。已启动的任务按下述中断规则处理。
- `misfirePolicy`：错过触发（休眠/重启/卡顿）时的策略，默认 `latest`（补跑最近一次，最多回看 7 天）；`skip`（超过约 90 秒的错过直接跳过并记历史）；`withinWindow`（配合 `maxDelayMinutes`，默认 30，超出窗口则跳过）。
- `expectPattern`：可选，仅 prompt 任务。任务成功结束但最终输出不匹配该正则时，按失败处理并记录原因。
- 触发语义：每 20 秒检查一次，记录 `cron-state.json` 里每个任务上次已消费的调度时刻；同一任务不会并发，自动和手动触发共用全局并发上限（默认最多 3 个），超出会顺延/拒绝。进程重启时，上次仍在 `running` 的任务会标记为中断失败，不会自动重跑。

## 历史与通知

- 通知与执行结果分开：已成功的任务不会因卡片更新或消息投递失败而阻塞下游；`/cron history` 标注「通知异常」，具体错误见历史 `notificationErrors`。初始卡片未能发送时，prompt 不会启动。
- 状态与日志：`cron-state.json` 记录 `lastRunAt`、`lastStatus`（ok/error/running）、`lastError`、`lastDueAt`；`cron-history.json` 记录最近 200 条执行历史（ok/error/skipped/blocked/interrupted）；运行细节写入 `logs/bridge-YYYYMMDD.log`。
- 没有 `cron-jobs.json` 时调度器为空转，不报错。`.enabled: false` 或 `/cron disable` 的任务到点不执行，但调度基线会继续前移，重新启用不会补跑停用期间的任务。
