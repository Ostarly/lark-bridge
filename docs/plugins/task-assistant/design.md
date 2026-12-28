# Task Assistant 插件设计

> 配置、启停及使用示例见 [README](./README.md)。具体环境的调研及验收原始记录不随插件发布。

## 1. 范围与硬约束
- 范围：自然语言批量建任务与维护、逾期跟进、日报、查询；本地只维护关联和插件状态，不复制飞书任务正文。
- 飞书 Task v2 为任务真源；本地保存本群经核验的任务 GUID、来源消息和身份映射。插件原生任务另存 `originalDue`、进度、ETA 和幂等状态。
- 逐条 GET 本群关联任务，不扫个人列表、不搜索全量任务。仅 owner 在原话题手动查询、汇总时，`receipts.mjs` 可用本机已授权的 lark-cli 补查本应用在该话题发出的创建回执。按当前消息在 CLI 下的发送者、任务创建人、回执时间窗、标题和 GUID 核实；跨应用不复用 open_id，只映射已核验的本人。核验成功后按群保存，个人记录只供本人跨话题查询和手动汇总，不用于维护、访客查询、催办或日报。
- 进度/ETA 不改 `due`；不主动设原生提醒；原话题 @ 仅催逾期负责人；日报不 @；个人反馈限本人任务；访客不获通用写；仅取消任务需逐次二次确认后 `DELETE`，确认产品方案不等于确认删除某条任务。

## 2. 模块归属

通用契约见[插件接入与验收](../README.md)。`src/plugins/` 负责加载和生命周期，`src/bridge/tools.js` 构造可信上下文，`src/guard/plugins.js` 在调用前复核身份与工具。`plugins/routes/task-assistant.js` 负责意图、提示、直接汇总和探针。`src/tasks/intent.js` 处理通用路由选择与冲突。

`plugins/task-assistant/` 内按职责分工。

- `plugin.mjs` 管绑定、群队列与定时器，`tools.mjs` 定义工具和成员白名单。
- `links.mjs` 在插件自己的 `links.db` 复用桥 v1 的 `db_metadata`，按 profile、应用、群和 GUID 去重。只存来源、身份和定位字段。原生创建逐笔登记，已有 JSON（含取消记录）优先，索引失败时保留原创建结果。
- `receipts.mjs` 核验普通轮次的本人创建回复及原话题历史卡片。已存的个人记录需要本人身份、创建人和时间一致，允许任务改名。同一个 GUID 只查一次，首次关联时标题与创建时间必须同时匹配同一张回执。本应用的卡片无法解析时标记结果不完整，继续核对其余可用回执。
- `create.mjs` 固定创建计划，`query.mjs` 做查询和可见性过滤，`api.mjs` 统一接口解析与错误分类。
- `maintain.mjs` 管本人维护，`assigned.mjs` 管成员更新，`members.mjs` 解析成员与改派，`feedback.mjs` 校验反馈，`cancel.mjs` 管删除确认。
- `checker.mjs` 执行巡检，`schedule.mjs` 判断时段，`observations.mjs` 回读和解析任务，`report.mjs` 汇总，`transport.mjs` 校验并回复原话题。
- `store.mjs` 保留 v1 JSON。单进程中同群串行，跨群并行，提交前将当前群合并到最新快照再原子替换整个文件。绑定与状态缓存按文件身份和修改信息失效，读失败时拒绝使用旧授权。

## 3. 双运行时工具可见性与可信身份
- 可见性：**禁止全 profile 共用 manifest**。只有直接用户入站、已启用群、正确身份时，本轮 runEnv 才下发筛选后的工具描述；私聊/relay/cron/禁用群/插件 disabled 一律不下发，DSH 与 Claude 均不注册。
- 身份：工具参数不接收操作者/群/负责人身份；**可信 `senderId` 必须来自直接入站**（`source=user`、`chatType=group`，并带非空 `chatId/messageId`），guard 调用时复核 token 对应的 `senderId/source/chatType/chatId`、群启用、静态绑定与插件状态；缺少/不匹配直接拒绝。
- 权限：管理工具仅 owner；成员只可使用 `task_assigned_query`、`task_assigned_update` 和限本人的 `task_summary`，需桥的群访客访问有效，并满足第 12 节的插件授权与实时任务关系校验。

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
- 每群按关联 GUID 每批最多并行回读 4 条，按顺序消费，批量预读后发送催办前再次核验候选任务。飞书普通任务显式状态只认 `todo/done`；缺省时检查 `completed_at`。检查时读失败、状态或截止异常均不催。标题、截止、成员和完成信息以飞书实时数据为准。查询和定时检查均按当前负责人核对 `local.feedbackBy`，不沿用旧负责人反馈。
- 逾期是实时推导结果。停催不改变飞书状态；`cancelled` 是已确认远端删除后的本地排除标记，不是飞书任务状态。

## 7. 幂等、部分失败、崩溃恢复与计划固定
- **固定首份计划**：解析后按 `chats[chatId].plans[messageId]` 持久化有序子项、参数指纹及每项独立的 UUID `clientToken`。同消息重放须通过指纹校验，不能改参数或顺序；新消息是新计划。
- 创建前先写 `ready`，每项请求前写 `pending` 并使用固定 `client_token`，返回后保存 `succeeded/failed/unknown`。已成功项跳过，未发项可继续，明确失败项才可按原令牌重试。超时、响应未知及恢复时遗留的 `pending` 均按 `unknown` 处理，人工核对，不自动重建。
- 维护先按 GUID 回读再决定；响应未知不自动重试。催办及日报先持久化 `sending` 再发，成功记录消息 ID；根消息读取失败且尚未 POST 时释放占位，允许窗口内下轮复核。即使崩溃或发送结果不明，也按当日至多一次处理，可能漏发。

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
- **访客工具面**：汇总轮仅可直接调用 `task_summary` 查看本人负责的任务。常规任务轮成员仅可见 `task_assigned_query`（查询本人当前负责或关注）与 `task_assigned_update`（仅 `feedback` / `complete`）；不提供任何 owner 工具、确认删除或其他写动作。工具参数不接受操作者/群/身份覆盖字段，操作者只取可信 `runCtx.senderId`。
- **查询边界**：只回读当前群已关联且未取消的任务，逐条实时 GET 成功且返回 `guid` 匹配；按实时 `members` 中 `role` 为负责人/关注人的用户 `open_id` 精确等于 `senderId` 过滤。无关、未知、失败、GUID 不匹配任务不可见，不返回其标题、GUID、错误、计数或历史；结果仅含可见任务的最小字段与群内可解析姓名本人标识，不透出原始 openId。
- **更新边界**：反馈仅当前负责人本人且在原任务话题内，写入本地 `progress/eta/blocked/reason` 与 `feedbackBy`，不 PATCH、不改 due，保留停催语义；完成仅当前唯一负责人本人（多负责人/会签拒绝），仅显式 `complete` 才写 `completed_at`，改派后旧负责人拒绝。未知或失败不假成功、不泄露任务信息。
