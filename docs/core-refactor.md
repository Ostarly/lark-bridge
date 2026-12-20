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

## P6 全链路验证与文档收尾
- 验证：
  - `find src -name '*.js' ... node --check` 全部通过。
  - `npm test`：125 项全部通过（基线 104 + P1/P3/P4/P5 新增 21）。
  - `node bin/lark-bridge` CLI 帮助正常输出；未启动/重启任何 launchd 服务。
  - 用新 `CronStore.readJobs` 只读解析现有 `~/.lark-dsh-bridge` 与 `profiles/claude/cron-jobs.json`：3 个任务全部兼容解析（默认补全 dependsOn=[]、misfirePolicy=latest），无警告。
  - 检查 `git diff 6d56c08..HEAD -- test`：未删除或弱化任何原有测试断言（仅 import 行新增 readFileSync）。
- 文档：README 补充 `/cron history`、依赖/错过策略/expectPattern/进程组超时/统一并发/中断恢复/cron-history.json；Agent.md 更新模块目录与状态文件说明。
- 兼容性：配置字段全部向后兼容；现有 cron-jobs/cron-state 文件格式兼容；session/access/relay/linear 存储格式未改；命令与权限行为保持；原 `src/cron.js` 导出保留。
- 分支状态：`refactor/core-architecture`，共 5 个阶段提交（2cfe074 / a36cb86 / c86b4b1 / 881dde3 / b88f2e5），尚未合入 main，线上服务未重启；等待切回模型独立审查后再决定上线。
- 遗留/偏差汇总：
  - `runOne` 仍负责组织卡片、超时、通知与结果拼装，未再拆成独立编排类（避免超出本轮重构范围）。
  - prompt 任务级超时复用 bridge 的 maxTurn/idle 超时，不再叠加 scheduler 计时器。
  - cron 依赖等待 pending 只在内存保存；进程重启后已消费的当次触发不重跑。
  - 未实现多进程/分布式调度、重试工作流、Cron 管理 UI（方案明确排除）。


## P7 独立审查修复：调度批次与进程回收
- 自动依赖按上下游计划时刻匹配，单独记录最近自动批次状态；手动结果不覆盖自动结果。回查历史仍找不到确切依据时阻塞，不用其他批次代替。检测循环依赖。
- `pendingDueAt` 保存尚未启动的等待批次，含等待并发名额；重启可恢复，手动触发拒绝重复，执行前重查错过策略。首次接管该批次与标记 running 一次落盘；已开始的中断任务仍不自动重试。
- exec 超时后父进程先关闭时，立即清理原进程组内仍存活的后代；仅保证同一进程组。最近计划时刻改为从当前分钟向前查找。
- 测试：新增 8 项，修复前 7 失败、循环依赖对照通过；修复后全量 133/133 通过，含真实本地短时子进程和临时状态目录重启测试。
- 偏差/限制：保留原 7 天查找范围、200 条历史与单进程约束；不迁移线上配置、不推测没有记录的旧批次结果。

## P8 独立审查修复：进程、卡片与队列
- `tasks/execution.js` 在进程退出前保留 final/error 事件，继续超时检查；超时、停止和退出结果由执行层裁决，普通更新不再发送终态。PID 保存失败时停止并等待进程；加载群名或卡片期间停止时不再启动 Agent。
- 卡片串行更新，捕获同步、异步与 SDK 收尾失败；任务结果携带通知错误。Cron 历史记录通知错误，exec 成功通知失败不再反转状态或阻塞依赖。
- 准备、执行异常分别只回调一次。命令、卡片按钮与关闭服务共用 cancelPending，明确取消准备与排队任务；保留原 clearQueue 低层移出接口，不改变原测试约定。
- 验证：先复现 9 项失败，再补充群名加载及 PID 写入失败 2 项红测；修复后 144/144 通过。原有断言保留。
- 偏差/限制：仍由 bridge 编排授权、Linear 和通知。超时停止依赖适配器实现 stop 与 done；首张卡片发送失败时不启动 Agent，不能算作已执行成功。终态唯一指桥提交一次，SDK 内部传输由 SDK 控制。

## P9 离线端到端验证与交付复核
- 新增 `test/cron-bridge-e2e.test.mjs`：真实本地子进程、JSONL 事件翻译、桥接队列、终态提交、调度状态落盘和重建、下游 exec。模型输出由本地 Node 脚本产生，飞书为内存替身，全程临时目录，不执行线上任务。
- 成功 + 卡片 flush 失败：单次绿色终态，记录通知异常，重建调度器后下游仅一次。final 后退出码 7 / 挂起超时：分别单次红色 / 橙色终态，均阻塞下游；三种场景均确认 PID 已退出、运行记录清空。
- Node v26.9.0，`node --check` 检查 src/test 全部 JS 与 MJS，`git diff --check` 通过；`npm test` 147/147，无失败、跳过或取消。从 6d56c08、deb6093 逐文件检查，原含 assert. 的 723、828 行均按序保留。README 已同步依赖示例、等待恢复、超时及通知行为。
- 遗留与偏差：仅离线验证，未用真实账号、真实模型或在线服务验证；未做第二位审查者的独立复核。上线前在获准的测试环境核对私聊、群话题/访客、停止按钮和真实卡片收尾；确认配置后再启用依赖。分支不合并、不推送、不重启线上服务，未修改任何线上配置。
