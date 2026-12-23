# Task Assistant 插件设计

> 基线 `b99346e`。配置、启停及使用示例见 [README](./README.md)。具体环境的调研及验收原始记录不随插件发布。

## 1. 范围与硬约束
- 范围：自然语言批量建任务与维护、逾期跟进、日报、查询；不另建任务库、审批或升级流程。
- 飞书 Task v2 为任务真源；本地只存本插件在本群创建并关联的 GUID、`originalDue`、进度/ETA 上下文、去重/幂等状态、配置。
- 只逐条 `GET /task/v2/tasks/{guid}` 回读本群关联任务；禁用 `/tasks` 全量列表与 `/tasks/search` 作数据源；不要求固定清单或用户 OAuth。
- 进度/ETA 不改 `due`；不主动设原生提醒；原话题 @ 仅催逾期负责人；日报不 @；个人反馈限本人任务；访客不获通用写；仅取消任务需逐次二次确认后 `DELETE`，确认产品方案不等于确认删除某条任务。

## 2. 文件级最小通用插件接口
| 文件 | 最小改动 |
|---|---|
| `src/plugins/loader.js` | 启动时发现 `plugins/*/plugin.mjs`，读取 `<stateDir>/plugins/<id>/config.json`，缺省关闭。读取模块静态 `guestTools` 声明。 |
| `src/plugins/registry.js` | 管理 `start/stop`、逐轮 `toolsForRun/handleTool` 与独立 `guestToolsForRun/handleGuestTool`，隔离插件失败。 |
| `plugins/task-assistant/plugin.mjs` | 创建、查询、静态绑定和调度入口；维护、持久化、定时判断、话题发送分别在 `maintain.mjs`、`store.mjs`、`checker.mjs`、`transport.mjs`。不直接读取应用凭据。 |
| `src/main.js` | 启动 registry；缺 `plugins/` 时跳过；插件 load/init/tick/handleTool 异常只记日志，不阻断普通聊天/内置工具；shutdown 统一 `stop` |
| `src/bridge.js` | 直接用户群消息生成 `pluginContext`，含 `messageId/rootId/threadId/mentions/text` 和可信身份；正文不拼接引用。 |
| `src/tasks/runner.js` | 经本轮 `LARK_BRIDGE_PLUGIN_TOOLS` 传入筛选后的描述，不使用共享 manifest。 |
| `src/guard-server.js` | `POST /plugin/tool` 校验 run token、当轮已下发的工具和实时权限，按可信身份分别分发。 |
| `dsh-plugin/guard.mjs`、`bin/lark-bridge-mcp` | 只读取本轮 `runEnv` 下发的工具描述动态注册；未下发则不注册；执行仍走 guard token，不读 profile 级清单 |

## 3. 双运行时工具可见性与可信身份
- 可见性：**禁止全 profile 共用 manifest**。只有直接用户入站、已启用群、正确身份时，本轮 runEnv 才下发筛选后的工具描述；私聊/relay/cron/禁用群/插件 disabled 一律不下发，DSH 与 Claude 均不注册。
- 身份：工具参数不接收操作者/群/负责人身份；**可信 `senderId` 必须来自直接入站**（`source=user`、`chatType=group`，并带非空 `chatId/messageId`），guard 调用时复核 token 对应的 `senderId/source/chatType/chatId`、群启用、静态绑定与插件状态；缺少/不匹配直接拒绝。
- 权限：管理工具仅 owner；成员只可使用 `task_assigned_query` 和 `task_assigned_update`，需桥的群访客访问有效，并满足第 12 节的插件授权与实时任务关系校验。

## 4. 启停、缺目录、故障隔离与停用顺序
- 配置按 profile：`<stateDir>/plugins/task-assistant/config.json`，默认关闭；按群白名单；停用不删关联，重建启用按原 GUID 恢复。
- 缺目录/配置损坏/加载初始化异常：仅该插件降级不可用，普通聊天与其他插件不受影响；日志脱敏；定时检查纯程序无模型调用，可用计数断言。
- **停用顺序**：配置变更需重启对应 profile。注册表先拒绝新调用，再通知 `abort` 并限时等待最终 `stop`。插件停止调度，在发起后续请求前复核运行状态和绑定；已发往飞书的 HTTP 请求不能保证撤回。
- 调度由插件 `start/stop` 自持 unref 定时器，不依赖 cron/LLM；停用清定时器，无轮询无消息。

