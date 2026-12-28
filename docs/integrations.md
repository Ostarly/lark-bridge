# Linear 与仓库凭据

[返回首页](../README.md)

## Linear

默认关闭。启用前将配置示例中的 `linear.enabled` 设为 `true`，设置团队和项目。

在 profile 的 `config.json` 配置 `linear`（`team` / `project`，或对应 ID），API key 放在 `~/.lark-dsh-bridge/linear.secret`（600）或环境变量 `LINEAR_API_KEY`，不写进仓库。每个 bot 使用自己的 Project；本人任务创建 issue，协作子任务挂在父 issue 下，Linear 只单向同步、不把评论写回飞书。

`node bin/lark-bridge linear discover` 可列出可用的 team/project；`node bin/lark-bridge linear test` 测连通性。未终态 issue 存在 `linear-pending.json`，桥重启后会对账；卡片和写入 Linear 的 footer 费用同样来自 Magpie / provider 单价。

## GitHub / GitLab 仓库凭据

`bin/lark-bridge-git` 按仓库匹配 token，配置保存在 `~/.lark-dsh-bridge/git-tokens.json`（600，不入库；兼容读取旧 `github-tokens.json`）。规则支持 `<host>/<path>`（优先）、`<host>/<group>/*`、`<host>/*`、`*`；GitHub 仓库可省略 `github.com/`。

```bash
bin/lark-bridge-git set github.com/Ostarly/lark-bridge --token-file ~/.lark-dsh-bridge/github.token
bin/lark-bridge-git set gitlab.example.com/team/project --token-file ~/.lark-dsh-bridge/gitlab.token
bin/lark-bridge-git list
bin/lark-bridge-git resolve --repo Ostarly/lark-bridge     # 只显示命中的规则，不打印 token
bin/lark-bridge-git whoami --repo gitlab.example.com/team/project
bin/lark-bridge-git gh --repo Ostarly/lark-bridge -- pr view 38
bin/lark-bridge-git glab --repo gitlab.example.com/team/project -- mr list   # 需本机有 glab
bin/lark-bridge-git api --repo gitlab.example.com/team/project -- GET /projects/team%2Fproject/merge_requests
```

- `--repo` 省略时从当前目录的 git origin 识别；支持 https/ssh 地址和 `host/group/project`。
- `gh` / `glab` / `run` 子命令自动注入对应平台环境变量（GitHub：`GH_TOKEN` / `GITHUB_TOKEN` / `GH_REPO`；GitLab：`GITLAB_TOKEN` / `GL_TOKEN` / `GITLAB_HOST`），不把 token 写到命令行或输出。`glab` 可执行文件查找顺序同 `gh`（`LARK_BRIDGE_GLAB`、`~/.lark-dsh-bridge/bin/glab`、PATH）。
- 没有 `glab` 时用 `api` 子命令直接调 GitLab REST API（自动带 `PRIVATE-TOKEN`，只允许请求对应仓库主机或 GitHub API）。
- 旧命令名 `bin/lark-bridge-github` 保留兼容转发（配置仍会被读取）。
- 本人任务的 prompt 已内置该工具用法，切换模型后也不需要重新寻找 token。
