# 群访客权限与 Meego 授权

[返回首页](../README.md)

## 群访客

默认允许群成员 @ 机器人使用访客功能。本人可用 `/revoke group` 关闭当前群，或将 `guest.openAllGroups` 设为 `false` 后逐群 `/allow group`。单群设置优先。私聊只接受本人消息。

- **本人**在群里与私聊使用相同的运行权限，具体取决于 [Agent 配置](configuration.md)。
- **访客**：本机只读；DSH 以 `read-only` 沙箱运行，Claude 用干净配置+PreToolUse hook；两者都禁止 Bash/shell 和本机写入，飞书文档修改由 Guard 单独处理。
- **本地文件**：访客调用 DSH 的 `read` / `read_image` / `glob` / `grep`，或 Claude 的 `Read` / `Glob` / `Grep` / `view_image` 时，读取访客自己消息里发送的附件（下载到本轮附件目录）免授权；其它本机读取按路径和工具判断，工作区普通文件等低风险请求可自动放行，其余向本人私聊发送授权卡（显示访客、群、请求、工具与参数），按钮为「允许本次 / 本轮都允许 / 拒绝本次 / 本轮拒绝」；默认 120 秒未处理自动拒绝。也可私聊 `/approve <编号> [round]`、`/deny <编号> [round]`。本轮放行按类型独立生效（读文件 / 读文档 / 改文档 / 消息检索及全文 / 群内发文件互不连带）；**本轮拒绝**会拒绝本轮后续所有数据访问请求，不再生成授权卡，并让其它挂起的授权卡失效。
- **飞书文档**：访客通过 `feishu_read_doc` 工具（DSH 插件或桥 MCP）读取。支持 `docx` / `doc` / `wiki`（自动解包底层类型）/ `sheets`（支持 `?sheet=` 与 `?range=`）/ `base` / `slides` / `mindnotes` / `minutes` / `file` 链接；访客在自己消息里发出的文档链接、文档协作者包含该群、或链接分享为组织内可读/公开可读时自动放行；否则向本人发起授权。判断用本机 `lark-cli` 的本人 user 身份查询。
- **飞书文档修改**：`feishu_update_doc` 仅支持 docx 或指向 docx 的 wiki。`title` 单独更新页面根块；`replacements` 只匹配原始正文，不跨提及等非文本元素。重叠取最靠前、同起点最长的原文。正文分页异常时不写入，已写入部分块时报告部分完成。访客自己发来或已向群开放的文档免单独审批，其它文档默认需本人批准修改。
- **飞书消息**：`feishu_search_messages` 返回摘要和消息 ID；`feishu_read_message` 按 ID 展开正文及话题回复。引用历史消息只可原样使用该条消息的 `message_app_link`（保留全部参数），不按 ID 拼接，不用正文链接或父消息链接代替。摘要缺链接时在权限内按 ID 回查；已删除、无权或仍缺链接则注明「未取得原消息链接」，只列可公开的群名、时间、发送人和检索关键词。访客结果脱敏并做出口审计，敏感或无法完整审计时转本人授权。`get_recent_notices` 按需读取当前聊天最近 7 天的定时通报（最多 3 条）。
- **会话隔离**：访客会话按「群 + 话题 + 用户」独立，不与本人共用上下文；卡片顶部带「访客只读」标签，等待授权时状态变为「等待本人授权」。

- 可选 `guest.approvalTimeoutMs`：授权卡等待时长（毫秒，默认 120000）。
- 可选 `guest.autoApprove`：按「群 + 访客 openId」免授权的白名单数组（字段 `chatId`、`openId`、`label`）。命中后该访客在该群的本地文件读取、飞书文档读取与修改免单独审批；飞书消息仍走出口审计。不能写本地文件或发送附件。

## 飞书文档和消息权限

- **前置授权**：本机 `lark-cli` 需绑定本人 user 身份并授权以下 scope：`docs:permission.member:retrieve`、`docs:permission.setting:read`、`search:message`；文档读取另需 `docx:document:readonly`、`sheets:spreadsheet:read`、`wiki:node:retrieve`（`base` / `slides` / `minutes` / `mindnotes` / `file` 按 CLI 返回的 missing scope 补授权）。命令：
  ```bash
  lark-cli auth login --scope "docs:permission.member:retrieve docs:permission.setting:read search:message"
  ```
  未授权时「共享文档免授权」和「搜索本人消息」会失败（本地文件读取授权不受影响）。

## Meego 业务授权

默认关闭。业务名称用 Meego，命令行工具和配置键沿用 `meegle` 和 `meegleProfiles`。

在对应 profile 的状态目录中单独管理 `business-grants.json`（当前服务用户持有的普通文件，权限 600）。例：

```json
{"grants":[{"appId":"cli_example","chatId":"oc_group","senderId":"ou_member","projectKey":"meego_space_key","actions":["status","transition","naming"]}],"meegleProfiles":{"oc_group":"example_profile"}}
```

仅匹配本应用视角的真人 open_id、已开启访客访问的原群、指定业务和指定 Meego 空间。`meegleProfiles` 可按群指定 `meegle --profile <name>`，让该群所有授权的流转都走指定账号（profile 名称限 1 至 40 位字母、数字、下划线或连字符）；未配置时使用本机当前 profile。没有通配符，不授予 Shell、私人消息搜索、通用 Meego API 或主人权限。变更文件后按请求重新核对，关群或撤权可阻止下一次操作；已发出的请求不能撤销。

- `确认项目状态`：从本群保留的通报中按 `daily-report` 查找最近 24 小时的最新日报，核对提审未流转清单。流转草稿绑定生成时的群账号配置，切换或取消指定账号后需重新生成草稿。依赖已登录的 `meegle` CLI，限定「社交业务线 / Features」及已核实的 iOS 多包 1.0、1.1 模板。
- `流转确认`：在原话题生成草稿，列出匹配的工作项、当前状态、所需前置和目标。仅原发起人可在 15 分钟内点原卡确认或取消，不再请求本人审批。重启后旧卡无效。每步只确认预览中处于进行中的节点，回读不符、日报变化或权限失效立即停止；部分执行不自动回滚，结果不确定不重发。未匹配项、建下一版本和过审不在本授权内。
- `帮我生成项目名称，主题是…`：独立无工具访客会话，仅生成候选，不读历史或写入项目。
