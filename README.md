# lark-bridge

在飞书或 Lark 里私聊机器人，或在群里 @ 它，就能让本机的 DSH 或 Claude Code 执行任务。回复以流式卡片展示，群聊回复留在原话题。

**参与开发或提交 PR 前，必读 [开发与 PR 规范](CONTRIBUTING.md)。** 里面有功能对应的源码模块、测试入口和新功能拆分原则。

## 快速开始

准备 macOS、Node.js 24 或更高版本，以及本机可用的 DeepSeek Harness.app 或 Claude Code CLI。

1. 在飞书开放平台创建自建应用，开启机器人能力。选择长连接订阅 `im.message.receive_v1`，申请 `im:message` 和 `im:message:send_as_bot` 权限并发布应用版本。
2. 在仓库根目录安装依赖。以下命令只在默认配置不存在时创建文件，已有配置保持不变。

   ```bash
   npm ci
   mkdir -p ~/.lark-dsh-bridge
   if [ ! -e ~/.lark-dsh-bridge/config.json ]; then
     install -m 600 config.example.json ~/.lark-dsh-bridge/config.json
   fi
   ```

3. 编辑 `~/.lark-dsh-bridge/config.json`，填写 `appId`、`appSecret`、当前应用下本人的 `ownerOpenId` 和已存在的 `workspace`。默认使用 `dsh`，请核对供应商和模型。使用 Claude Code 时将 `agent` 改为 `claude`。国际版 Lark 还需将 `domain` 改为 `lark`。
4. 运行 `npm start`。看到「飞书长连接已建立」后，私聊机器人发送 `/status` 核对身份和工作目录，再发一句普通消息验证模型回复。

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
