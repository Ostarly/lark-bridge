# Agent.md — lark-bridge

飞书/Lark 消息 ↔ 本机 DSH（DeepSeek Harness）的轻量桥。参考 `zarazhangrui/lark-coding-agent-bridge`
的思路，但 agent 侧改成调用 `dsh --profile headless --json`。

## 目录结构

```
src/
  main.js        入口：读配置、建飞书 channel、启动/退出
  config.js      配置加载与校验（~/.lark-dsh-bridge/config.json）
  bridge.js      消息接入、owner/guest 角色、命令、队列、卡片渲染驱动
  routing.js     群聊话题回复（replyInThread）、scope 与停止权限计算
  pricing.js     从 Magpie 网关 /v1/models 读取模型单价并计算费用
  dsh.js         DSH headless 进程管理（JSON 事件流、session 续接、停止、guard 插件安装）
  card.js        卡片 2.0 状态与渲染（streaming_mode、费用、停止按钮）
  sessions.js    per-scope 会话/工作目录存储
  access.js      群访客只读开关存储
  approvals.js   访客访问授权（授权卡、按钮/文本决定、超时、本轮放行）
  guard-server.js 本地 127.0.0.1 授权/飞书读取回调服务
  feishu.js      lark-cli 封装：文档分享判定、文档读取、消息搜索
  log.js         控制台 + 日志文件
dsh-plugin/
  guard.mjs      DSH 访客工具守卫插件（tools/pre-execute + 飞书读工具）
test/            node:test 单测（不访问飞书、不调真实模型）
```

状态/密钥目录：`~/.lark-dsh-bridge/`（权限 600，绝不入 Git）
- `config.json`   appId / appSecret / owner / workspace / 权限模式
- `sessions.json` 各会话 scope 的 sessionId 与 cwd
- `access.json`   已开启访客只读的群列表
- `logs/`         按天日志
- `dsh-home/`     DSH_HOME（软链 `~/.dsh/settings.yaml`、`~/.dsh/.env`；生成 headless profile patch 并安装 guard 插件）

## 运行

```bash
npm install
node src/main.js
npm test
```

要求：macOS，已安装 DeepSeek Harness.app，Node >= 20.12。
DSH 模型来自 `~/.dsh/settings.yaml`，可在 `config.json` 的 `dsh.provider` / `dsh.model` 指定。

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
