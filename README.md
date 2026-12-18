# lark-bridge

飞书 / Lark 私聊或群 `@` 消息 → 本机 DSH（DeepSeek Harness，`dsh --profile headless --json`）→ 飞书流式卡片回复。

思路参考 [lark-coding-agent-bridge](https://github.com/zarazhangrui/lark-coding-agent-bridge)：复用它的飞书通道层
（`@larksuite/channel`，长连接 WebSocket + 归一化消息 + 流式卡片），agent 侧换成 DSH。

## 前置

- macOS，已安装 DeepSeek Harness.app，Node.js >= 20.12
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

- 可选 `ownerOpenId`：`ou_...`。不填时启动时通过飞书「获取应用信息」接口自动识别应用 owner；
  两者都拿不到时，bot 会把收到的发送者 open_id 写进日志但不会执行，把日志里的 open_id 填回 `ownerOpenId` 再重启即可。
- 可选 `dsh.executable` / `dsh.installDir` / `dsh.appDir`：自动找 `DeepSeek Harness.app`，找不到时手动指定。
- 可选 `larkCli`：`lark-cli` 可执行文件路径（默认从 PATH / Homebrew 自动找）。
- 可选 `guest.approvalTimeoutMs`：授权卡等待时长（毫秒，默认 120000）。
- `dsh-home` 自动创建在 `~/.lark-dsh-bridge/dsh-home/`，软链 `~/.dsh/settings.yaml`、`~/.dsh/.env`，
  并生成 headless profile 的模型 patch。
- 可选 `timeouts`：`idleMinutes`（无 agent 输出多久算卡住，默认 30）与 `maxTurnMinutes`（整轮上限，默认 240）；`0` 关闭对应超时。触发后卡片显示“已超时”，并继续处理排队消息；等待本人授权时暂停空闲计时。
- 可选 `attachments`：入站/出站单文件上限（默认 50MB）、入站单消息总量上限（默认 100MB）、单消息最多附件数（默认 10）、附件保留天数（默认 7）。
- 可选 `notify.groupOnFinish`：`all`（默认，done/error/timeout/interrupted 都通知）、`success`（仅成功）、`off`。
- `relay`：bot 间协作（见下文）。默认开启；`peers` 可选（bot 名称白名单或 `["*"]`），不填时自动使用本机 `relay-peers/` 注册表里其它桥 bot 的名称。`secretFile` 可选，默认 `<根目录>/relay.secret`（多机部署时复制同一个 secret）。
- `linear`：Linear issue 同步（见下文）。不配置即关闭；每个 profile 配置自己的 `team` / `project`（或 ID），同一团队下每个 bot 一个 Project。API key 放 `~/.lark-dsh-bridge/linear.secret`（600）或环境变量 `LINEAR_API_KEY`（密钥不写入仓库）。
- **多 bot / profile**：默认 profile 使用 `~/.lark-dsh-bridge/`；其它 bot 使用 `~/.lark-dsh-bridge/profiles/<name>/`（独立 config、会话、群访客开关、日志、dsh-home）。启动时用 `--profile <name>`（或环境变量 `LARK_BRIDGE_PROFILE`）选择；`default` 保持现有状态目录不动。

## 运行

```bash
cd lark-bridge
npm install
node bin/lark-bridge run                # default profile
node bin/lark-bridge run --profile claude
```

启动后在飞书私聊 bot 发一句话即可。默认仅本人可触发（按 app owner / ownerOpenId），群聊需 `@bot`；本人可在群里用 `/allow group` 开启访客只读。

群聊中 bot 的所有回复（包括命令回复与卡片）都会以**话题（thread）**形式挂在触发消息下方，不在群主聊天流里直接回复；会话按话题根消息隔离。

## 常驻运行（macOS launchd）

```bash
node bin/lark-bridge service install [--profile <name>]        # 安装并启动（加 --dry-run 只打印 plist）
node bin/lark-bridge service start|stop|status|uninstall [--profile <name>]
node bin/lark-bridge service logs [--profile <name>] [-n 80]
```

- 安装后写入 `~/Library/LaunchAgents/com.ostarly.lark-bridge.<profile>.plist`，登录后自启、崩溃自动拉起；日志在 profile 的 `logs/launchd.out.log` / `launchd.err.log`。
- **安装前必须停掉手动运行的同 profile 桥**（例如当前 `node src/main.js` 或 DSH 后台任务）：飞书长连接是集群模式，同一 app 两个连接会分流事件。每个 profile 有 `bridge.lock` 单实例锁防止双开。
- 多 bot 时每个 bot 一个 profile + 一个 launchd 服务，互不影响。
- 运行时会把正在执行的 run 写入 `active-runs.json`；桥崩溃/重启后会清理遗留 agent 进程，并尽量把旧卡片更新为“任务已中止（桥重启）”。

## 命令

| 命令 | 作用 |
|---|---|
| `/new` | 清空当前会话上下文（工作目录不变） |
| `/status` | 查看会话、目录、角色、运行状态 |
| `/stop` | 停止当前 scope 正在运行的任务，并清空排队消息 |
| `/help` | 帮助 |
| `/cd <路径>`（仅本人） | 切换工作目录并重置会话 |
| `/allow group`（仅本人） | 开启当前群的访客只读使用 |
| `/revoke group`（仅本人） | 关闭当前群的访客只读使用 |
| `/approve <编号> [round]`（仅本人） | 允许访客的一次访问 / 本轮允许（与授权卡按钮等价） |
| `/deny <编号>`（仅本人） | 拒绝访客的访问请求 |

## 群聊访客只读

默认所有群都只有本人可触发。本人在群里发送 `/allow group` 后，该群成员可 `@bot` 以**访客只读**方式使用，`/revoke group` 关闭。

- **本人**：全量读写，与私聊一致。
- **访客**：只读；DSH 以 `read-only` 沙箱运行；写/改工具、bash 等执行类工具全部拒绝。
- **本地文件**：访客调用 `read` / `read_image` / `glob` / `grep` 时，桥会向本人私聊发送授权卡（显示访客、群、请求、工具与参数），按钮为「允许本次 / 本轮都允许 / 拒绝」；120 秒未处理自动拒绝。也可私聊 `/approve <编号>`、`/deny <编号>`。本轮放行按类型独立生效（读文件 / 读文档 / 搜消息互不连带）。
- **飞书文档**：访客通过 `feishu_read_doc` 工具读取。若文档协作者包含该群，或链接分享为组织内可读/公开可读，则自动放行；否则向本人发起授权。判断用本机 `lark-cli` 的本人 user 身份查询。
- **飞书消息**：访客通过 `feishu_search_messages` 工具搜索本人消息，需本人授权（同样支持本轮放行）。
- **会话隔离**：访客会话按「群 + 话题 + 用户」独立，不与本人共用上下文；卡片顶部带「访客只读」标签，等待授权时状态变为「等待本人授权」。
- **前置授权**：本机 `lark-cli` 需绑定本人 user 身份并授权以下 scope：`docs:permission.member:retrieve`、`docs:permission.setting:read`、`search:message`。命令：
  ```bash
  lark-cli auth login --scope "docs:permission.member:retrieve docs:permission.setting:read search:message"
  ```
  未授权时「共享文档免授权」和「搜索本人消息」会失败（本地文件读取授权不受影响）。

## 附件与完成通知

- **接收附件**：本人或群访客发来的图片/文件会下载到 profile 的 `media/<scope>/<messageId>/`，并在任务的 `<attachments>` 里给出本机绝对路径；DSH 可用 `read_image`/`read` 查看。默认单文件 50MB、单消息 10 个、总量 100MB，超限/失败只在 prompt 里说明并给用户一句提示，不阻塞任务。
- **访客附件**：访客可以发自己的材料；本次 run 的附件读取自动放行，其它本地文件仍要本人授权。访客不能主动发文件。
- **主动发文件/图片**：本人任务里，DSH 可调用 `send_attachment` 工具（图片/文件绝对路径 + 可选说明），或在 shell 执行 `lark-bridge send --image <路径> --file <路径> [--caption "说明"]`；文件发到当前聊天，群聊中发在当前话题。单次最多 10 个，单文件 50MB。其它 agent 的 CLI 支持在后续多 agent 阶段加入。
- **完成通知**：任务在群聊结束（done/error/timeout/interrupted）后，会向当前话题发一条 text 消息，并**固定 @ 触发这条任务的人**（本人任务 @ 本人，访客任务 @ 访客）；私聊不发额外通知，斜杠命令不触发。可用 `notify.groupOnFinish` 调整。

卡片使用飞书 Card 2.0：

- **顶部标题栏**：飞书 2.0 标题组件，浅色主题背景 + 标准图标 + 标题 + 时长标签 + 副标题。运行中蓝色（`time_outlined`），完成绿色（`done_outlined`），出错红色（`warning_outlined`），停止灰色（`stop_outlined`）。
- **实时计时**：标题右侧标签每秒刷新，如 `1m 5s`；结束后显示总时长。
- **副标题**：仅群聊展示（当前群名称）；私聊不展示。
- **正文**：流式展示 DSH 的回复内容（按 DSH 提交的消息块刷新）。
- **底部折叠栏**：`本轮执行详情 · N 步`，汇总本轮全部工具调用（状态图标 + 工具名 + 输入摘要 + 结果摘要）。
- **费用**：底部显示 `💰 本次费用：$x.xxxxxx`（USD）。按每个 step 的 DSH usage（未缓存输入 / 输出 / 缓存读 / 缓存写 token）累加，乘以 Magpie 网关 `/v1/models` 返回的当前模型 `pricing`（每 token 单价）实时计算；取不到单价时显示“暂不可用”。
- **停止按钮**：运行中卡片最底部有「停止」按钮；点击后终止当前任务（同时清空该会话排队消息），卡片同步变为“任务已中止”（进程退出前显示“正在停止”，关停时的错误事件不会显示为出错）。只有本人或任务发起人（访客）可以点击。

刷新时机是 DSH headless `--json` 提交的事件：步骤开始/结束、思考块、工具调用/结果、文本块、最终回复。
DSH 的自动化协议只暴露提交后的消息，不暴露逐 token 的增量，所以正文是步骤/消息块级流式，不是逐字打字机。

长回复（> 12000 字符）卡片会截断，并在卡片结束后补发完整内容（自动分片）。

## 测试

```bash
npm test
```

单测覆盖卡片状态机与 DSH 进程事件流（用假 DSH 可执行文件，不访问飞书、不调模型）。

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
| `~/.lark-dsh-bridge/profiles/<name>/` | 其它 bot profile 的状态目录，结构同上 |
