## 1. Fixtures 与 driver 封装（vertical TDD：先写失败测试再实现）

- [x] 1.1 先捕获/落盘 fixtures 并登记 provenance：`tests/fixtures/opencode-v2/rest/command-list.json`、`session-compact.json`、`command-not-found.json`、`message-list-compaction-completed.json`、`message-list-compaction-failed.json`（优先真机 captured，未捕获前标 documented 并在 `provenance.md` 记录）
- [x] 1.2 先写 `tests/driver-session-ops.test.ts` 失败测试（mock `ApiExecFn` 断言 operation/query/body 与解析），再实现 `listCommands`（`location[directory]`）
- [x] 1.3 先写失败测试（204 成功、404 `CommandNotFoundError` 保留分类），再实现 `commandSession`（`session.command`，`{name,text}`）
- [x] 1.4 先写失败测试（body `{id?,delivery?}` 解析 `{id,delivery,createdAt}`、404/409 错误分类），再实现 `compactSession`（`session.compact`）

## 2. Turn driver：compaction 用量与命令轮提交

- [x] 2.1 先写 `tests/driver-turn.test.ts` 失败测试（completed/failed compaction 计入 usage 并发 `step_usage`；同 message id 去重；不产生内容事件、不改 `contextTokens`），再改 `diffMessagesToEvents` 实现并保持现有测试全绿
- [x] 2.2 先写失败测试（命令轮提交前抓基线、`session.command` 代替 `session.prompt`、无 prompt 锚点靠 baseline idle/outcome 结算、提交失败抛出且不进入轮询、不调用 `command.list`），再扩展 `runTurn` 支持命令提交

## 3. 存储与命令解析单一数据源

- [x] 3.1 先写 `tests/binding-store.test.ts` 失败测试（`last_command` 列迁移、读写、`/new` 清空），再在 `src/bridge/binding-store.ts` 增加可空列、迁移与更新/读取
- [x] 3.2 先写 `tests/commands.test.ts` 失败测试（直连保留名清单为单一数据源、`/cmd` 与 `/compact` 解析、参数按第一个空白切分、name token 去前导 `/`、`/help` 与未知命令提示由清单派生），再在 `src/bridge/commands.ts` 实现解析与文案

## 4. DirectSessionManager：命令直通与压缩动作

- [x] 4.1 先写 `tests/direct-sessions.test.ts` 失败测试（`/cmd` 列表卡：第一行目录、`command.list` 原样条目不过滤、末尾 `compact` 与用法；失败回错误文本；空列表仍出卡；无 session 时 `/cmd` 可用），再实现 `/cmd` 列表
- [x] 4.2 先写失败测试（`/<name>` 直通与 `/cmd <name>` 显式绕过、tasking 命令优先、嵌套名/参数原文透传、404 回“未找到…”且不开卡、未知命令提示），再实现分发执行
- [x] 4.3 先写失败测试（队列项类型化、运行中命令排队不注入、不与文本合并、提交成功才开 turn 卡片、500/不可达提交失败直接回文本不开卡），再改造 `rt.queue` 与 turn 执行路径
- [x] 4.4 先写失败测试（`session_id === null` 时 `/review` 与 `/compact` 均拒绝且不调用 `session.create`），再实现无 session 守卫
- [x] 4.5 先写失败测试（失败命令轮点重试按原 name/text 重放 `session.command`、`/new` 后清空、命令改 agent/model 后重同步），再实现重试与状态重同步
- [x] 4.6 先写失败测试（`/compact` 空闲默认 `steer`、忙默认 `queue`、`/compact steer|queue` 覆盖、非法参数用法提示、`/cmd compact` 同路由、幂等 id 以 `msg_` 前缀由 message_id 派生、409 视为已请求、ack 含当前 `ctx ≈`），再实现 `executeCompact`
- [x] 4.7 先写失败测试（watcher 轮询 completed 发含默认折叠 `collapsible_panel` 摘要的完成卡且无 ctx 对比数字、failed 发原因、重复请求拦截、超时用 `opencode.turn_timeout_ms` 并提示、`/new` `/done` 过期静默停止、compaction 用量按 message id 去重计入会话用量），再实现 watcher 与卡片

## 5. 决策记录、文档与门禁

- [x] 5.1 写 `docs/adr/0045-direct-session-opencode-commands-and-session-actions.md`（直通信任取舍、tasking 优先与 compact 保留名、命令轮复用 turn、需已有 session、压缩摘要观察与被否决方案）
- [x] 5.2 更新 `docs/{en,zh}/usage.md` 直连命令文档（`/cmd`、`/<name>`、`/compact`），并确认 `CONTEXT.md` 五术语已提交
- [x] 5.3 按 `AGENTS.md` 跑门禁：`npm run lint`、`npm run typecheck`、`npm test`、`npm run test:e2e`；真实 API 集成（`npm run test:integration`）在环境可达时执行，否则在 PR/提交说明中注明原因
