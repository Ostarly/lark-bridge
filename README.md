# lark-bridge

飞书 / Lark 私聊或群 `@` 消息 → 本机 coding agent（DSH / Claude Code）→ 飞书流式卡片回复。默认是 DSH（DeepSeek Harness，`dsh --profile headless --json`）；每个 profile 固定选一个 agent。

思路参考 [lark-coding-agent-bridge](https://github.com/zarazhangrui/lark-coding-agent-bridge)：复用它的飞书通道层
（`@larksuite/channel`，长连接 WebSocket + 归一化消息 + 流式卡片），agent 侧默认接 DSH，也可接 Claude Code。

## 前置

- macOS，Node.js >= 24（使用内置 `node:sqlite`）
- 默认 agent 需要已安装 DeepSeek Harness.app；用 Claude Code 的 profile 需要对应 `claude` CLI（本机已登录/可用）
- 飞书开放平台应用（自建应用）已开启：
  - **机器人**能力
  - **事件订阅**方式「长连接」，订阅 `im.message.receive_v1`
  - 权限：`im:message`（接收消息）、`im:message:send_as_bot`（以应用身份发消息）
  - 多 bot 协作还需要：`im:message.group_at_msg.include_bot:readonly`（接收其它 bot @ 本 bot 的消息）和 `im:chat:read`（列出群内 bot）；发布版本后生效
  - 想自动识别 owner 再加「获取应用信息」权限；加不了就在 config 里填 `ownerOpenId`
  - 应用版本已发布

## 配置

状态目录：`~/.lark-dsh-bridge/`（不入 Git）

```bash
mkdir -p ~/.lark-dsh-bridge
cat > ~/.lark-dsh-bridge/config.json <<'EOF'
{
  "appId": "cli_xxx",
  "appSecret": "填你的 App Secret",
  "domain": "feishu",
  "workspace": "/path/to/your/project",
  "agent": "dsh",
  "permissionMode": "workspace-write",
  "dsh": {
    "provider": "magpie",
    "model": "nag-lumosolo/deepseek-flash"
  },
  "guest": {
    "approvalTimeoutMs": 120000
  },
  "timeouts": {
    "idleMinutes": 30,
    "maxTurnMinutes": 240
  },
  "attachments": {
    "maxInboundMb": 50,
    "maxOutboundMb": 50,
    "maxTotalMb": 100,
    "maxPerMessage": 10,
    "ttlDays": 7
  },
  "notify": { "groupOnFinish": "all" },
  "relay": {
    "enabled": true,
    "timeoutMs": 300000,
    "maxDepth": 2,
    "maxResponseChars": 12000,
    "maxTaskChars": 1500
  },
  "linear": {
    "enabled": false,
    "team": "Your Team",
    "project": "Your Bot Project",
    "assignee": "none",
    "resultExcerptChars": 1500
  }
}
EOF
chmod 600 ~/.lark-dsh-bridge/config.json
```

- `permissionMode`：DSH 本人任务的权限模式（默认 `workspace-write`）；Claude 的本人任务固定使用各自的全量权限模式；访客对本机始终只读。
- 可选 `ownerOpenId`：`ou_...`。不填时启动时通过飞书「获取应用信息」接口自动识别应用 owner；
  两者都拿不到时，bot 会把收到的发送者 open_id 写进日志但不会执行，把日志里的 open_id 填回 `ownerOpenId` 再重启即可。
- `agent`：`dsh`（默认）/ `claude`；一个 profile 固定一种 agent。Claude 的配置见下文「多 Agent」。
- 可选 `dsh.executable` / `dsh.installDir` / `dsh.appDir`：自动找 `DeepSeek Harness.app`，找不到时手动指定。
- 可选 `larkCli`：`lark-cli` 可执行文件路径（默认从 PATH / Homebrew 自动找）。
- 可选 `guest.approvalTimeoutMs`：授权卡等待时长（毫秒，默认 120000）。
- 可选 `guest.openAllGroups`：默认 `true`，所有群默认开启访客只读（无需逐群 `/allow group`）；可用 `/revoke group` 把单个群加入不可读例外，设为 `false` 可恢复逐群开关。
- 可选 `guest.autoApprove`：按「群 + 访客 openId」免授权的白名单数组（字段 `chatId`、`openId`、`label`）。命中后该访客在该群的本地文件读取、飞书文档读取与修改免单独审批；飞书消息仍走出口审计。不能写本地文件或发送附件。
- `dsh-home` 自动创建在对应 profile 的状态目录下。首次启动链接 `~/.dsh/settings.yaml` 和 `~/.dsh/.env`；DSH 导入设置后会生成 `settings.yaml.imported`，桥不再重复链接旧设置。重启仅维护 headless patch 里的默认模型和桥守卫，保留 DSH 写入的供应商及其他配置。无法解析已有 patch 时停止启动，不覆盖原文件。
- 可选 `timeouts`：`idleMinutes`（无 agent 输出多久算卡住，默认 30）与 `maxTurnMinutes`（整轮上限，默认 240）；`0` 关闭对应超时。触发后卡片显示“已超时”，并继续处理排队消息；等待本人授权时暂停空闲计时。
- 可选 `attachments`：入站/出站单文件上限（默认 50MB）、入站单消息总量上限（默认 100MB）、单消息最多附件数（默认 10）、附件保留天数（默认 7）。
- 可选 `notify.groupOnFinish`：`all`（默认，done/error/timeout/interrupted 都通知）、`success`（仅成功）、`off`。
- `relay`：bot 间协作（见下文）。默认开启；`peers` 可选（bot 名称白名单或 `["*"]`），不填时自动使用本机 `relay-peers/` 注册表里其它桥 bot 的名称。`secretFile` 可选，默认 `<根目录>/relay.secret`（多机部署时复制同一个 secret）。
- `collaboration`：多 Bot 团队协作（见下文「多 Bot 团队协作」）。默认关闭；启用后才创建/打开协作 SQLite、Runner 与 Outbox 投递。
- `linear`：Linear issue 同步（见下文）。不配置即关闭；每个 profile 配置自己的 `team` / `project`（或 ID），同一团队下每个 bot 一个 Project。API key 放 `~/.lark-dsh-bridge/linear.secret`（600）或环境变量 `LINEAR_API_KEY`（密钥不写入仓库）。
- **多 bot / profile**：默认 profile 使用 `~/.lark-dsh-bridge/`；其它 bot 使用 `~/.lark-dsh-bridge/profiles/<name>/`（独立 config、会话、群访客开关、日志、dsh-home，可各自选 agent）。启动时用 `--profile <name>`（或环境变量 `LARK_BRIDGE_PROFILE`）选择；`default` 保持现有状态目录不动。

## 运行

```bash
cd lark-bridge
npm install
node bin/lark-bridge run                # default profile
node bin/lark-bridge run --profile claude
```

启动后在飞书私聊 bot 发一句话即可。默认仅本人可触发（按 app owner / ownerOpenId），群聊需 `@bot`；本人可在群里用 `/allow group` 开启访客只读。

群聊中 bot 的所有回复（包括命令回复与卡片）都会以**话题（thread）**形式挂在触发消息下方，不在群主聊天流里直接回复；会话按话题根消息隔离。

## 多 Agent（Claude Code）

每个 profile 的 `config.json` 用 `agent` 选择固定 agent。Claude 的 **本人**任务按 cc-connect 习惯给全量权限；**访客**任务用干净配置 + PreToolUse hook + 桥 MCP 做只读隔离与逐次授权，Bash/shell 一律禁用。所有 profile 共用同一个 `relay.secret` / `relay-peers/` / `linear.secret`，所以 P4 协作和 P5 Linear 对 DSH / Claude 一视同仁。

**Claude Code profile**

```jsonc
"agent": "claude",
"claude": {
  "executable": "~/.local/bin/claude",  // 可选；默认从 PATH / 常见路径找
  "configDir": "~/.claude",             // 可选；owner 使用的用户配置目录
  "model": "..."                        // 可选；不填则沿用 ~/.claude/settings.json 的 model
}
```

- 本人：使用用户的 `~/.claude` 配置与 skills/plugins，`--permission-mode bypassPermissions`；通过桥 MCP 额外获得 `send_attachment` / `list_peers` / `ask_peer` / `feishu_*` / `read_file` 等工具。
- 访客：`CLAUDE_CONFIG_DIR` 指向 profile 下的干净 `claude-guest/`（不含用户 skills/plugins/CLAUDE.md），settings 仅包含我们的 PreToolUse hook；工具白名单为 `Read,Glob,Grep,WebSearch,WebFetch,TodoWrite,Skill`，Bash/Write/Edit 等不存在且会被 hook 拒绝。访客进程跑在 `guest-cwd/`，读取本人目录须用绝对路径并经过授权。
- 访客认证：桥会读取 `~/.claude/settings.json` 的 `env`（如 `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_BASE_URL`）传给访客进程。若你的 Claude 只把登录态放在 Keychain、没有任何 env，访客 Claude 可能无法认证，需要改用 env token 方式。
- 会话用 `--resume <sessionId>` 恢复；Claude 的 stream-json 带逐 token 文本增量，卡片正文实时流式；费用由桥用 Magpie `/v1/models` 单价 × token usage 计算（与 DSH 同口径，不采用 Claude Code 对非 Anthropic 模型按 Opus 档兜底的 `total_cost_usd`）。
- 钩子超时 300s、MCP 工具超时 600s，足够等待本人授权和 P4 `ask_peer`。

**桥 MCP 工具**

Claude owner 和访客都由同一个 stdio MCP server 提供工具：
- 只读：`read_file`、`glob`、`grep`、`feishu_read_doc`、`feishu_search_messages`、`feishu_read_message`、`get_recent_notices`。
- 受控文档修改：`feishu_update_doc`（见下方访客规则）。
- 仅本人：`send_attachment`、`list_peers`、`ask_peer`。
- 访客的本地文件读取、飞书文档、飞书消息都会调用同一个 guard 授权链路；DSH 继续使用原来的 guard 插件 + 同名工具。

## Bot 间协作（P4）

默认开启。本机多个桥 profile 共用 `relay.secret` 和 `relay-peers/`，同一群里的 bot 可以通过 `list_peers` / `ask_peer`（Claude 走桥 MCP）互相派任务，请求和回复以 @ 对方 bot 的文本消息在同一个话题里完成。

- **飞书前置**：两个应用都需要发布 `im:message.group_at_msg.include_bot:readonly`（接收其它 bot @ 本 bot 的消息）和 `im:chat:read`（列群内 bot）；目标 bot 所在群还需要本人 `@目标bot /allow group`。发起方本人任务不需要本群开启。
- **签名**：请求/回复正文末尾附 HMAC 签名和元数据（发送方、token、过期时间、协作链、正文 hash）。签名用不可见的 Unicode tag 字符编码，聊天界面不显示，也不会进入 agent prompt 或卡片；接收端验签后剥离。旧的可见签名仍可解析，但新消息统一发隐藏格式——**参与协作的 bot 需要升级到同一版本**。
- **调用方式**：本人可在 DSH 的工具里使用 bridge 插件，在 Claude 里使用桥 MCP，或 shell 运行 `lark-bridge relay ask --to <bot 名> --message "..."`；`lark-bridge relay peers` 查看可协作列表。Claude 优先用 MCP 工具，Bash 工具有 120 秒超时。
- **方向与权限**：两边 bot 都在同一群且都有 `include_bot` 后，双向都可协作；但每次都要以目标 bot 所在群已 `/allow group` 为前提。`/revoke group` 可关闭访客使用。
- 协作请求是本人会话的延伸，不会递归超过两层；每个协作任务的卡片会带「协作」标签。

## 多 Bot 团队协作

`collaboration.enabled` 默认 `false`。启用后各 profile 须显式配置相同的 `dbPath`、`artifactsDir`（默认各自位于 profile 状态目录中，不共享），注册本机 Bot，并由后台 Runner 领取本 Bot 的 Worker/Reviewer Job、通过独立会话执行，Outbox 按分片顺序投递到原话题。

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

团队由群内 `/collab create manager=<bot> workers=<a,b> reviewers=<c,d>` 预览，创建者本人 `/collab confirm <proposalId> <token>` 确认；Owner 唯一且不可变，Manager 单选，Worker/Reviewer 多选，可按群独立配置。也可以用 `/collab dispatch <需求>`（Manager 生成计划）或 `/collab plan <JSON>`（受校验计划）；`/collab status`、`pause`、`resume`、`cancel` 管理项目。

- 各应用的 open_id 不通用。每个 profile 按自己视角填写 `botOpenIds`，建队/确认/调角色均按实时群名单核验，不按显示名匹配。`allowedUsers` 使用本应用的 open_id；只有明确配置 `userIdentities` 的本地 ID 才映射为共享身份，映射需与既有 Owner 一致。未配置时保留原身份。
- 建队后，Owner 在群内向当前 Manager 发送文字即可发起协作，例如「请设计邀请活动，由甲助手负责输出方案，乙助手负责独立审查」。成员用本群实际显示名。明确分工、禁止执行和文字确认由规则判断；规则拿不准时由当前 Manager 以独立无工具会话做语义判定，只能建议确认或回到普通会话，不能授权派单，不从引用推断授权。已建队群的普通文字会话不再通过 `ask_peer` 隐式派单。未建队或未启用不受影响。
- Manager 规划最多运行 5 分钟。整份计划校验通过后，项目、工作项、依赖和首批任务在同一事务中创建。调度仅从可执行任务中选取候选，暂停或预算不足的项目不会占住队首。关停时停止领取，归还尚未启动的任务和未发送的分片，释放对应预留预算，等待在途执行和投递结算。
- 同一 Bot 可并行执行至多 `maxConcurrency` 个工作项，仍受团队、仓库和预算约束。调度器通过共享数据库旁的 `.wake` 文件时间戳唤醒同机进程，不传任务内容。空闲时逐步延长轮询间隔至基准的 8 倍，通知缺失时靠轮询补偿。简单的当日指标、天气查询和短追问直接进入普通会话，复杂请求仍按群协作模式判定。
- `/collab mode` 查看本群偏好，`/collab mode 谨慎`（cautious）总是先确认协作，`智能`（smart，默认）明确分工直接派单、模糊请求先确认，`主动`（proactive）也可直接派发已明确要求执行的复杂任务。讨论、评估、否定执行不触发协作。需要逐单授权时用谨慎模式。
- 语义判定会额外消耗一次推理（超时 20 秒），不要求命中固定请求词。判定失败时先询问，不自动执行。简单问候、禁止执行、明确单人处理、明确派单和命令不需要这次推理。
- 确认卡 30 分钟内有效，只接受发起人在原卡片选择「启用团队协作」「仅由 Manager 处理」「暂不执行」。当前话题唯一待确认提案也可以回复「开始吧」。若卡片提示缺少必要信息，选择团队后先在原话题回复「补充：…」，确认新卡后才派单。原消息被编辑、撤回或无法读取时不执行；可用「改成…」更新唯一提案。团队配置变化需重新确认。只使用当前文字与同话题主动补充的提案原文，不自动传递附件、引用或其他会话上下文。
- 新确认的团队卡由 Manager 就地更新：按钮回调先返回核对状态，随后按实际工作项、审查、整改和投递结果刷新。原发起人可展开详情、暂停/继续调度、二次确认取消或查看执行记录。暂停不强杀在途调用；规划中取消阻止后续建项。只有所有成果分片确认投递后才显示已交付。
- 进度卡复用提案记录，只有启用进度跟踪的新卡参与恢复；重启不重派任务。按卡串行更新，临时错误有限退避，持续失败在原话题提醒一次。卡片故障不阻塞工作流和成果投递。
- 正式协作采用 Manager 分级委托，不复用个人访客审批。规划仅拆解任务；执行和审查仅开放独立任务目录、随任务传入的冻结正文和运行时支持的公开网页工具。仅启用写隔离的 Worker 能新建文本草稿，Reviewer 只读。个人消息、跨目录文件、敏感路径、改云文档和主动外发不在委托范围内，默认拒绝，不弹访客卡。
- 需要额外读取飞书文档时，仅受理项目原始需求明确列出的文档链接。Manager 复核当前项目、成员、租约和授权，仅在缺少授权时私聊 Owner，按原卡选择本次、项目、团队、本群 Manager 或拒绝。仅转授指定文档只读权限，内容可能进入群内成果。拒绝或超时后本项目不再询问同一文档。项目结束不再可用；团队授权绑定团队配置版本，Manager 授权绑定本群管理任期，换 Manager 作废。可在原私聊卡撤销持续授权。进度卡执行记录只展示脱敏审批事件。
- 确认后先登记唯一执行权，再规划并在建项事务中绑定提案。若在确认与建项之间进程中断，Manager 恢复后会在规划心跳过期时将进度卡标为「规划中断」，不自动重放，也不接受迟到的规划结果；先核对 `/collab status` 再决定是否重发。正式项目由 Runner 接力，单轮冻结文本合计上限 200,000 字节，超限或校验失败不按截断结果通过。自然语言项目按已验收版本分页投递正文；命令派单保留原有汇总。
- 从该群当前 Manager 发起 `/collab dispatch` 或 `/collab plan`，仅 Manager 投递结果。`/collab status` 列出异常分片。Owner 核对话题后用 `/collab reconcile <outboxId> confirmed <messageId>` 确认送达，或确认未送达后用 `/collab reconcile <outboxId> not_found` 重新排队。未知结果不会直接重发。
- 隔离门禁：Claude 需要 `guestCwd`，DSH 需要 `guardUrl` 与 `dsh.installDir`；Worker 写入还要求 `allowWrites` 与 `isolatedWorkspaceRoot`。隔离不达标时 Job 失败，不调用模型。
- 若交付内容要求精确匹配，在工作项设置 `exactOutput`（非空字符串）。系统核对完整冻结原文，包括空白；不匹配不得通过，不能用 JSON 内的某个字段替代。未设置时只走常规审查。
- 在原话题向 Manager 追问「为什么阻塞了」「谁在处理」「进度怎么样」时，只读当前团队与话题的项目记录。无法唯一匹配就提示查原进度卡，不从引用文字重新派单。群消息禁用 Orca 编排入口，不影响本地终端。
- Worker 可直接回复纯文本正文，或在本轮目录通过 `collab_write` 新建完整文本并仅回复 `交付文件：result.md`（也可用中文文件名）。不按文件时间或目录顺序猜终稿。声明缺失文件、路径越界、内容为空或校验失败会中止送审。
- Reviewer 空回复、推理耗尽或无有效结论时按该 Job 剩余重试次数（默认 2）换会话复审，失败运行单独结算，不扣整改。Owner 可向本群 Manager 发 `/collab recover <projectId>`：从审查执行异常或经核实误送说明导致整改耗尽的项目新开复审轮次。保留历史结果，只返还可核实的误送次数；不能跳过正常业务退回。直接依赖全部通过后，下游执行与审查收到已验收全文（前置材料合计最多 200,000 字节，不截断）。
- 成果冻结：Worker 产出按团队/项目/工作项/尝试冻结并校验 sha256；Reviewer 只读校验后给出 `PASS / REWORK / BLOCKED`，全部主张通过后才 `ACCEPTED`。
- 交付：项目验收后按 `chunkText` 分片写入 Outbox；仅必要分片全部确认后才标记 `DELIVERED`。未知回包保留 `unknown` 等待对账，不盲目重发；重启只补投未确认分片，不重跑已冻结成果。

## Linear 连接器（P5）

在 profile 的 `config.json` 配置 `linear`（`team` / `project`，或对应 ID），API key 放在 `~/.lark-dsh-bridge/linear.secret`（600）或环境变量 `LINEAR_API_KEY`，不写进仓库。每个 bot 使用自己的 Project；本人任务创建 issue，协作子任务挂在父 issue 下，Linear 只单向同步、不把评论写回飞书。

`lark-bridge linear discover` 可列出可用的 team/project；`lark-bridge linear test` 测连通性。未终态 issue 存在 `linear-pending.json`，桥重启后会对账；卡片和写入 Linear 的 footer 费用同样来自 Magpie / provider 单价。

## GitHub / GitLab 仓库凭据

`bin/lark-bridge-git` 按仓库匹配 token，配置保存在 `~/.lark-dsh-bridge/git-tokens.json`（600，不入库；兼容读取旧 `github-tokens.json`）。规则支持 `<host>/<path>`（优先）、`<host>/*`、`<host>/<group>/*`、`*`；GitHub 仓库可省略 `github.com/`。

```bash
bin/lark-bridge-git set github.com/Ostarly/lark-bridge --token-file ~/.lark-dsh-bridge/github.token
bin/lark-bridge-git set gitlab.sitinai.com/ai/velvet-room --token-file <token-file>
bin/lark-bridge-git list
bin/lark-bridge-git resolve --repo Ostarly/lark-bridge     # 只显示命中的规则，不打印 token
bin/lark-bridge-git whoami --repo gitlab.sitinai.com/ai/velvet-room
bin/lark-bridge-git gh --repo Ostarly/lark-bridge -- pr view 38
bin/lark-bridge-git glab --repo gitlab.sitinai.com/ai/velvet-room -- mr list   # 需本机有 glab
bin/lark-bridge-git api --repo gitlab.sitinai.com/ai/velvet-room -- GET /projects/ai%2Fvelvet-room/merge_requests
```

- `--repo` 省略时从当前目录的 git origin 识别；支持 https/ssh 地址和 `host/group/project`。
- `gh` / `glab` / `run` 子命令自动注入对应平台环境变量（GitHub：`GH_TOKEN` / `GITHUB_TOKEN` / `GH_REPO`；GitLab：`GITLAB_TOKEN` / `GL_TOKEN` / `GITLAB_HOST`），不把 token 写到命令行或输出。`glab` 可执行文件查找顺序同 `gh`（`LARK_BRIDGE_GLAB`、`~/.lark-dsh-bridge/bin/glab`、PATH）。
- 没有 `glab` 时用 `api` 子命令直接调 GitLab REST API（自动带 `PRIVATE-TOKEN`，只允许请求对应仓库主机或 GitHub API）。
- 旧命令名 `bin/lark-bridge-github` 保留兼容转发（配置仍会被读取）。
- 本人任务的 prompt 已内置该工具用法，切换模型后也不需要重新寻找 token。

## 常驻运行（macOS launchd）

```bash
node bin/lark-bridge service install [--profile <name>]        # 安装并启动（加 --dry-run 只打印 plist）
node bin/lark-bridge service start|stop|status|uninstall [--profile <name>]
node bin/lark-bridge service restart [--profile <name>] [--delay 8]
node bin/lark-bridge service logs [--profile <name>] [-n 80]
```

- 安装后写入 `~/Library/LaunchAgents/com.ostarly.lark-bridge.<profile>.plist`，登录后自启、崩溃自动拉起；日志在 profile 的 `logs/launchd.out.log` / `launchd.err.log`。
- **安装前必须停掉手动运行的同 profile 桥**（例如当前 `node src/main.js` 或 DSH 后台任务）：飞书长连接是集群模式，同一 app 两个连接会分流事件。每个 profile 有 `bridge.lock` 单实例锁防止双开。
- 多 bot 时每个 bot 一个 profile + 一个 launchd 服务，互不影响。
- 运行时会把正在执行的 run 写入 `active-runs.json`；桥崩溃/重启后会清理遗留 agent 进程，并尽量把旧卡片更新为“任务已中止（桥重启）”。
- **重启用 `service restart`**：它起一个 detached 的短命 shell，延迟若干秒后执行一次 `launchctl kickstart -k`，先让当前回复发出去。不要用 `launchctl submit` 安排重启：`submit` 创建的任务会被 launchd 保活，反复执行 kickstart 会让桥陷入重启循环。

## 命令

| 命令 | 作用 |
|---|---|
| `/new` | 清空当前会话上下文（工作目录不变） |
| `/status` | 查看会话、目录、角色、运行状态 |
| `/model`（仅本人） | 先选当前会话、本群默认或全局默认，再选模型；更改默认值不覆盖已有单会话设置。可清除会话或本群覆盖，恢复跟随上级默认（优先级：单会话覆盖 > 本群默认 > 全局默认 > 运行时默认；DSH 选项来自 `~/.dsh/settings.yaml` 当前 provider 的 `models`，Claude 选项来自 `~/.claude/settings.json` 的 `modelPicker.options`；`/status` 显示当前模型和来源） |
| `/cron list`（仅本人） | 查看内置定时任务：id、名称、启停、cron 表达式、动作、目标会话、上次运行状态 |
| `/cron run <id>`（仅本人） | 立即执行一次定时任务（不改变下次调度时间） |
| `/cron enable <id>` / `/cron disable <id>`（仅本人） | 启用 / 停用定时任务（写回 `cron-jobs.json`） |
| `/cron history [id]`（仅本人） | 查看最近 10 条定时任务执行历史（成功/失败/跳过/中断） |
| `/stop` | 停止当前 scope 正在运行的任务，并清空排队消息 |
| `/help` | 帮助 |
| `/cd <路径>`（仅本人） | 切换工作目录并重置会话 |
| `/allow group`（仅本人） | 开启当前群的访客只读使用 |
| `/revoke group`（仅本人） | 关闭当前群的访客只读使用 |
| `/approve <编号> [round]`（仅本人） | 允许访客的一次访问 / 本轮同类允许（与授权卡按钮等价） |
| `/deny <编号> [round]`（仅本人） | 拒绝本次 / 本轮拒绝（本轮后续不再弹授权卡） |
| `/linear <标题> <任务内容>`（仅本人） | 在当前 bot 的 Linear Project 建一个 Todo 任务，不执行 agent；标题含空格时用引号或用 `标题 \| 内容` 写法；任务内容用换行、`;` 或空格包围的 `/` 分隔时会自动创建子任务 |

## 内置定时任务（cron）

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

- `schedule`：标准 5 段 cron（分 时 日 月 周，支持 `*`、列表、范围、`/步长`）；周字段 `0`/`7` 都是周日。
- `action: "prompt"`：把 `prompt` 以本人身份排进目标会话的执行队列，走同一套流式卡片 / 超时 / 费用逻辑；每次从新会话开始、不创建 Linear issue、不发群完成通知。
- `action: "exec"`：在 `cwd`（默认 `config.workspace`）下用 `/bin/zsh -lc <command>` 执行；`notify` 控制成功时如何回消息：`output`（默认，stdout 非空才发一般消息）、`always`（有输出就发）、`error`（成功不打扰）。失败时总会把错误摘要发到目标会话。
- `chatId`：结果要发到的飞书会话（`oc_...`；私聊也以 `oc_` 开头）；`chatType` 可选 `p2p`（默认）或 `group`，`group` 时卡片带群名、prompt 任务仍不会发群完成通知。
- `timeoutMinutes`：任务超时时间（默认 30 分钟）。exec 超时会杀掉整个进程组；prompt 任务会作为任务级 maxTurn 超时传给 bridge，收到模型最终回答后仍监控到进程退出。
- `dependsOn`：可选，依赖任务 id 数组。按下游「上个计划时刻之后、本次计划时刻及之前」最近一次上游计划执行匹配（最多回看 7 天）。例：10:10 的面板要求同批次 10:00 状态表成功；其他批次或手动成功不能代替。无对应记录、循环依赖、失败、停用或缺失时阻塞并通知；手动 `/cron run` 要求依赖最近成功且不在运行或等待中。
- 等待依赖或并发名额的任务尚未启动，`pendingDueAt` 落盘，每轮（含重启后）按当前计划复核。原时刻不再符合计划、超过 7 天或已有更新批次时，旧等待项记为 `skipped` 并注明原因；只对最新有效批次重新检查错过策略及依赖。等待时拒绝手动重复触发。已启动的任务按下述中断规则处理。
- `misfirePolicy`：错过触发（休眠/重启/卡顿）时的策略，默认 `latest`（补跑最近一次，最多回看 7 天）；`skip`（超过约 90 秒的错过直接跳过并记历史）；`withinWindow`（配合 `maxDelayMinutes`，默认 30，超出窗口则跳过）。
- `expectPattern`：可选，仅 prompt 任务。任务成功结束但最终输出不匹配该正则时，按失败处理并记录原因。
- 触发语义：每 20 秒检查一次，记录 `cron-state.json` 里每个任务上次已消费的调度时刻；同一任务不会并发，自动和手动触发共用全局并发上限（默认最多 3 个），超出会顺延/拒绝。进程重启时，上次仍在 `running` 的任务会标记为中断失败，不会自动重跑。
- 通知与执行结果分开：已成功的任务不会因卡片更新或消息投递失败而阻塞下游；`/cron history` 标注「通知异常」，具体错误见历史 `notificationErrors`。初始卡片未能发送时，prompt 不会启动。
- 状态与日志：`cron-state.json` 记录 `lastRunAt`、`lastStatus`（ok/error/running）、`lastError`、`lastDueAt`；`cron-history.json` 记录最近 200 条执行历史（ok/error/skipped/blocked/interrupted）；运行细节写入 `logs/bridge-YYYYMMDD.log`。
- 没有 `cron-jobs.json` 时调度器为空转，不报错。`.enabled: false` 或 `/cron disable` 的任务到点不执行，但调度基线会继续前移，重新启用不会补跑停用期间的任务。

## 群聊访客只读

默认所有群都允许群成员 `@bot` 以**访客只读**方式使用；`/revoke group` 可以把单个群加入不可读例外。配置 `guest.openAllGroups: false` 可恢复「默认只有本人可触发、逐群 `/allow group` 开启」。

- **本人**：全量读写，与私聊一致。
- **访客**：本机只读；DSH 以 `read-only` 沙箱运行，Claude 用干净配置+PreToolUse hook；两者都禁止 Bash/shell 和本机写入，飞书文档修改由 Guard 单独处理。
- **本地文件**：访客调用 DSH 的 `read` / `read_image` / `glob` / `grep`，或 Claude 的 `Read` / `Glob` / `Grep` / `view_image` 时，读取访客自己消息里发送的附件（下载到本轮附件目录）免授权；其它本机读取按路径和工具判断，工作区普通文件等低风险请求可自动放行，其余向本人私聊发送授权卡（显示访客、群、请求、工具与参数），按钮为「允许本次 / 本轮都允许 / 拒绝本次 / 本轮拒绝」；120 秒未处理自动拒绝。也可私聊 `/approve <编号> [round]`、`/deny <编号> [round]`。本轮放行按类型独立生效（读文件 / 读文档 / 改文档 / 消息检索及全文 / 群内发文件互不连带）；**本轮拒绝**会拒绝本轮后续所有数据访问请求，不再生成授权卡，并让其它挂起的授权卡失效。
- **飞书文档**：访客通过 `feishu_read_doc` 工具（DSH 插件或桥 MCP）读取。支持 `docx` / `doc` / `wiki`（自动解包底层类型）/ `sheets`（支持 `?sheet=` 与 `?range=`）/ `base` / `slides` / `mindnotes` / `minutes` / `file` 链接；访客在自己消息里发出的文档链接、文档协作者包含该群、或链接分享为组织内可读/公开可读时自动放行；否则向本人发起授权。判断用本机 `lark-cli` 的本人 user 身份查询。
- **飞书文档修改**：`feishu_update_doc` 仅支持 docx 或指向 docx 的 wiki。`title` 单独更新页面根块；`replacements` 只匹配原始正文，不跨提及等非文本元素。重叠取最靠前、同起点最长的原文。正文分页异常时不写入，已写入部分块时报告部分完成。访客自己发来或已向群开放的文档免单独审批，其它文档默认需本人批准修改。
- **飞书消息**：`feishu_search_messages` 返回摘要和消息 ID；`feishu_read_message` 按 ID 展开正文及话题回复。引用历史消息只可原样使用该条消息的 `message_app_link`（保留全部参数），不按 ID 拼接，不用正文链接或父消息链接代替。摘要缺链接时在权限内按 ID 回查；已删除、无权或仍缺链接则注明「未取得原消息链接」，只列可公开的群名、时间、发送人和检索关键词。访客结果脱敏并做出口审计，敏感或无法完整审计时转本人授权。`get_recent_notices` 按需读取当前聊天最近 7 天的定时通报（最多 3 条）。
- **会话隔离**：访客会话按「群 + 话题 + 用户」独立，不与本人共用上下文；卡片顶部带「访客只读」标签，等待授权时状态变为「等待本人授权」。
- **前置授权**：本机 `lark-cli` 需绑定本人 user 身份并授权以下 scope：`docs:permission.member:retrieve`、`docs:permission.setting:read`、`search:message`；文档读取另需 `docx:document:readonly`、`sheets:spreadsheet:read`、`wiki:node:retrieve`（`base` / `slides` / `minutes` / `mindnotes` / `file` 按 CLI 返回的 missing scope 补授权）。命令：
  ```bash
  lark-cli auth login --scope "docs:permission.member:retrieve docs:permission.setting:read search:message"
  ```
  未授权时「共享文档免授权」和「搜索本人消息」会失败（本地文件读取授权不受影响）。

### 限定业务授权（可选，默认关闭）

在对应 profile 的状态目录中单独管理 `business-grants.json`（当前服务用户持有的普通文件，权限 600）。例：

```json
{"grants":[{"appId":"cli_example","chatId":"oc_group","senderId":"ou_member","projectKey":"meego_space_key","actions":["status","transition","naming"]}],"meegleProfiles":{"oc_group":"zhangqi"}}
```

仅匹配本应用视角的真人 open_id、已开启访客访问的原群、指定业务和指定 Meego 空间。`meegleProfiles` 可按群指定 `meegle --profile <name>`，让该群所有授权的流转都走指定账号（profile 名称只允许字母、数字、下划线、连字符）；未配置时使用本机当前 profile。没有通配符，不授予 Shell、私人消息搜索、通用 Meego API 或主人权限。变更文件后按请求重新核对，关群或撤权可阻止下一次操作；已发出的请求不能撤销。

- `确认项目状态`：从本群保留的通报中按 `daily-report` 查找最近 24 小时的最新日报，核对提审未流转清单。流转草稿绑定生成时的群账号配置，切换或取消指定账号后需重新生成草稿。依赖已登录的 `meegle` CLI，限定「社交业务线 / Features」及已核实的 iOS 多包 1.0、1.1 模板。
- `流转确认`：在原话题生成草稿，列出匹配的工作项、当前状态、所需前置和目标。仅原发起人可在 15 分钟内点原卡确认或取消，不再请求主人审批。重启后旧卡无效。每步只确认预览中处于进行中的节点，回读不符、日报变化或权限失效立即停止；部分执行不自动回滚，结果不确定不重发。未匹配项、建下一版本和过审不在本授权内。
- `帮我生成项目名称，主题是…`：独立无工具访客会话，仅生成候选，不读历史或写入项目。

## 附件与完成通知

- **接收附件**：本人或群访客发来的图片/文件会下载到 profile 的 `media/<scope>/<messageId>/`，并在任务的 `<attachments>` 里给出本机绝对路径；DSH 可用 `read_image`/`read`，Claude 可用 Read 查看。默认单文件 50MB、单消息 10 个、总量 100MB，超限/失败只在 prompt 里说明并给用户一句提示，不阻塞任务。
- **访客附件**：访客可以发自己的材料；本次 run 的附件读取自动放行，其它本地文件仍要本人授权。访客不能主动发文件。
- **主动发文件/图片**：本人任务里，DSH 可调用 `send_attachment` 工具；Claude 通过桥 MCP 的 `send_attachment` 或 `lark-bridge send --image <路径> --file <路径> [--caption "说明"]`；文件发到当前聊天，群聊中发在当前话题。**私聊直接发送。飞书核验为本人直接发起的群聊任务，回到原消息话题发送附件时整轮免审批，包括助手主动附带的文件和多次发送。桥只核验身份、消息来源和回复目标，不解析指令或匹配文件名。定时任务和 Bot 协作不继承本人直发权限。不能通过附件工具改投其他群。** 单次最多 10 个，单文件 50MB。访客不能主动发文件。
- **完成通知**：任务在群聊结束（done/error/timeout/interrupted）后，会向当前话题发一条 text 消息，并**固定 @ 触发这条任务的人**（本人任务 @ 本人，访客任务 @ 访客）；私聊不发额外通知，斜杠命令不触发。可用 `notify.groupOnFinish` 调整。

卡片使用飞书 Card 2.0：

- **顶部标题栏**：飞书 2.0 标题组件，浅色主题背景 + 标准图标 + 标题（`DSH` / `Claude`）+ 时长标签 + 副标题。运行中蓝色（`time_outlined`），完成绿色（`done_outlined`），出错红色（`warning_outlined`），停止灰色（`stop_outlined`）。
- **实时计时**：标题右侧标签每秒刷新，如 `1m 5s`；结束后显示总时长。
- **副标题**：仅群聊展示（当前群名称）；私聊不展示。
- **正文**：流式展示当前 agent 的回复内容（DSH 按提交的消息块，Claude 逐 token 增量）。
- **执行摘要**：全部成功时显示一行 `本轮执行 · 8 步，全部完成`；有失败时底部默认折叠，标题显示 `⚠️ 本轮执行 · 8 步，1 步失败`，展开后只列出失败步骤的安全分类（如 `⚠️ 第 4 步：执行命令失败（超时）`）。不展示工具入参、本地路径、命令内容、工具结果或原始错误（最多列出 10 条失败，其余只显示数量）。
- **预估费用**：卡片列出模型与 `💰 本次预估费用：$x.xxxxxx`（USD），与 Linear 和任务结果共用一个金额，不是实际扣款。每个 profile 按供应商缓存 `/v1/models` 目录，按需每小时刷新，失败后一分钟可重试。任务启动时固定快照；模型切换仅影响新任务。优先按完整模型 ID 查价，再去掉 `[1m]` 一类上下文后缀查找。
- DSH 逐步累计用量；Claude 优先使用 `result.modelUsage` 分模型计费，包含缓存读写，不与汇总重复计费，不采用 `total_cost_usd`。只有汇总时按 `init` 模型或本轮选择的模型估算。模型缺价、缺少用量或明细与汇总不符时显示“暂不可用”。
- **停止按钮**：运行中卡片最底部有「停止」按钮；点击后终止当前任务（同时清空该会话排队消息），卡片同步变为“任务已中止”（进程退出前显示“正在停止”，关停时的错误事件不会显示为出错）。只有本人或任务发起人（访客）可以点击。

刷新时机：DSH 的 headless `--json` 事件（步骤/思考/工具/文本/最终）；Claude 的 stream-json（含部分文本增量）。DSH 的自动化协议只在消息块完成时暴露文本，所以不是逐字打字机；Claude 有逐 token 文本增量。

长回复（> 12000 字符）卡片会截断，并在卡片结束后补发完整内容（自动分片）。

## 测试

```bash
npm test
```

单测覆盖卡片状态机、DSH/Claude 事件翻译、agent 参数与干净访客配置、PreToolUse hook、桥 MCP、访客授权链路、relay 往返与 Linear 生命周期（用假 CLI / 假网关 / 假飞书，不访问真实模型）。

## 状态文件

| 路径 | 内容 |
|---|---|
| `~/.lark-dsh-bridge/config.json` | 默认 profile 密钥与配置（600） |
| `~/.lark-dsh-bridge/sessions.json` | 各 scope 的 sessionId / cwd |
| `~/.lark-dsh-bridge/access.json` | 已开启访客只读的群列表 |
| `~/.lark-dsh-bridge/logs/bridge-YYYYMMDD.log` | 运行日志 |
| `~/.lark-dsh-bridge/logs/launchd.out.log` / `launchd.err.log` | launchd 模式 stdout/stderr |
| `~/.lark-dsh-bridge/dsh-home/` | 桥专用 DSH_HOME（session 持久化在这里） |
| `~/.lark-dsh-bridge/bridge.lock` | 单实例锁（运行中） |
| `~/.lark-dsh-bridge/active-runs.json` | 运行中任务记录（重启清理用） |
| `~/.lark-dsh-bridge/media/` | 入站附件下载目录（按 TTL 清理） |
| `~/.lark-dsh-bridge/relay.secret` | bot 间协作共享密钥（600，自动生成） |
| `~/.lark-dsh-bridge/relay-peers/` | 本机各桥 profile 注册的 bot 名称（用于自动发现） |
| `~/.lark-dsh-bridge/linear.secret` | Linear personal API key（600，用户提供） |
| `~/.lark-dsh-bridge/linear-pending.json` | 未终态 Linear issue 记录（重启对账用） |
| `~/.lark-dsh-bridge/git-tokens.json` | Git 仓库 → token 规则（600，兼容旧 `github-tokens.json`） |
| `~/.lark-dsh-bridge/bin/gh` | 桥使用的 gh 可执行文件（存在时优先于 PATH） |
| `~/.lark-dsh-bridge/cron-jobs.json` | 内置定时任务定义（用户维护，600） |
| `~/.lark-dsh-bridge/cron-state.json` | 定时任务最近运行状态与调度基线（600） |
| `~/.lark-dsh-bridge/cron-history.json` | 定时任务执行历史（最近 200 条，600） |
| `~/.lark-dsh-bridge/profiles/<name>/` | 其它 bot profile 的状态目录，结构同上 |
| `~/.lark-dsh-bridge/guest-cwd/` | Claude 访客运行的隔离工作目录（避免自动加载本人项目配置） |
| `~/.lark-dsh-bridge/claude-guest/` | Claude 访客干净配置与 hooks（settings 600） |
