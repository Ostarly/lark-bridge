# Bot 互问与团队协作

[返回首页](../README.md)

| 需求 | 方式 | 默认状态 |
| --- | --- | --- |
| 让同群另一个 Bot 帮忙核对一件事 | [Relay 互问](#relay-互问) | 开启 |
| 分工、独立审查、跟踪进度并统一交付 | [团队项目](#团队项目) | 关闭 |

## Relay 互问

同一群的机器人通过 `list_peers` / `ask_peer` 在原话题互问。两个应用都要发布 `im:message.group_at_msg.include_bot:readonly` 和 `im:chat:read` 权限，目标机器人须允许该群访问。已关闭的群由本人 @ 目标机器人发送 `/allow group`。

- `relay.peers` 可指定机器人名称列表或 `["*"]`。省略时自动发现本机 `relay-peers/` 注册表中的其他机器人。共享密钥默认在根目录 `relay.secret`，可通过 `relay.secretFile` 指定。跨机器时需要同一份密钥。
- 本人任务可用桥工具，也可在任务内运行 `node bin/lark-bridge peers` 或 `node bin/lark-bridge relay ask --to <名称> --message "问题"`。默认限制两层，协作卡带「协作」标签。

- **签名**：请求/回复正文末尾附 HMAC 签名和元数据（发送方、token、过期时间、协作链、正文 hash）。签名用不可见的 Unicode tag 字符编码，聊天界面不显示，也不会进入 agent prompt 或卡片；接收端验签后剥离。旧的可见签名仍可解析，但新消息统一发隐藏格式——**参与协作的 bot 需要升级到同一版本**。

## 团队项目

`collaboration.enabled` 默认 `false`。启用后各 profile 须显式配置相同的 `dbPath`、`artifactsDir`（默认各自位于 profile 状态目录中，不共享），注册本机 Bot，并由后台 Runner 领取本 Bot 的 Worker/Reviewer Job、通过独立会话执行，Outbox 按分片顺序投递到原话题。

下面是 `config.json` 顶层的 JSONC 片段。复制时去掉注释，各机器人分别填入自己应用下的身份信息。

```jsonc
"collaboration": {
  "enabled": true,
  "tenantId": "default",
  "dbPath": "~/.lark-dsh-bridge/collaboration/collab.db",
  "artifactsDir": "~/.lark-dsh-bridge/collaboration/artifacts",
  "botId": "bot-a",                    // 可选；默认为 profile 名
  "displayName": "Worker A",           // 可选
  "allowedUsers": ["ou_owner"],        // 部署级白名单，支持 tenant:userId 或 *
  "allowedChats": ["oc_xxx"],          // 部署级白名单，支持 tenant:chatId 或 *
  "botOpenIds": { "bot-a": "ou_a", "bot-b": "ou_b" }, // 当前应用视角下的群机器人 open_id
  "userIdentities": { "ou_owner": "owner-1" }, // 可选，跨应用使用相同的稳定身份
  "allowedBotIds": ["bot-a", "bot-b"], // 允许加入团队的本机 Bot
  "allowWrites": false,                // Worker 写入需同时配置 isolatedWorkspaceRoot
  "isolatedWorkspaceRoot": "~/.lark-dsh-bridge/collaboration/workspaces",
  "maxConcurrency": 2,
  "pollIntervalMs": 2000
}
```

- 各应用的 open_id 不通用。每个 profile 按自己视角填写 `botOpenIds`，建队/确认/调角色均按实时群名单核验，不按显示名匹配。`allowedUsers` 使用本应用的 open_id；只有明确配置 `userIdentities` 的本地 ID 才映射为共享身份，映射需与既有 Owner 一致。未配置时保留原身份。
- 隔离门禁：Claude 需要 `guestCwd`，DSH 需要 `guardUrl` 与 `dsh.installDir`；Worker 写入还要求 `allowWrites` 与 `isolatedWorkspaceRoot`。隔离不达标时 Job 失败，不调用模型。

### 建队与派单

团队由群内 `/collab create manager=<bot> workers=<a,b> reviewers=<c,d>` 预览，创建者本人 `/collab confirm <proposalId> <token>` 确认；Owner 唯一且不可变，Manager 单选，Worker/Reviewer 多选，可按群独立配置。也可以用 `/collab dispatch <需求>`（Manager 生成计划）或 `/collab plan <JSON>`（受校验计划）；`/collab status`、`pause`、`resume`、`cancel` 管理项目。

- 建队后，Owner 在群内向当前 Manager 发送文字即可发起协作，例如「请设计邀请活动，由甲助手负责输出方案，乙助手负责独立审查」。成员用本群实际显示名。明确分工、禁止执行和文字确认由规则判断；规则拿不准时由当前 Manager 以独立无工具会话做语义判定，只能建议确认或回到普通会话，不能授权派单，不从引用推断授权。已建队群的普通文字会话不再通过 `ask_peer` 隐式派单。未建队或未启用不受影响。
- `/collab mode` 查看本群偏好。自然语言请求在谨慎、智能（默认）、主动模式下均须确认后才能派单。明确团队指令或有效分工直接出确认卡；主动模式也可直接建议协作处理明确要求执行的复杂任务。讨论、评估、否定执行不触发协作。
- 同话题的普通回答和故障追问交给 Manager 续聊，不把引用或历史当作新任务。其他候选请求由独立会话判定（超时 20 秒）；只有明确值得分工且信息完整时才建议协作。新请求信息不足、判定失败或拿不准时，回到普通会话，不生成待确认卡。已有协作提案的补充不能因判定失败转成单人执行。
- 回查原文时兼容句首、句尾的本机器人提及，包括 SDK 只返回提及名称的情况。其他提及和需求正文仍须匹配。
- 确认卡 30 分钟内有效，只接受发起人在原卡片选择「启用团队协作」「仅由 Manager 处理」「暂不执行」。当前话题唯一待确认提案也可以回复「开始吧」。若卡片提示缺少必要信息，选择团队后先在原话题回复「补充：…」，确认新卡后才派单。原消息被编辑、撤回或无法读取时不执行；可用「改成…」更新唯一提案。团队配置变化需重新确认。只使用当前文字与同话题主动补充的提案原文，不自动传递附件、引用或其他会话上下文。
- 在原话题向 Manager 追问「为什么阻塞了」「谁在处理」「进度怎么样」时，只读当前团队与话题的项目记录。无法唯一匹配就提示查原进度卡，不从引用文字重新派单。群消息禁用 Orca 编排入口，不影响本地终端。

### 计划与调度

- Manager 规划最多运行 5 分钟。整份计划校验通过后，项目、工作项、依赖和首批任务在同一事务中创建。调度仅从可执行任务中选取候选，暂停或预算不足的项目不会占住队首。关停时停止领取，归还尚未启动的任务和未发送的分片，释放对应预留预算，等待在途执行和投递结算。
- 同一 Bot 可并行执行至多 `maxConcurrency` 个工作项，仍受团队、仓库和预算约束。调度器通过共享数据库旁的 `.wake` 文件时间戳唤醒同机进程，不传任务内容。空闲时逐步延长轮询间隔至基准的 8 倍，通知缺失时靠轮询补偿。简单的当日指标、天气查询和短追问直接进入普通会话，复杂请求仍按群协作模式判定。
- 确认后先登记唯一执行权，再规划并在建项事务中绑定提案。若在确认与建项之间进程中断，Manager 恢复后会在规划心跳过期时将进度卡标为「规划中断」，不自动重放，也不接受迟到的规划结果；先核对 `/collab status` 再决定是否重发。正式项目由 Runner 接力，单轮冻结文本合计上限 200,000 字节，超限或校验失败不按截断结果通过。自然语言项目按已验收版本分页投递正文；命令派单保留原有汇总。

### 权限与委托

- 正式协作采用 Manager 分级委托，不复用个人访客审批。规划仅拆解任务；执行和审查仅开放独立任务目录、随任务传入的冻结正文和运行时支持的公开网页工具。仅启用写隔离的 Worker 能新建文本草稿，Reviewer 只读。个人消息、跨目录文件、敏感路径、改云文档和主动外发不在委托范围内，默认拒绝，不弹访客卡。
- 需要额外读取飞书文档时，仅受理项目原始需求明确列出的文档链接。Manager 复核当前项目、成员、租约和授权，仅在缺少授权时私聊 Owner，按原卡选择本次、项目、团队、本群 Manager 或拒绝。仅转授指定文档只读权限，内容可能进入群内成果。拒绝或超时后本项目不再询问同一文档。项目结束不再可用；团队授权绑定团队配置版本，Manager 授权绑定本群管理任期，换 Manager 作废。可在原私聊卡撤销持续授权。进度卡执行记录只展示脱敏审批事件。

### 成果与审查

- Worker 可直接回复纯文本正文，或在本轮目录通过 `collab_write` 新建完整文本并仅回复 `交付文件：result.md`（也可用中文文件名）。不按文件时间或目录顺序猜终稿。声明缺失文件、路径越界、内容为空或校验失败会中止送审。
- 成果冻结：Worker 产出按团队/项目/工作项/尝试冻结并校验 sha256；Reviewer 只读校验后给出 `PASS / REWORK / BLOCKED`，满足审查要求后才 `ACCEPTED`。
- 若交付内容要求精确匹配，在工作项设置 `exactOutput`（非空字符串）。系统核对完整冻结原文，包括空白；不匹配不得通过，不能用 JSON 内的某个字段替代。未设置时只走常规审查。
- Reviewer 空回复、推理耗尽或无有效结论时按该 Job 剩余重试次数（默认 2）换会话复审，失败运行单独结算，不扣整改。Owner 可向本群 Manager 发 `/collab recover <projectId>`：从审查执行异常或经核实误送说明导致整改耗尽的项目新开复审轮次。保留历史结果，只返还可核实的误送次数；不能跳过正常业务退回。直接依赖全部通过后，下游执行与审查收到已验收全文（前置材料合计最多 200,000 字节，不截断）。

### 进度、交付与对账

- 新确认的团队卡由 Manager 就地更新：按钮回调先返回核对状态，随后按实际工作项、审查、整改和投递结果刷新。原发起人可展开详情、暂停/继续调度、二次确认取消或查看执行记录。暂停不强杀在途调用；规划中取消阻止后续建项。只有所有成果分片确认投递后才显示已交付。
- 进度卡复用提案记录，只有启用进度跟踪的新卡参与恢复；重启不重派任务。按卡串行更新，临时错误有限退避，持续失败在原话题提醒一次。卡片故障不阻塞工作流和成果投递。
- 交付：项目验收后分片写入 Outbox；仅必要分片全部确认后才标记 `DELIVERED`。未知回包保留 `unknown` 等待对账，不盲目重发；重启只自动投递仍处于 `pending` 的分片，不重跑已冻结成果。
- 从该群当前 Manager 发起 `/collab dispatch` 或 `/collab plan`，仅 Manager 投递结果。`/collab status` 列出异常分片。Owner 核对话题后用 `/collab reconcile <outboxId> confirmed <messageId>` 确认送达，或确认未送达后用 `/collab reconcile <outboxId> not_found` 重新排队。未知结果不会直接重发。
