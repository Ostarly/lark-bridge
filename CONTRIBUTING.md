# lark-bridge 开发与 PR 规范

**动手前和发 PR 前都要读这份文档。** 先确定哪一层负责这次行为，再改代码。提交和合并流程见 [Agent.md](Agent.md#git-提交规范)。

## 改已有功能

先找到最接近的测试，沿调用链确认谁做决定、谁执行、谁展示。给已有功能加一个选项、状态或例外，仍由原模块负责。跨模块时分别修改各自负责的部分，入口只做接线和分发。

下表的路径相对 `src/`，测试位于 `test/`。测试列列出建议先跑的文件名，省略 `.test.mjs`。

| 要改的行为 | 先看这里 | 对照测试 |
| --- | --- | --- |
| 启动、配置、多个机器人、常驻服务 | `main.js` 组装服务，`config.js`、`profiles.js`、`service.js` 各管配置、目录、进程 | `config`、`profiles`、`service` |
| 收消息、身份、话题和回复目标 | `bridge/message.js` 分流，`routing.js` 算会话范围和回复目标，`quoted.js` 读取引用 | `routing`、`quoted`、`bridge-p2` |
| 新增或修改斜杠命令 | `commands/index.js` 注册及标记 `ownerOnly`，在 `commands/` 对应文件实现，同步 `help.js` | `bridge-p2`、对应功能测试 |
| 模型菜单、会话和费用 | `bridge/model-menu.js` 管交互，`sessions.js` 管模型优先级，`pricing.js` 管单价 | `model-global`、`model-pricing` |
| 排队、启动、停止、超时 | `tasks/queue.js` 管排队，`tasks/runner.js` 管调用，`tasks/execution.js` 裁决终态，`bridge/lifecycle.js` 收尾 | `tasks`、`lifecycle`、`timeouts` |
| Agent 参数、进程、事件转换 | `agent-runtime.js` 选适配器，`agent-process.js` 管进程，`dsh.js`、`claude.js` 处理各自协议 | `agents`、`dsh`、`agent-guards` |
| 卡片展示、长回复和发送失败 | `card.js` 渲染，`card-session.js` 更新卡片，`delivery/planner.js` 分页，`delivery/sender.js` 投递 | `card`、`delivery-bridge` |
| 访客开关、审批和工具权限 | `access.js` 管群开关，`approvals.js` 管审批，`bridge/run-context.js` 传身份，`guard-server.js` 统一鉴权，`guard/policy.js` 判定读取权限 | `access`、`guard`、`agent-guards` |
| 文件、云文档、消息检索 | `media.js` 收附件，`guard/attachments.js` 发附件，`guard/documents.js`、`guard/messages.js` 做授权，`feishu.js`、`feishu-doc-write.js` 调接口，`outbound-audit.js` 审计结果 | `attachments`、`feishu-doc-write`、`outbound-audit` |
| 插件发现、启停和自检 | `plugins/loader.js` 读取配置，`plugins/registry.js` 管实例生命周期和本人普通群回复回调，`startup-check.js` 汇总故障 | `plugin-loader`、`plugin-registry`、`startup-check` |
| 插件路由、工具授权和取消 | `tasks/intent.js` 选路由，`bridge/tools.js` 筛选工具，`plugins/tool-list.js` 校验描述，`guard/plugins.js` 复核授权并传递取消信号 | `plugin-bridge`、`plugin-registry`、`plugin-runtime` |
| 任务助手的业务规则 | 见[模块归属](docs/plugins/task-assistant/design.md#2-模块归属)。业务代码和受限策略都在仓库根目录的 `plugins/` 下 | `task-assistant-*`、`plugin-bridge` |
| 定时任务、通报、Meego、Linear | `cron/` 管调度，`notices.js` 取通报，`business-grants.js` 核对授权和确认卡，`business-meego.js` 调 Meego，`linear.js` 同步 Issue | `cron-bridge-e2e`、`notices`、`business-grants`、`linear` |
| Bot 互问与团队项目 | `relay/service.js` 管临时互问。正式项目从 `collaboration/intake.js` 接入，见下表 | `bridge-relay`、`collaboration-e2e` |

团队项目的路径相对 `src/collaboration/`。

| 要改的行为 | 负责模块 | 对照测试 |
| --- | --- | --- |
| 意图、提案、成员、进度卡 | `intent.js`、`intake.js`、`teams.js`、`progress.js` | `collaboration-intake`、`teams` |
| 计划、依赖、暂停与取消 | `planner.js` 校验计划，`workflow/plan.js` 原子建项，`workflow/project.js` 控制项目 | `workflow`、`collaboration-runner` |
| 唤醒、并发、租约、预算 | `poll.js` 通知和轮询，`runner.js` 执行，`workflow/jobs.js` 领取，`workflow/budget.js` 结算 | `collaboration-poll`、`collaboration-runner` |
| 隔离、委托、执行环境 | `isolation.js`、`delegation.js`、`runtime-adapter.js` | `collaboration-service`、`collaboration-intake` |
| 冻结、送审、整改、验收、恢复 | `artifacts.js` 和 `workflow/` 下的 `review.js`、`reconciliation.js`、`acceptance.js`、`recovery.js` | `workflow`、`collaboration-runner` |
| 结果投递与对账 | `outbox.js` 记录投递状态，`delivery.js` 顺序发送，`service.js` 组装服务 | `collaboration-e2e`、`collaboration-service` |

例如，改群附件免审批条件，先看 `guard/attachments.js`。缺身份信息才回查 `bridge/message.js` 和 `bridge/run-context.js`。`media.js` 负责接收文件，无需跟着改。

## 做全新功能

写代码前先用几句话说明下列三点，发 PR 时复用这段说明。

1. **归属**。哪些能力可以复用？已有模块能完整负责就扩展它。可独立开关的业务优先考虑插件。确实有独立职责再建模块。
2. **接口**。从哪里接入，输入和输出是什么，谁持有状态，谁负责鉴权、失败处理和停止清理？让 `bridge.js`、`guard-server.js`、`collaboration/workflow.js` 保持精简。
3. **验证**。怎样证明正常路径能走通，权限不足、重复触发或中途失败时不会产生多余副作用？新增模块或改变职责时，同步上表和 [Agent.md](Agent.md#目录结构)。

## 新增或修改插件

开发和发 PR 前都要读[插件接入与验收](docs/plugins/README.md)。以下路径从仓库根目录开始。

- **普通插件**在 `plugins/<id>/plugin.mjs` 提供工具、业务鉴权与状态管理。只需让模型在普通对话中选用工具时，可参考[群公告示例](docs/plugins/examples/notice/plugin.mjs)。
- **受限插件**还要在 `plugins/routes/` 定义并登记策略。需要限制工具范围、隔离模型会话或直接执行只读工具时选用。匹配规则必须能在业务实例启动失败时独立运行。业务关键词、专属提示词和探针跟随策略维护。
- **桥核心**负责通用生命周期、可信身份、权限复核、工具分发和取消。若改动 `src/` 下的插件接口，用第二个插件验证兼容性，确保一个插件超时、故障或返回超大描述时，其他插件仍能使用。

在 PR 中说明哪些群和角色能调用、配置何时生效、停用后保留哪些状态。涉及写入时，覆盖排队期间撤权、第一笔发出后中止、同一消息重放和回执未知。受限路由另测冲突、不可用时拒绝执行，以及跨插件切换时不复用会话。

```bash
node --test test/plugin-*.test.mjs test/startup-check.test.mjs test/task-assistant-*.test.mjs test/tasks.test.mjs
```

## 发 PR 前

- 先跑相关测试，例如 `node --test test/attachments.test.mjs`，再跑 `npm test`。涉及真实飞书链路时，在获准的会话做端到端验证。明确区分模拟验证和实测，未验证项写明原因。
- 检查 `git status --short`、`git diff --check` 和 `git diff --cached --check`。确认新文件已纳入，配置、密钥、日志和运行状态未混入。
- 从功能分支提交，使用 Conventional Commits。按 [PR 模板](.github/pull_request_template.md) 写清行为变化、模块选择和验证结果。通过 CLI 或 API 创建 PR 时也要在正文里填写这三项。通过 PR squash 合入 `main`，禁止直接推送 `main`。
