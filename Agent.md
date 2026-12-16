# Agent.md — lark-bridge

飞书/Lark 消息 ↔ 本机 DSH（DeepSeek Harness）的轻量桥。参考 `zarazhangrui/lark-coding-agent-bridge`
的思路，但 agent 侧改成调用 `dsh --profile headless --json`。

## 目录结构

```
src/
  main.js      入口：读配置、建飞书 channel、启动/退出
  config.js    配置加载与校验（~/.lark-dsh-bridge/config.json）
  bridge.js    消息接入、访问控制、命令、队列、卡片渲染驱动
  dsh.js       DSH headless 进程管理（JSON 事件流、session 续接、停止）
  card.js      卡片 2.0 状态与渲染（streaming_mode）
  sessions.js  per-scope 会话/工作目录存储
  log.js       控制台 + 日志文件
test/          node:test 单测（不访问飞书、不调真实模型）
```

状态/密钥目录：`~/.lark-dsh-bridge/`（权限 600，绝不入 Git）
- `config.json`   appId / appSecret / owner / workspace / 权限模式
- `sessions.json` 各会话 scope 的 sessionId 与 cwd
- `logs/`         按天日志
- `dsh-home/`     DSH_HOME（软链 `~/.dsh/settings.yaml`、`~/.dsh/.env`；生成 headless profile patch）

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
- 禁止 push / rebase / reset --hard，除非用户明确授权。

## 清理策略

- 临时调试文件放 `/tmp`，用完即删。
- 不在仓库内保留日志、截图、临时配置。
- 失败的实验分支/文件及时删除，不留在工作区。
