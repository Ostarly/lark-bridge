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
