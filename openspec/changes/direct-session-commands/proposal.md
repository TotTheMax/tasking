## Why

直连会话（direct session）里，tasking 只有自己的一小套命令；opencode 的 prompt 命令（`/review`、`/init`、`/goal`、仓库 `.opencode/commands/*.md`）和手动压缩（TUI 的 `/compact` → `session.compact`）都用不了。用户要在飞书里触发“按 opencode 已有命令/流程跑一轮”，目前只能把整段 prompt 手打出来；想提前压缩长会话上下文也没有入口（虽然后台自动压缩默认开启，但用户无法在合适的检查点手动触发）。

opencode v2 已经把两件事分清楚了：prompt 命令走统一注册表（`command.list` + `session.command`）；手动压缩不是命令，是 `session.compact` 动作。这次把两者以“用户最简单直接”的方式接进直连会话：opencode 能执行的命令 tasking 直接执行，不引入 allowlist / 覆盖校验，同时把 `compact` 作为保留的会话动作统一暴露。

## What Changes

- **直连会话命令入口**：
  - 直接 `/<name> [args]` 执行 opencode 注册表里的命令（`session.command`）；tasking 原生命令永远优先。
  - `/cmd`（无参）列出当前 `session.path` 下 `command.list` 的全部命令（不过滤 VSCode 相关命令）+ 末尾追加 `compact`；`/cmd <name> [args]` 显式绕过与 tasking 命令的重名。
  - 命令名/参数按第一个空白切分，参数原样透传给 `session.command` 的 `text`；支持嵌套名（`team/review`）；`/cmd` 后 name token 容忍多余前导 `/`。
  - 判断“是不是 tasking 命令”由单一保留名清单派生（驱动分发、`/help`、未知命令提示同源）。
- **命令轮次**：执行 opencode 命令复用现有直连 turn 机制（排队、turn 卡片、结算、用量、中断），只是提交动作换成 `session.command`；运行中排队不注入；提交成功才开卡片，提交失败（404/500/不可达）直接回文本不开卡；重试按钮重放上一次提交（prompt 或 command）；执行后重同步 agent/model。
- **`/compact` 会话动作**：`compact` 名字保留给压缩动作，`/compact` 与 `/cmd compact` 都调用 `session.compact`。空闲默认 `steer`，有回合在跑默认 `queue`；支持 `/compact steer|queue` 覆盖。幂等 id 由消息 id 派生，409 视为已请求。立即 ack；后台观察压缩完成/失败后发结果卡片，摘要放在默认折叠的 `collapsible_panel` 中（失败发原因）；超时复用 `opencode.turn_timeout_ms`、重复请求拦截、`/new` `/done` 过期时静默停止；自动压缩不主动推送摘要。
- **会话语义**：`session_id` 为空时所有需会话的命令（opencode 命令与 `/compact`）拒绝，不自动建 session；`/cmd` 列表只依赖目录仍可用。
- **用量统计修复**：`diffMessagesToEvents` 处理 `type:"compaction"` 消息的 `tokens`/`cost`，按 message id 去重计入（自动与手动压缩都覆盖）。
- **文案与文档**：`/help`、未知命令提示、`/cmd` 文案；`docs/{en,zh}/usage.md`；ADR 0045；`CONTEXT.md` 已新增 OpenCode command / Tasking command / Session action / Command turn / Compact summary 五个术语。
- **明确不做**：allowlist / 名称覆盖校验 / 默认命令集合配置；VSCode 命令过滤；Jira 绑定话题、intake、worker 的命令支持；自动建 session；压缩前后 ctx 对比数字；自动压缩摘要主动推送；`/<name>` 卡片按钮。

## Capabilities

### New Capabilities

（无——全部为既有 capability 的需求变更）

### Modified Capabilities

- `direct-sessions`: 直连会话新增 opencode 命令直通（`/cmd` 列表、`/<name>` 执行、tasking 命令优先与保留名清单）与手动压缩会话动作（`/compact [steer|queue]`、幂等请求、完成/失败结果卡片与摘要展示、无 session 拒绝、后台观察的边界）；命令轮次复用现有 turn 队列/卡片/结算/重试，需调整消息队列为类型化队列项；保留 `last_command` 持久化以支持重试。
- `opencode-v2-driver`: `session-ops` 新增 `listCommands` / `commandSession` / `compactSession` 及错误映射（CommandNotFound/CommandExecution/Conflict）；`runTurn` 支持以命令提交一轮（无 prompt 锚点，靠既有 baseline idle/outcome 结算）；`diffMessagesToEvents` 计入 compaction 消息的 tokens/cost（按 message id 去重，不改 contextTokens 语义）。

## Impact

- 代码：`src/driver/session-ops.ts`（3 个新 API 封装 + 类型）、`src/driver/turn-driver.ts`（命令提交、compaction 用量 diff）、`src/direct/manager.ts`（命令分发、类型化队列、命令轮、compact 动作与 watcher、重试、agent/model 同步）、`src/bridge/commands.ts`（保留名单一来源、解析、`/help` 与未知命令文案）、`src/bridge/binding-store.ts`（`last_command` 列与迁移）、`src/config/config-types.ts`（仅 `last_command` 相关如有；不新增配置键）。
- fixtures：`tests/fixtures/opencode-v2/rest/` 新增 captured `command-list.json`、`session-compact.json`、`command-not-found.json`、compaction completed/failed 消息（按仓库 fixture-first 规约；未捕获前标 documented）。
- 测试：`tests/driver-session-ops.test.ts`、`tests/driver-turn.test.ts`、`tests/direct-sessions.test.ts`、`tests/bridge-commands` 相关（`tests/commands.test.ts`）、`tests/binding-store.test.ts`；无新卡片按钮故不涉及 `card-roundtrip`；mock E2E 若直连流程覆盖则跑 `npm run test:e2e`。
- 文档：`docs/adr/0045-direct-session-opencode-commands-and-session-actions.md`、`docs/{en,zh}/usage.md`、`CONTEXT.md`（已写入）。
- 门禁：`npm run lint` / `npm run typecheck` / `npm test` / `npm run test:e2e`；真实 API 集成若环境可达则按 `AGENTS.md` 执行。
