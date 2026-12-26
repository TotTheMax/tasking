## Context

直连会话（`DirectSessionManager`）目前只认识自己的静态命令（`/agent` `/model` `/new` `/stop` `/help` 等），由 `handleThreadMessage` 的 if 链拦截，未知 `/xxx` 回“未知命令”。opencode v2 提供了两套不同的能力：

- **OpenCode command**：命令注册表按目录返回 `{name, description}`（`GET /api/command`，参数 `location[directory]`），按名字执行 `POST /api/session/{id}/command` 返回 204（不存在为 404 `CommandNotFoundError`，展开失败为 500 `CommandExecutionError`）。register 合并全局 + 仓库 `.opencode/commands/` + 内置 `init/review/goal`，**仓库同名文件可覆盖内置命令**，模板里可含 `!` shell 块（绕过 tool 权限）。
- **TUI 动作**：`/compact` 不在命令注册表里（实测 `session.command {name:"compact"}` 404），对应 `POST /api/session/{id}/compact`，body `{id?（^msg_）, delivery?: "steer"|"queue"}`，异步返回 inbox item；完成/失败体现为 `session.message.list` 里 `type:"compaction"` 消息（`summary` / `recent` / `tokens` / `cost`）。自动压缩默认开启（`compaction.auto: true`）。

契约事实（本机 opencode 2.3.0 验证）：`Command.Info` 只有 `name` + `description`，无 source/能力元数据；`session.compact` 缺 body 返回 400；不存在的 session 返回 404；同 id 冲突返回 409。轮次结算已经以 session idle 记录推进 + 基线护栏为准（ADR 0043），没有 prompt 锚点也能结算。`diffMessagesToEvents` 当前只遍历 `type === "assistant"`，compaction 消息的 tokens/cost 被漏计。

术语见 `CONTEXT.md`：OpenCode command、Tasking command、Session action、Command turn、Compact summary。

## Goals / Non-Goals

**Goals:**

- 直连会话内直接执行 opencode 注册表里的任何命令，命令列表可发现；`compact` 作为会话动作统一暴露在 `/compact` 与 `/cmd compact`。
- 命令轮与普通 prompt 轮共享同一套队列、turn 卡片、结算、用量、中断与重试语义，用户无需学习第二种执行模型。
- 压缩是异步动作：立即 ack，后台观察完成后发带默认折叠摘要的结果卡；不阻塞、不伪造上下文数字。
- 修复 compaction 用量漏计；补齐双语文档与 ADR 0045。

**Non-Goals:**

- 不做 allowlist / 名称覆盖校验 / 默认命令集合配置；不提供 VSCode 命令过滤；不加 `/<name>` 卡片按钮。
- 不在 Jira 绑定话题、intake 群或 worker 路径暴露 opencode 命令 / `/compact`。
- 不为任何命令自动创建 session；不主动推送自动压缩摘要；不展示压缩前后 `ctx` 对比数字。
- 不修改 opencode 配置（`compaction`）或 tasking 既有 `opencode.*` 配置键。

## Decisions

1. **直通、无策略层。** `/cmd` 展示 `command.list` 原样结果（第一行显示 `session.path`，末尾追加 `compact` 项），执行时不预查 `command.list`，直接 `session.command` 并把 404 映射成“未找到 opencode 命令 `<name>`。发送 /cmd 查看可用命令。”。允许仓库同名覆盖内置命令、允许 shell 块，与“在同目录打开 opencode TUI 的信任边界相同”一致；只在用户主动发起的直连会话生效。
   - 否决：allowlist 配置 + 默认 `["review"]` + description 覆盖校验。复杂且启发式校验不可靠，与“简单直接”相悖。
   - 否决：过滤 VSCode 光标类命令。需要随上游维护排除名单，`/cmd` 就是注册表视图。

2. **tasking 命令永远优先；保留名清单单一数据源。** `src/bridge/commands.ts` 维护直连保留命令清单（含 `cmd`、`compact`），派生分发判断、`helpCard()` 文案与未知命令提示，避免 4 处漂移。完整 token 精确匹配（`/reviewer` 不等于 `/review`）。`/cmd <name>` 是显式绕过入口；`compact` 保留给压缩动作，`/compact` 与 `/cmd compact` 都走 `session.compact`，不经 `session.command`。
   - 否决：先调 opencode 失败再回退 tasking；轮次/优先级依赖网络请求且仓库同名文件会抢走 tasking 命令。

3. **参数原文透传。** 去掉开头 `/` 或 `/cmd ` 后，按第一个空白切 name/args；name 支持嵌套 `/`（`team/review`）；args 去掉前导空白后原样传给 `session.command.text`（`$ARGUMENTS` / `$1` / 引号由 opencode 展开）。`/cmd` 后 name token 去掉多余前导 `/`（`/cmd /review` ≡ `/cmd review`）。

4. **命令轮复用 turn 模型。** 直连队列从 `string[]` 改为类型化项（`prompt` / `command`），命令不能与文本用 `\n---\n` 合并；运行中命令排在当前轮之后（不 `steer` 注入）；`runTurn` 增加以命令提交的路径：提交前抓 session/基线与消息基线，`commandSession` 成功才开 turn 卡片，提交失败（404/500/不可达）直接回文本、不开卡；成功后的轮询/结算复用 ADR 0043 的 `baseline_idle`/`outcome` 路径（无 prompt anchor）。执行后刷新 session 的 agent/model 与 tasking 的 `appliedAgent`/`appliedModel`。
   - 重试：`direct_sessions` 新增 `last_command`（JSON：name/text）或统一的上一次提交记录；`/new` 清空；retry 按钮按类型重放 `session.command` 或 `session.prompt`。
   - 否决：跳过 turn 队列直接调 `session.command`（用户看不到卡片/无法中断/结算失配）。

