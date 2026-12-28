# 配置与常驻运行

[返回首页](../README.md)

## 选择配置目录

每个机器人使用一个 profile，独立保存配置、会话、群开关和日志。命令行 `--profile` 优先于环境变量 `LARK_BRIDGE_PROFILE`。

| profile | 配置路径 |
| --- | --- |
| 默认 `default` | `~/.lark-dsh-bridge/config.json` |
| 命名示例 `work` | `~/.lark-dsh-bridge/profiles/work/config.json` |

从[配置示例](../config.example.json)复制到对应目录，权限设为 `600`。用本机真实值替换 `appId`、`appSecret` 和 `workspace`，工作目录必须存在。`domain` 默认 `feishu`，国际版填 `lark`。本页的命令在仓库根目录执行。

- `ownerOpenId` 需要当前应用下本人的 `ou_…`。要自动识别，删除示例占位字段并授予应用获取应用信息的权限。两种方式都无法确定本人时，桥只记录发送者 ID，不执行任务。先核对身份再填写。
- `agent` 每个 profile 选一种，默认 `dsh`，也支持 `claude`。修改主配置后重启对应 profile。
- `larkCli` 可手动指定 `lark-cli` 路径。未配置时从 PATH 或 Homebrew 查找。文档和消息相关授权见[权限指南](permissions.md)。
- `guest.openAllGroups` 默认 `true`。设为 `false` 后逐群用 `/allow group` 开放。已保存的单群设置优先。

## DSH

确认 `dsh.provider`、`dsh.model` 在本机可用。应用未被自动找到时，指定 `dsh.executable`、`dsh.installDir` 或 `dsh.appDir`。`permissionMode` 控制本人任务，默认 `workspace-write`，访客只读。

`dsh-home` 自动创建在对应 profile 的状态目录下。首次启动链接 `~/.dsh/settings.yaml` 和 `~/.dsh/.env`；DSH 导入设置后会生成 `settings.yaml.imported`，桥不再重复链接旧设置。重启仅维护 headless patch 里的默认模型和桥守卫，保留 DSH 写入的供应商及其他配置。无法解析已有 patch 时停止启动，不覆盖原文件。

## Claude Code

在 `config.json` 顶层设置 `"agent": "claude"`，可按需加入以下字段。示例为 JSONC 片段，复制时去掉注释。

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
- 钩子超时 300s、MCP 工具超时 600s，足够等待本人授权和 `ask_peer`。

**桥 MCP 工具**

Claude owner 和访客都由同一个 stdio MCP server 提供工具：
- 只读：`read_file`、`glob`、`grep`、`feishu_read_doc`、`feishu_search_messages`、`feishu_read_message`、`get_recent_notices`。
- 受控文档修改：`feishu_update_doc`（见[访客权限](permissions.md)）。
- 仅本人：`send_attachment`、`list_peers`、`ask_peer`。
- 访客的本地文件读取、飞书文档、飞书消息都会调用同一个 guard 授权链路；DSH 继续使用原来的 guard 插件 + 同名工具。

## 超时与通知

- 可选 `timeouts`：`idleMinutes`（无 agent 输出多久算卡住，默认 30）与 `maxTurnMinutes`（整轮上限，默认 240）；`0` 关闭对应超时。触发后卡片显示“已超时”，并继续处理排队消息；等待本人授权时暂停空闲计时。
- 可选 `attachments`：入站/出站单文件上限（默认 50MB）、入站单消息总量上限（默认 100MB）、单消息最多附件数（默认 10）、附件保留天数（默认 7）。
- 可选 `notify.groupOnFinish`：`all`（默认，done/error/timeout/interrupted 都通知）、`success`（仅成功）、`off`。

## 常驻运行

**安装前先停掉同一应用的手动进程**，双长连接会分流事件。下面的命令以 `work` 为例，默认 profile 可省略 `--profile work`。

```bash
node bin/lark-bridge service install --profile work --dry-run
node bin/lark-bridge service install --profile work
node bin/lark-bridge service status --profile work
node bin/lark-bridge service logs --profile work --lines 80
node bin/lark-bridge service restart --profile work
```

`install` 会安装并启动服务。另有 `start`、`stop` 和 `uninstall`。`restart` 默认延迟 8 秒，方便当前回复发完，可用 `--delay` 调整。不要用 `launchctl submit` 安排重启，保活机制可能造成反复重启。

- 安装后写入 `~/Library/LaunchAgents/com.ostarly.lark-bridge.<profile>.plist`，登录后自启、崩溃自动拉起；日志在 profile 的 `logs/launchd.out.log` / `launchd.err.log`。
- 多 bot 时每个 bot 一个 profile + 一个 launchd 服务，互不影响。
- 运行时会把正在执行的 run 写入 `active-runs.json`；桥崩溃/重启后会清理遗留 agent 进程，并尽量把旧卡片更新为“任务已中止（桥重启）”。

## 状态文件

下表以默认 profile 为例。命名 profile 的独立状态在 `profiles/<name>/` 下。`relay.secret`、`relay-peers/`、`linear.secret` 和 Git 凭据默认由多个 profile 共用。可选模块还会创建 `business-grants.json`、`plugins/<id>/` 或 `collaboration/` 等配置和状态。

| 路径 | 内容 |
|---|---|
| `~/.lark-dsh-bridge/config.json` | 默认 profile 密钥与配置（600） |
| `~/.lark-dsh-bridge/sessions.json` | 各 scope 的 sessionId / cwd |
| `~/.lark-dsh-bridge/access.json` | 逐群允许或拒绝访客的设置 |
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
