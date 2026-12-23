# Task Assistant 插件说明

## 定位与能力边界

- 在**已启用群**中，桥的模型根据用户消息选择创建、查询、维护工具。插件按飞书 Task v2 的实时数据执行。逾期检查和日报定时运行，不调用模型。
- 飞书 Task v2 是任务真源。插件不维护独立任务清单，**不提供固定清单、全量任务列表或任务搜索**；只对本地 `state.json` 中本群已关联的 `taskGuid` 逐条实时 GET。关联之外的飞书任务不会出现在查询、跟进或日报中。
- 默认仅 owner（主人）可在直接群消息中调用管理工具；成员窄工具只在显式配置且桥已开启该群访客权限时开放，不向访客开放 owner 工具，不支持私聊、relay、cron 调用。
- 进度、ETA、阻塞原因只保存在本地上下文，不 PATCH 飞书任务、不改 `due`；只有显式“完成”“正式改期”等管理动作或成员明确完成才写飞书任务；不设置原生提醒。
- 取消任务需同群同话题的后续直接消息精确原文“确认删除 <6 位确认码>”二次确认，删除前重新 GET 校验任务快照与授权，确认记录原子消费；超时、失败或未知不假成功、不盲重删。取消成功后停催、跳过后续查询、不计入完成统计，仅留最小审计。

## 安装与配置

前提：使用含通用插件加载器、Guard 和对应运行时适配的桥版本。旧版桥仅复制插件目录不会生效。应用需要任务读写、读取群成员和根消息、在目标群回复消息的权限。默认 `<rootDir>` 为 `~/.lark-dsh-bridge`；默认 profile 的 `<stateDir>` 等于 `<rootDir>`，其他 profile 为 `<rootDir>/profiles/<name>`。只运行一个使用该状态目录的实例。

1. 确认桥的 `plugins/task-assistant/` 包含 `plugin.mjs`、`store.mjs`、`maintain.mjs`、`checker.mjs`、`transport.mjs`。加载器按目录发现插件，无需另设工具清单。
2. 在对应 profile 的插件状态目录创建配置：`<stateDir>/plugins/task-assistant/config.json`：

```json
{
  "enabled": true,
  "groups": {
    "oc_xxxxxxxxxxxxxxxx": {
      "enabled": true,
      "timezone": "Asia/Shanghai",
      "workHours": { "start": "09:30", "end": "19:00" },
      "workdays": [1, 2, 3, 4, 5],
      "quietHours": { "start": "21:00", "end": "09:00" },
      "memberAccess": true,
      "report": {
        "chatId": "oc_xxxxxxxxxxxxxxxx",
        "rootMessageId": "om_xxxxxxxxxxxxxxxx",
        "time": "18:30"
      }
    }
  }
}
```

   - `enabled` 为插件总开关；`groups[chatId].enabled` 为群开关；停用群或总开关后拒绝工具与定时调用。
   - `timezone` 默认 `Asia/Shanghai`；`workHours` 默认 `09:30–19:00`（也可用 `workStart`/`workEnd`）；`workdays` 默认周一至周五；`quietHours` 为可选免打扰时段。
   - `memberAccess: true` 仅对桥已开启访客权限的群生效；成员只获得 `task_assigned_query` 与 `task_assigned_update`，后者只支持 `feedback`（当前负责人本人原话题反馈）与 `complete`（仅当前唯一负责人本人明确完成，会签/多负责人拒绝）。
   - `report` 可选；必须与当前群同 `chatId` 且 `rootMessageId` 为原话题根消息 `om_...`，否则不发日报。
3. 配置静态群绑定文件 `<rootDir>/task-assistant/bindings/groups.json`：

```json
{
  "oc_xxxxxxxxxxxxxxxx": {
    "profile": "default",
    "appId": "cli_xxxxxxxxxxxxxxxx"
  }
}
```

   绑定中的 `profile`、`appId` 必须与当前运行桥实例一致；不匹配、缺失或跨 app 均拒绝全部工具写入、回读与定时发送。不要自动改绑或复用其它 app 的 open_id。
4. 启动或重启对应 profile 加载配置。**`config.json` 不热更新**，修改后必须重启才生效；绑定文件会在运行中复核。插件只在有启用且绑定匹配的群时启动一个 5 分钟定时器。配置时间是检查窗口起点，不保证整点发送。

## 使用示例

在启用群里 @ 绑定的助手。以下是预期用法，先在测试群验证实际模型路由：