5. **命令必须先有 session。** `session_id === null` 时所有需会话命令（opencode 命令与 `/compact`）拒绝并提示先发消息创建会话；不为命令自动 `session.create`。`/cmd` 列表只需目录，仍可用。

6. **`/compact` 语义与 watcher。** 空闲默认 `delivery:"steer"`，有回合在跑默认 `"queue"`；`/compact steer|queue` 显式覆盖，其他参数回用法。幂等 id 由飞书 `message_id` 派生（前缀 `msg_`，如 `msg_tasking_compact_<sanitized>`）；409 视为已请求。立即 ack（带当前 `ctx ≈`）。watcher 以 `opencode.poll_interval_ms` 轮询 `session.message.list`，按请求 id/`inputID` 或“请求时刻之后的 manual compaction 消息”匹配；已有 watcher 时新请求回“已有压缩在进行中”不再发 API；整体超时复用 `opencode.turn_timeout_ms`（自请求起算）后提示；`/new` `/done`/过期/删除会话时静默停止。完成发卡 `🧹 压缩完成` + 默认折叠 `collapsible_panel`（`summary` 放面板内，`recent` 不展示）；失败发 `🧹 压缩失败：<error.message>`；不显示压缩前后 ctx 对比（新 ctx 要等下一轮 assistant 消息才有）。只对手动触发推送摘要。
   - 否决：同步等待摘要（忙时先等回合结束，用户长时间无反馈）；只发 ack 不展示摘要（丢失“压缩有损、可检查摘要”的价值）。

7. **compaction 用量计入。** `diffMessagesToEvents` 处理 `type:"compaction"` 的 `completed`/`failed` 消息：按 message id 去重把 `tokens` 合入 `TurnUsage` 并发 `step_usage`（不产生内容事件、不改 `contextTokens` 语义）；watcher 观察到手动压缩完成时按同一 message id 去重计入该会话用量，既不漏记也不重复。首次使用真实捕获的 compaction 消息 fixture。

8. **交付物**：`/help` 与未知命令文案更新；`docs/{en,zh}/usage.md` 双语文档；ADR `0045-direct-session-opencode-commands-and-session-actions.md`；`CONTEXT.md` 已加入 5 个术语。

## Risks / Trade-offs

- **仓库命令可含 shell 块且可覆盖内置命令** → 已接受（直通取舍）。只在用户主动发起的直连会话生效，Jira/自动/worker 路径不暴露；ADR 记录。
- **摘要卡片可能很长 / 卡片大小限制** → 摘要放默认折叠面板；如超长按现有卡片降级/截断策略处理并在设计/实现中覆盖截断用例。
- **watcher 与正在跑的 turn 轮询并存** → 独立轻量轮询，只在有活跃手动压缩请求时存在；`/new`/`/done`/过期/超时停止；同一 root 只允许一个 watcher。
- **`session.command` 展开失败 / API 不可达** → 提交阶段失败不开卡、直接文本错误；已提交后轮询失败按既有轮询失败重试语义。
- **长回合中 `queue` 压缩等待超过 `turn_timeout_ms`** → 超时提示用户，不静默；后续可在超时提示里指向 `/status`。
- **compaction 消息可能被挤出消息页** → watcher 只轮询最新页并按 id/时间匹配；若消息被挤出会走超时提示。
- **类型化队列 + `last_command` 迁移** → 现有 SQLite 迁移模式为幂等 `ALTER TABLE`；旧数据 `last_command` 为空时重试回退到 `last_prompt`。

## Test seams（TDD 切片约定）

按公开/可观测边界测试，不 mock 内部协作者：

- `src/driver/session-ops.ts` 导出 `listCommands` / `commandSession` / `compactSession`：测试传 mock `ApiExecFn`，断言发给 `execApi` 的 operation/params/data 与解析结果、错误映射。
- `src/driver/turn-driver.ts` 的 `diffMessagesToEvents` 与 `runTurn`：既有 `tests/driver-turn.test.ts` 的 mock exec + fixture 模式；覆盖 compaction 用量去重、命令提交无 prompt 锚点结算。
- `DirectSessionManager` 公共入口（`handleThreadMessage` / 卡片 action / intake）：沿用 `tests/direct-sessions.test.ts` 的 `FakeFeishu` + fake turn driver 风格，覆盖 `/cmd` 列表、`/<name>` 执行、tasking 优先、无 session 拒绝、队列、提交错误、重试、`/compact` ack/参数/重复/取消/完成与失败卡片。
- `src/bridge/commands.ts` 的解析与文案导出：`tests/commands.test.ts`。
- `BindingStore` 的 `last_command` 读写/迁移：`tests/binding-store.test.ts`。
- fixtures：`tests/fixtures/opencode-v2/rest/`（captured 优先；未捕获标 documented 并在 `provenance.md` 记录）。

## Migration Plan

- `bindings.db` 的 `direct_sessions` 通过现有 `ALTER TABLE` 模式增加可空列（`last_command`）；旧库自动迁移，缺省值不改变旧行为。
- 无配置项新增/删除；旧 WORKFLOW.md 无需迁移。
- 回滚：删除新命令分支与 `last_command` 读取即可；旧数据列留空无害。
