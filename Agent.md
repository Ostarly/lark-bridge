# Agent.md — lark-bridge

> **开发前、发 PR 前必读 [CONTRIBUTING.md](CONTRIBUTING.md)。** 修改已有功能先定位负责模块。全新功能先写清职责、接入点、权限和验证方法，再动手。提交 PR 时按[模板](.github/pull_request_template.md)说明模块选择和验证结果。

飞书/Lark 消息 ↔ 本机 coding agent（DSH / Claude Code）的轻量桥。参考 `zarazhangrui/lark-coding-agent-bridge`
的思路；默认 agent 是 DSH（`dsh --profile headless --json`），每个 profile 可固定选 Claude Code。

## 目录结构

```
bin/lark-bridge       可执行 CLI：run / service install|start|stop|restart|status|logs|uninstall
bin/lark-bridge-git   按仓库选择 GitHub / GitLab token 的工具（配置在状态目录，不打印 token）
bin/lark-bridge-hook  Claude 访客 PreToolUse hook（调用 guard 做逐次授权）
bin/lark-bridge-mcp   桥 MCP server（Claude 的只读/飞书/附件/协作工具）
src/
  main.js        入口：读配置、建飞书 channel、单实例锁、启动/退出
  profiles.js    多 profile 解析（default=根目录；其它=profiles/<name>）
  lock.js        bridge.lock 单实例锁
  service.js     macOS launchd plist 生成与服务管理（含安全延迟重启）
  git-auth.js    GitHub / GitLab 仓库凭据规则读写与 token 匹配
  timeouts.js    空闲/整轮超时配置与判定
  media.js       入站附件下载/文件名安全/过期清理
  relay.js       bot 协作签名/验签、正文 hash、分块与共享密钥
  linear.js      Linear GraphQL 客户端、项目/状态解析、issue 生命周期与重启对账
  active-runs.js 运行中任务记录（重启清理/旧卡片标记）
  config.js      配置加载与校验（~/.lark-dsh-bridge/config.json 或 profiles/<name>/config.json）
  bridge.js      消息接入、owner/guest 角色、任务编排、附件/群通知、Linear 生命周期（历史兼容入口）
  bridge/        真人消息分流、模型菜单、插件工具、单轮运行上下文与执行生命周期
  commands/      仅本人命令注册与实现（help/status/new/stop/cd/allow/revoke/approve/deny/model/linear/cron）
  relay/service.js bot 协作服务（peer 注册、请求/回复、等待与取消）
  tasks/result.js 统一任务结果（终态/耗时/费用/通知错误）
  tasks/runner.js agent 启动、事件转发、session 持久化
  tasks/execution.js 进程退出、超时、停止与最终事件裁决（进程完成后才提交终态）
  tasks/queue.js  会话级串行队列与准备队列
  card-session.js 卡片流式生命周期（终态一次更新、迟到更新忽略、失败隔离）
  routing.js     群聊话题回复（replyInThread）、scope 与停止权限计算
  pricing.js     按供应商缓存 /models 目录；任务固定价格快照，按模型汇总预估费用，未知价格不借用其他模型单价
  agent-runtime.js 按 profile 选择 agent（DSH/Claude）并构造 runtime
  agent-process.js JSONL 子进程管理（stdin 任务、stderr、进程组停止）
  agent-utils.js   agent CLI 可执行文件定位与 shell 转义
  claude.js         Claude Code 适配（stream-json、session 续接、费用、干净访客配置）
  dsh.js         DSH headless 进程管理（JSON 事件流、session 续接、停止、guard 插件安装、模型/provider 同步、模型列表与按任务 --patch 切换模型）
  card.js        卡片 2.0 状态与渲染（agent 标签、streaming_mode、费用、停止按钮）
  card-session.js 卡片流式生命周期（终态一次更新、迟到更新忽略、失败隔离）
  db/            Node 24 内置 SQLite 存储（专用 Worker、迁移互斥与备份恢复）
  delivery/      消息分页与可靠投递（Markdown 解析、容量预算、顺序发送与降级）
  collaboration/ 多 Bot 协作：团队/角色/权限（teams）、工作项/Job/租约/预算/整改（workflow）、Outbox（outbox/delivery）、成果冻结（artifacts）、隔离门禁（isolation）、Runner/派单/Runtime 适配/服务与命令
  collaboration/workflow/ 工作流内部模块，按计划、项目控制、任务租约、结算、送审、验收与恢复拆分，保留 workflow.js 服务入口
  cron.js        内置定时任务兼容导出入口
  cron/          定时任务模块：expression（表达式/调度时刻）、store（配置/状态/历史/中断恢复）、exec（进程组超时）、scheduler（依赖/错过策略/并发/历史）
  sessions.js    per-scope 会话/工作目录存储
  access.js      群访客只读开关存储
  approvals.js   访客访问授权（授权卡、按钮/文本决定、超时、本轮放行）
  guard-server.js 本地 127.0.0.1 授权/飞书读取/附件/协作回调服务
  guard/         访客策略、插件、附件、文档与消息处理，统一在 guard-server.js 校验会话和协作权限后分发
  feishu.js      lark-cli 封装：文档分享判定、文档读取、消息搜索
  log.js         控制台 + 日志文件
  plugins/       加载、生命周期、工具校验与健康检查
plugins/         业务实例及 routes/ 受限策略，开发前读 docs/plugins/README.md
dsh-plugin/
  guard.mjs      DSH 访客工具守卫插件（pre-execute + 飞书读工具 + send_attachment + ask_peer/list_peers）
test/            node:test 单测（不访问飞书、不调真实模型）
```