## 5. 每群静态绑定（替代动态抢主）与跨 app 隔离
- 静态绑定：`<rootDir>/task-assistant/bindings/groups.json` 保存唯一 `chatId -> {profile, appId}`；只由显式配置/管理员维护，插件运行中不自动改绑。
- 冲突/缺失拒绝：群启用但无绑定、绑定冲突（已有不同 profile/appId）或无法确认时，拒绝全部工具写入、回读与定时发送并报明确错误；**禁止自动切换/TTL 抢主/自动失效转移**，否则任务失联且去重键变化；需人工修正配置。
- 去重键使用静态绑定的 `appId+profile+chatId+...`；不复用其他 app 的 `open_id`；跨 appId 关联拒绝，@ 只用当前 app 的实时/入站映射。

## 6. 关联、逐条回读与状态机
- `state.json` 顶层校验 `appId/profile`，按 `chats[chatId].associations[taskGuid]` 存 `rootId/threadId`、首次截止 `originalDue`、本地反馈 `local`、停催标记 `followupStopped` 和当日跟进记录 `lastFollowupWorkday`。
- 串行按关联 GUID 回读。飞书普通任务显式状态只认 `todo/done`；缺省时检查 `completed_at`。检查时读失败、状态或截止异常均不催。标题、截止、成员和完成信息以飞书实时数据为准。查询和定时检查均按当前负责人核对 `local.feedbackBy`，不沿用旧负责人反馈。
- 逾期是实时推导结果。停催不改变飞书状态；`cancelled` 是已确认远端删除后的本地排除标记，不是飞书任务状态。

## 7. 幂等、部分失败、崩溃恢复与计划固定
- **固定首份计划**：解析后按 `chats[chatId].plans[messageId]` 持久化有序子项、参数指纹及每项独立的 UUID `clientToken`。同消息重放须通过指纹校验，不能改参数或顺序；新消息是新计划。
- 创建前先写 `ready`，每项请求前写 `pending` 并使用固定 `client_token`，返回后保存 `succeeded/failed/unknown`。已成功项跳过，未发项可继续，明确失败项才可按原令牌重试。超时、响应未知及恢复时遗留的 `pending` 均按 `unknown` 处理，人工核对，不自动重建。
- 维护先按 GUID 回读再决定；响应未知不自动重试。催办及日报先持久化 `sending` 再发，成功记录消息 ID；即使崩溃或发送结果不明，也按当日至多一次处理，可能漏发。

## 8. 受信操作者、负责人反馈与独立改期路径
- 操作者仅来自本轮可信身份。管理操作限已启用且绑定匹配的群内 owner；成员完成自己的任务见第 12 节。
- 反馈仅限当前负责人在原话题提交。提交时实时校验 `members`，进度、阻塞与 ETA 只写本地，不修改飞书截止时间。
- **正式改期**：owner 明确要求且目标和时间无歧义时执行 `PATCH due`；保留首次 `originalDue`，成功后更新 `currentDue`。

## 9. 取消、停止跟进与完成（2026-12-23 已确认）
- “不用再催”仅设本地 `followupStopped=true`，飞书任务和正常统计保留。明确、授权的普通操作直接执行；信息不全仍须澄清。
- “取消任务”先按本群关联 GUID 回读，显示标题、负责人、截止及删除影响；仅生成待确认记录，不改飞书。需原操作者在同群同话题另一次明确确认，绑定应用、任务、快照及有效期。由程序验证真实入站和待确认记录；不得接受模型自报 `confirmed=true`、原请求重放或脱离上下文的“确认”。
- 确认时再次校验当前权限及任务快照；拒绝、过期、目标不唯一或内容变化均不删。并发确认先原子消费；仅对核验通过的任务调用一次 `DELETE`，不以 `completed_at` 模拟取消。成功后停催、排除日报及完成统计，仅留最小审计和去重记录；失败或结果未知不报成功，先回读核对，不盲重删。
- 完成通过 `PATCH completed_at` 写入完成时间。插件不提供撤销完成工具。