- 管理者：「明天下午 5 点前我交需求稿，@同事 负责周五中午前给设计稿，我关注设计稿。」遇到人员重名、日期不明确时先澄清。
- 成员：「我负责和关注的任务有哪些？」在原话题反馈「设计稿已完成一半，预计明天 16:00 交付」。预计时间不修改正式截止。若同话题有多条任务，需指明目标。
- 管理者：「把设计稿正式改到周五 18:00」「设计稿不用再催了」分别是改期和停催。取消先查看预览，再由原请求人在同一话题单独发送 `确认删除 ABC123`（用实际短码替换示例，默认 5 分钟内有效）。

## 通知边界（个人跟进与日报）

- **个人跟进**：仅在工作日且 `workHours` 内（时段外顺延）；严格 `now > due`、非全天、实时未完成、未停催/取消/阻塞、ETA 已过（若有）、实时任务中有唯一可用的用户负责人 `open_id` 时，向原任务 `om_...` 话题发送一次并 @ 该负责人。每任务每业务日最多一次；发送前先落去重 claim 并 `save`，失败不盲重发。
- **停催**：`stop_followup` 只设本地 `followupStopped=true`，保留飞书任务与统计；即使后续反馈或改派也不自动解除停催。
- **日报**：仅工作日且在 `report.time` 至工作时段结束窗口内发送（默认 18:30–19:00，过期不发）；仅发同群配置的 `report.chatId`/`report.rootMessageId`；不 @；按群时区统计今日完成、逾期未完、阻塞进度（阻塞同时可计逾期/明日）、明日到期；无动态不发空报；缺数据任务注明“未核实”且不计入统计；每群每业务日 `plans['__daily_report__:<日期>']` 去重。
- **成员边界**：成员查询只回读当前群关联任务并按实时 `members` 用户 `open_id` 精确过滤为本人负责或关注；无关、未知、失败、GUID 不匹配、跨群任务不可见，不返回其标题、GUID、错误、计数或历史。成员反馈只允许当前负责人本人在原任务话题提交；未授权/非负责人错误统一；多人会签提示仅当前负责人可见。成员完成仅当前唯一负责人本人明确 `complete` 才写。
- 不发私聊个人提醒，不向未配置的群发送，不在工作时段外/免打扰时段发送。

## 停用与卸载

- **临时停用群**：将 `groups[chatId].enabled` 设为 `false`（或关闭 `memberAccess` 仅撤成员入口），重启对应 profile 并核对工具不再下发。单改文件不能停止已运行的定时器；已发出的请求也不能保证撤回。
- **停用插件**：将 `config.json` 的 `enabled` 设为 `false` 后重启桥，或通过桥的插件停止流程 `abort/stop`；`stop` 会清除定时器并停止后续调用。停用不会删除本地关联和飞书记录。
- **卸载**：先停用插件并停止桥；再移除 `plugins/task-assistant/` 目录与 `<stateDir>/plugins/task-assistant/` 配置/状态；确认不再需要历史后，按需移除 `<rootDir>/task-assistant/bindings/groups.json` 中对应群绑定。卸载不会自动删除飞书任务；已创建任务仍保留在飞书 Task 中。

## 回滚与备份

- 升级/修改前备份：`<stateDir>/plugins/task-assistant/`（含 `state.json` 与配置）及 `<rootDir>/task-assistant/bindings/groups.json`。
- 回滚步骤：先停用群或插件并等待 `stop` 完成 → 恢复旧版本插件文件、配置与绑定 → 启动桥并核对 `state.json` 中的 `associations/plans`（含跟进/日报去重、反馈上下文）与飞书任务仍可实时 GET → 再逐步重开群。不要在不了解影响时直接覆盖或删除状态文件；损坏/结构异常状态会被拒绝且不会覆盖原文件。

## 常见限制

- 只支持本插件关联的任务；不支持导入已有任意任务或全量搜索。
- 插件不提供恢复已删除任务的操作。仅在原请求人后续精确确认且快照未变化时执行一次 DELETE；失败或超时须先回读核对，不自动重试。
- 工作日按星期配置，不自动识别法定节假日或调休。时区无效时跳过检查。日报按群时区展示 ETA，隐藏空栏目；只有未核实项时不发。插件不设置原生提醒，不控制个人飞书客户端通知。
- 成员入口不提供 owner 创建/改期/改派/关注人/停催/取消/删除等工具；`memberAccess` 外的群不暴露成员工具。
- 时区、工作日、时段、日报时间与 TTL 等均为本地配置；真实飞书字段与权限效果需由实际测试验收确认。
