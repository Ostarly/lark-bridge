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
  }
}
EOF
chmod 600 ~/.lark-dsh-bridge/config.json
```

- 可选 `ownerOpenId`：`ou_...`。不填时启动时通过飞书「获取应用信息」接口自动识别应用 owner；
  两者都拿不到时，bot 会把收到的发送者 open_id 写进日志但不会执行，把日志里的 open_id 填回 `ownerOpenId` 再重启即可。
- 可选 `dsh.executable` / `dsh.installDir` / `dsh.appDir`：自动找 `DeepSeek Harness.app`，找不到时手动指定。
- `dsh-home` 自动创建在 `~/.lark-dsh-bridge/dsh-home/`，软链 `~/.dsh/settings.yaml`、`~/.dsh/.env`，
  并生成 headless profile 的模型 patch。

## 运行

```bash
cd lark-bridge
npm install
node src/main.js
```

启动后在飞书私聊 bot 发一句话即可。第一版仅本人可触发（按 app owner / ownerOpenId），群聊需 `@bot`。

## 命令

| 命令 | 作用 |
|---|---|
| `/new` | 清空当前会话上下文（工作目录不变） |
| `/cd <路径>` | 切换工作目录并重置会话 |
| `/status` | 查看会话、目录、模型、运行状态 |
| `/stop` | 停止正在运行的任务，并清空排队消息 |
| `/help` | 帮助 |

## 卡片说明

卡片使用飞书 Card 2.0：

- **顶部标题栏**：飞书 2.0 标题组件，浅色主题背景 + 标准图标 + 标题 + 时长标签 + 副标题。运行中蓝色（`loading_outlined`），完成绿色（`done_outlined`），出错红色（`warning_outlined`），停止灰色（`stop_outlined`）。
- **实时计时**：标题右侧标签每秒刷新，如 `1m 5s`；结束后显示总时长。
- **副标题**：仅群聊展示（当前群名称）；私聊不展示。
- **正文**：流式展示 DSH 的回复内容（按 DSH 提交的消息块刷新）。
- **底部折叠栏**：`本轮执行详情 · N 步`，汇总本轮全部工具调用（状态图标 + 工具名 + 输入摘要 + 结果摘要）。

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
| `~/.lark-dsh-bridge/config.json` | 密钥与配置（600） |
| `~/.lark-dsh-bridge/sessions.json` | 各 scope 的 sessionId / cwd |
| `~/.lark-dsh-bridge/logs/bridge-YYYYMMDD.log` | 运行日志 |
| `~/.lark-dsh-bridge/dsh-home/` | 桥专用 DSH_HOME（session 持久化在这里） |