## 10. 定时规则、原话题发送、日报范围与隔离
- 工作日/时区：按群时区（默认 Asia/Shanghai）、每周工作日、工作时段与免打扰配置计算；不自动识别节假日或调休。无效时区跳过本轮检查。每 5 分钟纯程序检查，不调用模型。
- 逾期门槛：实时确认未完成且 `due.timestamp < now`、非全天、唯一有效用户负责人、处于允许时段才催。停催、阻塞、状态未知、ETA 未过或无效均不催；同一任务每工作日至多一次。
- 原话题发送：`replyTo` 只能是原话题/触发消息的 `messageId`（`om_...`），**不得用 `threadId`**；根消息缺失/失效时 fail-closed 记录，不落群顶层，不降级为群主聊天流。跟进仅 @ 逾期负责人。
- 日报：独立配置 `report.chatId` 与 `report.rootMessageId`；**只允许发给本群，且必须先校验根消息所属群等于 `report.chatId`**，任一缺失/无效或不匹配不发，不回退群顶层或跟进根。数据范围：本群本插件关联 GUID 且本轮逐条 GET 成功的任务，按群时区统计今日完成、逾期未完成、进展/阻塞、明日到期；unknown 不计入完成/逾期并标注；每群每业务日 `dailyClaim=appId+chatId+workday` 原子去重；无动态不发空报；不 @。
- 隔离：所有状态 key 含 appId/profile/chatId；不同群读写、回读、日报互不可见；单群故障不影响其他群。

## 11. 测试顺序与离线可验证范围（每点对应）
- T0 纯单测：run 级工具筛选（私聊/relay/cron/禁用群不注册、owner/反馈窄入口）、工作日/时区/免打扰、严格逾期、状态机、ETA/进度不改 due、授权改期保留 originalDue、取消/停催/完成区分（仅删除二次确认、单次消费、异常不假成功）。
- T1 绑定与幂等：静态绑定缺失/冲突拒绝且不自动切换、不跨 app 复用 open_id；固定首份计划、重排/乱序/冲突/部分失败/未知响应、client_token 窗口外不盲重建、重启恢复。
- T2 接口与集成 mock：guard-server 复核可信 senderId/source/群启用/绑定；停用顺序（阻新调用→abort/等待在途→发送前复核）；replyTo 仅 messageId、缺根不落群顶层；日报目标根缺失不发、范围与去重、unknown 不统计；并发/故障隔离。
- 不可离线证明（留待获批真测）：真实 Task API scope/字段/限流、真实 @ 与话题展示、原生提醒默认效果、飞书客户端同步；未实测不签收。

## 12. 成员权限（04F-1，2026-12-23 已确认）
- **显式开关与可信身份**：仅当群配置已启用、绑定有效且显式 `group.memberAccess === true` 时，对可信 `source=user, chatType=group, role=guest` 开放成员窄入口；缺少/关闭开关、绑定不匹配、群停用、非用户入站或伪造身份一律拒绝。主人 owner 权限与既有工具保持不变。
- **访客工具面**：成员仅可见 `task_assigned_query`（查询本人当前负责或关注）与 `task_assigned_update`（仅 `feedback` / `complete`）；不提供任何 owner 工具、确认删除或其他写动作。工具参数不接受操作者/群/身份覆盖字段，操作者只取可信 `runCtx.senderId`。
- **查询边界**：只回读当前群已关联且未取消的任务，逐条实时 GET 成功且返回 `guid` 匹配；按实时 `members` 中 `role` 为负责人/关注人的用户 `open_id` 精确等于 `senderId` 过滤。无关、未知、失败、GUID 不匹配任务不可见，不返回其标题、GUID、错误、计数或历史；结果仅含可见任务的最小字段与群内可解析姓名本人标识，不透出原始 openId。
- **更新边界**：反馈仅当前负责人本人且在原任务话题内，写入本地 `progress/eta/blocked/reason` 与 `feedbackBy`，不 PATCH、不改 due，保留停催语义；完成仅当前唯一负责人本人（多负责人/会签拒绝），仅显式 `complete` 才写 `completed_at`，改派后旧负责人拒绝。未知或失败不假成功、不泄露任务信息。
