# 插件接入与验收

桥负责可信身份、工具下发、权限复核、取消、生命周期与自检。插件负责业务授权、工具、状态及可选的专属路由。插件运行在桥进程内，只安装审核过的仓库代码。

## 普通插件

1. 在 `plugins/<id>/plugin.mjs` 导出 `createPlugin(context)`。ID 以小写字母或数字开头，只用小写字母、数字、短横线和下划线，最长 64 字符。加载器跳过软链入口，不从配置加载代码。
2. 在对应 profile 的 `<stateDir>/plugins/<id>/config.json` 设 `enabled` 为 `true`，重启对应 profile 加载。无配置时关闭。停用时改为 `false` 并重启，状态由插件保留。配置中不放执行路径或凭据。
3. 工厂可异步返回实例。`context` 包含 `profile`、`appId`、插件专属 `stateDir`、`rootDir`、`config`、`channel` 和 `log`。不要把这些对象原样交给模型。
4. 同步 `toolsForRun(run)` 返回含 `name`、`description`、`inputSchema` 的数组。`handleTool(run, name, args)` 可异步执行。普通插件仅参与普通轮。工具名称避开内置工具，冲突名称拒绝调用。工具描述 JSON 总限额 64 KiB，按发现顺序整组接纳，跳过超限或不可序列化的插件，后续小插件仍可下发。

最小可运行示例见 [notice/plugin.mjs](./examples/notice/plugin.mjs)。将 `notice` 目录复制到 `plugins/`，用实际群 ID 替换配置中的示例值即可作为普通插件使用。示例只读取配置，不写飞书。

```json
{"enabled":true,"groups":{"oc_example":{"enabled":true,"text":"周五下午例会"}}}
```

## 受限业务

把 [示例策略](./examples/notice.js) 放在 `plugins/routes/notice.js`，在 `plugins/routes/index.js` 导入并将 `notice` 加入 `policies`。策略与实例分离，保持同步、无 I/O、无业务实例依赖。无需修改 `src/`。静态策略随桥一起装载，发布前检查导入和语法。

- `match(run, previous)` 仅看直接群消息与同插件上轮标记。未命中返回 `null`。返回 `{ tools: [...] }` 时只向模型下发当前插件的获准子集，`prompt` 提供专属提示。不同插件与普通轮不共用模型会话。升级前只有 `taskOnly` 标记的旧会话可由原策略声明 `legacyTaskOnly` 识别追问，首次命中重新建立模型会话。
- 返回 `{ direct: '工具名' }` 时，桥直接传 `{}` 调用该工具，成功结果为 `{ ok: true, text }`。`probe` 用于启动时检查对应群的工具可见性，不执行工具。
- 配置中的 `groups` 确定受限路由范围。已配置群即使停用或实例缺失，也要保留匹配规则。路由冲突、异常或工具不可用时拒绝执行。不要移除仍需保护的策略。配置损坏时保守匹配业务请求。

## 权限与生命周期

- 只信任桥传入的 `run`。直接群消息提供 `source`、`role`、`chatType`、`chatId`、`senderId`、`messageId`、`rootId`、`threadId`、`text`、`mentions`。受限轮另有 `pluginId`。不从 `args`、引用或附件取得身份。访客须额外导出静态 `guestTools` 名称数组，并通过群授权、动态工具筛选和业务鉴权。
- `load` 和 `start` 并行于其他实例，单实例默认共 10 秒。超时或失败会进入自检，晚到实例只清理。同步阻塞代码仍会占用整个事件循环。`abort()` 应立即停调度并拒绝后续操作，`stop()` 等待收尾并释放资源。桥默认最多等 5 秒，超时明确报错，未落定的异步工作仍需插件配合结束。
- Guard 复核本轮工具及实时授权。停止、超时、执行结束或调用方断线会中止对应 `run.signal`。每次异步等待后，尤其在写入前，复核信号、业务授权和访客的 `run.guestAccessCheck()`。已发请求仍须记录结果，未知结果禁止盲重试。错误日志只记固定阶段与安全错误码。

- 可选的 `onOwnerReply(run, reply)` 只接收本人在群里普通轮次的成功回复，包含 `text`、`messageId`、`startedAt`、`finishedAt`。不传工具输入输出。插件自行检查群绑定和数据来源，不能把回复正文当作成功凭据。失败不影响原回复。

## 离线验收

执行 `node --test test/plugin-*.test.mjs test/startup-check.test.mjs test/task-assistant-*.test.mjs`，再执行 `npm test`。使用临时 profile、模拟飞书接口与本机 Guard。新增插件覆盖授权与撤销、重复调用、断线、启动失败、停用及工具冲突。受限插件另测跨插件会话、直接调用、无权或故障时禁止回退。业务案例见 [任务助手](./task-assistant/README.md)。
