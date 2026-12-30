# lark-bridge

在飞书或 Lark 里私聊机器人，或在群里 @ 它，就能让本机的 DSH 或 Claude Code 执行任务。回复以流式卡片展示，群聊回复留在原话题。

**参与开发或提交 PR 前，必读 [开发与 PR 规范](CONTRIBUTING.md)。** 里面有功能对应的源码模块、测试入口和新功能拆分原则。

## 快速开始：在本机跑通第一次私聊

**运行环境**

- macOS，已安装 Git 和 [Node.js](https://nodejs.org/) ≥ 24.0.0（用 `node -v` 检查）。
- 以下 Agent **二选一**，建议使用近期版本，并先确认能在本机正常回答问题：
  - DeepSeek Harness.app：`0.4.0-rc.2` 已通过本机启动和权限守卫自检。
  - Claude Code CLI：`2.1.222` 已在本机核对桥接所需的主要命令行参数。

这两个 Agent 的版本号仅供参考，不是最低版本要求。

### 1. 创建飞书机器人

在[飞书开放平台](https://open.feishu.cn/app)创建企业自建应用，添加「机器人」能力。在「权限管理」申请收发消息所需的 `im:message`、`im:message:send_as_bot` 和流式卡片所需的 `cardkit:card:write`。打开「凭证与基础信息」待用，等本机连上飞书后再配置事件订阅。

### 2. 安装并填写本机配置

在终端粘贴以下命令。已下载仓库的用户直接在仓库根目录从 `npm ci` 开始。已有的配置文件会保留。

```bash
git clone https://github.com/Ostarly/lark-bridge.git
cd lark-bridge
npm ci
mkdir -p ~/.lark-dsh-bridge
if [ ! -e ~/.lark-dsh-bridge/config.json ]; then
  install -m 600 config.example.json ~/.lark-dsh-bridge/config.json
fi
open -t ~/.lark-dsh-bridge/config.json
```

在打开的 `config.json` 里改好以下几项并保存。密钥只填在这个本机文件里。

- `appId`、`appSecret` 填「凭证与基础信息」里的 App ID 和 App Secret。国际版 Lark 还需把 `domain` 改为 `lark`。
- `ownerOpenId` 填本人在**这个应用**下的 Open ID（`ou_` 开头）。可在[飞书 API 调试台](https://open.feishu.cn/api-explorer/)选中该应用，用「获取用户 ID」选择自己并复制 Open ID。
- `workspace` 填要让机器人工作的已有文件夹。可以在终端输入 `pwd`，复制当前目录的完整路径。
- 用 Claude Code 就把 `agent` 改为 `claude`。用 DeepSeek Harness 则保留 `dsh`，把 `dsh.provider` 和 `dsh.model` 改成本机可用的供应商和模型。

### 3. 启动并验证

1. 在刚才的终端运行 `npm start`。看到「飞书长连接已建立」后，保持终端运行。
2. 回到开放平台，在「事件与回调」选择「使用长连接接收事件」，保存后添加「接收消息」事件 `im.message.receive_v1`。创建并发布应用版本，确保可用范围包含自己。
3. 在飞书私聊机器人，发送 `/status`，确认角色是「本人（读写）」且工作目录正确。再发「请只回复 OK」，收到 `OK` 就跑通了。

**想关掉终端后继续用？** 先按 `Ctrl+C` 停止前台进程，再运行 `node bin/lark-bridge service install`，即可在后台启动并在登录时自启。[查看服务状态和日志](docs/configuration.md#常驻运行)

**加群前确认访客范围。** 未单独设置的群默认允许访客使用，访客对本机只读。若希望逐群开放，将 `guest.openAllGroups` 设为 `false` 并重启，再由本人在目标群 @ 机器人发送 `/allow group`。云文档修改另有[授权规则](docs/permissions.md)。

## 在群里启用插件

插件默认关闭，每个机器人单独配置。以[任务助手](docs/plugins/task-assistant/README.md)为例，先给应用开通所需权限，再配置目标群和群绑定。启用后，群里可以直接说「总结今日任务」。汇总以本群已关联任务为基础。本人换话题后也能查本群任务，包括经飞书核验的个人授权创建记录，获授权的成员只能汇总本群已关联且由自己负责的任务。

修改插件 `config.json` 后，在没有其他任务运行时[重启对应机器人并查看日志](docs/configuration.md)。看到「插件与运行时自检通过」后再验证群内功能。若提示绑定或工具异常，先核对群 ID、profile 和应用 ID。已配置群的任务请求在插件不可用时会停止执行，普通聊天仍可使用。

## 按需查阅

| 想做什么 | 看这里 |
| --- | --- |
| 配置模型、运行多个机器人、开机自启、查日志 | [配置与常驻运行](docs/configuration.md) |
| 查命令、发附件、停止任务、查看预估费用 | [聊天命令与回复](docs/usage.md) |
| 管理访客权限、文档审批和 Meego 流转 | [权限与业务授权](docs/permissions.md) |
| 让机器人互问、分工、审查和交付 | [Bot 协作](docs/collaboration.md) |
| 设置周期任务、依赖和错过后的补跑策略 | [定时任务](docs/cron.md) |
| 接入 Linear、GitHub 或 GitLab | [外部集成](docs/integrations.md) |
| 开发和验证插件 | [插件接入与验收](docs/plugins/README.md) |
| 在群里创建和跟进飞书任务 | [任务助手插件](docs/plugins/task-assistant/README.md) |

## 开发

先查 [模块分工与验证要求](CONTRIBUTING.md)，再看 [仓库约定](Agent.md)。运行 `npm test` 执行离线测试，覆盖本地进程、SQLite 和模拟飞书链路。

飞书通道基于 `@larksuite/channel`，项目思路参考 [lark-coding-agent-bridge](https://github.com/zarazhangrui/lark-coding-agent-bridge)。