状态/密钥目录：`~/.lark-dsh-bridge/`（权限 600，绝不入 Git）
- 默认 profile 直接使用根目录；其它 bot 使用 `profiles/<name>/`，各有完整的 config/sessions/access/logs/dsh-home。
- `config.json`   appId / appSecret / owner / workspace / agent / 权限模式 / claude / timeouts / attachments / notify / relay / linear
- `sessions.json` 各会话 scope 的 sessionId 与 cwd
- `access.json`   已开启访客只读的群列表
- `logs/`         按天日志 + launchd stdout/stderr
- `dsh-home/`     DSH_HOME（软链 `~/.dsh/settings.yaml`、`~/.dsh/.env`；生成 headless profile patch 并安装 guard 插件）
- `bridge.lock` / `active-runs.json` 单实例锁与运行中任务记录
- `media/`        入站附件（按 TTL 清理）
- `relay.secret` / `relay-peers/` bot 间协作共享密钥与本机桥 bot 注册表
- `linear.secret` / `linear-pending.json` Linear API key 与未终态 issue 对账记录
- `git-tokens.json` / `bin/gh` / `bin/glab` Git 仓库 → token 规则与桥使用的 GitHub / GitLab CLI（600，不入库；兼容旧 `github-tokens.json`）
- `cron-jobs.json` / `cron-state.json` / `cron-history.json` 内置定时任务定义、运行状态与执行历史
- `guest-cwd/` / `claude-guest/` Claude 访客隔离工作目录与干净配置（config/settings 600）

## 运行

```bash
npm install
node bin/lark-bridge run [--profile <name>]
node bin/lark-bridge service install [--profile <name>]   # 见 README；安装前停掉手动桥
node bin/lark-bridge service restart [--profile <name>]   # 延迟重启用这个，不要用 launchctl submit
npm test
```

要求：macOS，Node >= 24（使用内置 `node:sqlite`）。默认 agent 需要 DeepSeek Harness.app；`agent: claude` profile 需要本机可用的 `claude` CLI。
DSH 模型来自 `~/.dsh/settings.yaml`，可在 `config.json` 的 `dsh.provider` / `dsh.model` 指定；Claude 沿用用户配置。
访客：DSH 用 guard 插件，Claude 用干净配置 + PreToolUse hook + 桥 MCP；两者都禁止 Bash/shell，读文件/飞书文档/消息逐次授权。

## 约定

- 最小修改：只做需求内的事，不加投机性功能。
- 密钥、token 不进代码/日志/commit；日志不打印 appSecret。
- 配置与状态全部在 `~/.lark-dsh-bridge/`，不在仓库里。
- 改动完成后跑 `npm test`；涉及真实链路的改动需在飞书里做一次 E2E。
- 完成一个逻辑单元后 git commit（见下）。

## Git 提交规范

- 格式：Conventional Commits：`feat: ...` / `fix: ...` / `docs: ...` / `chore: ...` / `test: ...`
- 一次提交只做一件事；提交信息用中文或英文均可，说明「做了什么」。
- 提交前检查 `git status` 与 `git diff --check`，确保没有密钥/状态文件混入。
- 用户已明确要求：**每次修改都 commit → 推分支 → 开 PR → 自动合入（squash）**。不要直接 push main；PR 与合并通过本机 GitHub 凭据（GitHub API）完成，凭据不写入仓库/日志。
- 禁止 rebase / reset --hard，除非用户明确授权。

## 修改流程（用户已有要求）

1. 从 `main` 建分支（如 `feat/...`、`fix/...`）。
2. 改动 + 测试，提交到分支并推送。
3. 用 GitHub API 创建 PR，合并方式 squash，随后合入 `main`。
4. 本地切回 `main` 并拉取最新提交。

## 清理策略

- 临时调试文件放 `/tmp`，用完即删。
- 不在仓库内保留日志、截图、临时配置。
- 失败的实验分支/文件及时删除，不留在工作区。
