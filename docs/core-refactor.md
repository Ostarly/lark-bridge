# lark-bridge 核心架构升级记录

## 基线
- 重构前 main：`6d56c08`（feat(cron): 内置定时任务）
- 基线测试：104 项全部通过

## P1 补齐回归测试
- 新增 `test/regression.test.mjs`：同会话串行/跨会话并行、访客不能执行仅本人命令、本人基础命令、会话复用与 /new 重置、/stop 停止并清空排队。
- 测试：109 项通过（104 + 5）。
- 遗留：无。
- 偏差：无。

## P2 提取命令与 Bot 协作模块
- 命令拆到 `src/commands/`：`index.js`（注册、权限检查、分发）、`help.js`、`session.js`、`access.js`、`model.js`、`linear.js`、`cron.js`；仅本人命令由注册表声明，默认仅本人。
- Bot 协作拆到 `src/relay/service.js`：peer 注册/发现、请求与回复分片、等待/超时/取消、协作回复；协议和权限规则未变。
- `bridge.js` 从 1900 行降到约 1030 行，保留消息接入、路由、任务执行和卡片协调。
- 测试：109 项通过。
- 遗留：无。
- 偏差：`bridge.js` 仍未完全只做消息接入（队列/执行/卡片在 P3–P4 继续拆）。

## P3 提取任务执行器与统一执行结果
- 新增 `src/tasks/result.js`：统一终态映射（succeeded/failed/timed_out/cancelled）、耗时、输出、费用与通知错误；通知失败不改变任务状态。
- 新增 `src/tasks/runner.js`：构建 agent 调用参数、事件转发、session 持久化；可在无卡片情况下独立运行/测试。
- `bridge.js` 的 runOne 改用 taskRunner 并返回标准结果；`runCronPrompt` 返回结果给调度器；prompt 非 succeeded 时 cron 记录失败并带错误原因。
- Prompt 任务支持任务级 timeoutMinutes（作用于 maxTurn 超时）。
- 测试：112 项通过，新增任务结果/执行器单测与真实失败/卡片失败回归。
- 遗留：卡片生命周期与队列仍在 bridge.js，P4 处理。
- 偏差：P3 未将 runOne 全部逻辑拆成独立类（卡片驱动仍在 bridge），通过 runner/result 完成执行解耦。

## P4 拆分卡片生命周期与队列管理
- 新增 `src/card-session.js`：封装卡片流式生命周期，终态只更新一次、结束后忽略迟到更新、更新失败只记录错误不抛出。
- 新增 `src/tasks/queue.js`：抽取会话级队列，保持同 scope 串行/跨 scope 并行、准备阶段串行、/stop 清空排队、cron 入队失败与执行结果回传。
- `bridge.js` 移除内嵌队列与直接 channel.stream 卡片更新，提供统一 `onTaskDone`/`onTaskReject` 回调。
- 新增 `test/lifecycle.test.mjs`：覆盖终态一次更新/迟到更新忽略/关闭忽略、卡片失败隔离、队列串行并行/清空/准备失败/取消准备。
- 测试：117 项通过。
- 遗留：`runOne` 仍负责组织卡片、超时与通知流程；后续若要进一步拆分可独立成任务会话编排器（不在本轮范围）。
- 偏差：无。


## P5 Cron 核心能力升级
- 拆分 `src/cron/`：`expression.js`（表达式解析/匹配/最近触发时刻）、`store.js`（配置校验/状态/历史/中断恢复）、`exec.js`（进程组超时强杀）、`scheduler.js`（调度/依赖/错过策略/统一并发/历史）；`src/cron.js` 保留原导出兼容。
- 任务依赖 `dependsOn`：按当前批次校验依赖成功；依赖运行/待执行时等待并保留当次触发；依赖失败、停用或不存在时阻塞、记录错误并通知目标会话。
- 错过策略 `misfirePolicy`：`latest`（默认，保持原补跑行为）、`skip`、`withinWindow` + `maxDelayMinutes`。
- 手动与自动触发统一走并发上限和去重；手动触发校验依赖并同步返回校验错误。
- 启动恢复：上次 `running` 的任务标记为 `error`（进程重启，任务中断）并写历史，不自动重跑。
- 执行历史 `cron-history.json`（最近 200 条），新增 `/cron history [id]`；`/cron list` 展示依赖。
- prompt 任务支持 `expectPattern` 输出校验；`main.js` 的 cron `runPrompt` 补上返回结果（P3 结果传递在真实入口遗漏）；prompt `timeoutMinutes` 透传 bridge 作为任务级超时；exec 超时改为杀整个进程组。
- 测试：125 项通过，新增依赖成功/失败、错过策略、统一并发、启动恢复、expectPattern、进程组超时、字段校验测试。
- 遗留：依赖等待状态仅在内存 pending 中保存（重启后依赖已消费的当次触发不会重跑，符合不盲目重跑原则）；未实现多进程/分布式调度（不在范围）。
- 偏差：plan 中「prompt 任务级超时」复用 bridge 的 maxTurn/idle 超时判定，未在 scheduler 里再加一层会与 bridge 竞争的计时器。
