## MODIFIED Requirements

### Requirement: 每 turn 子进程执行复用 worker 原语
直连 turn SHALL 经 opencode-v2-driver 驱动（与 worker 层同一驱动器实例语义）：首 turn `session.create`（`location.directory`=固定目录、model/variant 映射、直连 `auto_approve` 生效时全放 ruleset）→ `session.prompt`；后续轮对同一 session 继续 prompt。由 OpenCode command 提交的命令轮 SHALL 以 `session.command` 代替 `session.prompt` 提交，其余创建/续跑语义一致。超时/不活跃/审批等待语义 SHALL 与 worker 层一致（复用 `opencode.turn_timeout_ms` / `opencode.inactivity_timeout_ms` / `opencode.permission_timeout_ms`）。直连路径 SHALL 不执行 workspace 创建、hooks、MCP 注入或 Liquid 模板渲染，SHALL NOT 写入目标目录任何 `.opencode/` 配置。

#### Scenario: 首 turn 命令语义
- **WHEN** 新会话首 turn 以消息 `跑测试` 在 `/repos/tasking` 执行（auto_approve=false）
- **THEN** `session.create` 携带 location.directory=`/repos/tasking`，`session.prompt` 投递 `跑测试`，会话不带全放 ruleset

#### Scenario: 继承 tasking 的 agent/model/variant
- **WHEN** `opencode.agent=review`、`opencode.model=deepseek/deepseek-v4-flash`、`opencode.variant=high`
- **THEN** 创建参数携带 agent=review 与 model ref `{id:"deepseek-v4-flash", providerID:"deepseek", variant:"high"}`
- **AND** 任一字段为空/null 时对应参数省略

#### Scenario: 续跑 turn 同一 session
- **WHEN** 既有会话以 session_id `ses_x` 续跑
- **THEN** 对 `ses_x` 继续 `session.prompt`

#### Scenario: 命令轮以 session.command 提交
- **WHEN** 既有会话执行 `/review HEAD~1`
- **THEN** 对 `ses_x` 调用 `session.command`（name=`review`，text=`HEAD~1`），不调用 `session.prompt`

## ADDED Requirements

### Requirement: 直连会话执行 OpenCode command
直连话题中的斜杠命令 SHALL 按以下顺序解析：先按完整 token 精确匹配 tasking 保留命令（永远优先）；其余 `/<name> [args]` SHALL 作为 OpenCode command 直接调用 `session.command` 执行，不预先调用 `command.list` 校验存在性。命令名与参数 SHALL 按第一个空白切分，命令名支持嵌套 `/`，参数去掉前导空白后原样作为 `text` 透传，不做引号/占位符改写。`/cmd`（无参数）SHALL 返回当前 `session.path` 的 `command.list` 全部条目（不过滤 VSCode 相关命令、按返回顺序）、第一行显示目录、末尾追加 `compact` 项及用法提示；列表获取失败 SHALL 回复错误文本；列表为空 SHALL 仍出卡片。「是不是 tasking 命令」的保留名清单 SHALL 为单一数据源并派生分发、`/help` 文案与未知命令提示。`/cmd <name> [args]` SHALL 绕过重名强制按 OpenCode command 执行，且 name token 的多余前导 `/` SHALL 被去掉。未知命令提示 SHALL 同时指向 `/help` 与 `/cmd`。

#### Scenario: 直接执行 opencode 命令
- **WHEN** 直连话题收到 `/review HEAD~1`，且当前会话空闲
- **THEN** 系统以 `session.command`（name=`review`，text=`HEAD~1`）提交一轮，不调用 `command.list`

#### Scenario: 嵌套命令名与参数原文透传
- **WHEN** 直连话题收到 `/team/review "src/a b.ts" HEAD~1`
- **THEN** `session.command` 的 name 为 `team/review`，text 为 `"src/a b.ts" HEAD~1`（引号与空格不被 tasking 改写）

#### Scenario: tasking 命令优先于同名 opencode 命令
- **WHEN** 仓库存在 `.opencode/commands/agent.md`，用户发送 `/agent plan`
- **THEN** 执行 tasking 的 `/agent`，不调用 `session.command`

#### Scenario: /cmd 显式绕过重名
- **WHEN** 仓库存在 `.opencode/commands/agent.md`，用户发送 `/cmd agent plan`
- **THEN** 系统以 `session.command`（name=`agent`，text=`plan`）执行 opencode 命令

#### Scenario: /cmd 容忍多余前导斜杠
- **WHEN** 用户发送 `/cmd /review HEAD~1`
- **THEN** 系统以 name=`review` 调用 `session.command`

#### Scenario: /cmd 列表卡片
- **WHEN** 用户发送 `/cmd`，`command.list` 返回 `review`、`init` 等条目
- **THEN** 卡片第一行显示 `session.path`，列出全部条目（含 VSCode 相关命令），末尾含 `compact` 项与用法提示

#### Scenario: /cmd 列表获取失败与为空
- **WHEN** `command.list` 调用失败
- **THEN** 系统回复包含失败原因的普通文本，不发明细卡片
- **WHEN** `command.list` 成功但返回空列表
- **THEN** 系统仍返回卡片，说明未发现命令并保留 `compact` 项与用法

#### Scenario: 命令不存在
- **WHEN** 用户发送 `/nope` 或 `/cmd nope`，`session.command` 返回 404 `CommandNotFoundError`
- **THEN** 系统直接回复“未找到 opencode 命令 …。发送 /cmd 查看可用命令。”，且不创建 turn 卡片

#### Scenario: tasking 保留命令提示同源
- **WHEN** 用户发送未知斜杠命令
- **THEN** 回复提示包含 `/help` 与 `/cmd`，且保留命令清单与 `/help`、分发使用同一数据源

#### Scenario: 无会话时拒绝需会话命令
- **WHEN** 直连会话 `session_id` 为空，用户发送 `/review` 或 `/compact`
- **THEN** 系统回复需先发消息创建会话的提示，不自动 `session.create`

### Requirement: 命令轮复用 turn 机制与重试
OpenCode command 的执行 SHALL 与普通 prompt 轮共享 turn 机制：运行中命令 SHALL 进入类型化队列排到当前轮之后（不与文本合并为同一 prompt、不向运行中的 session 注入）；提交成功才创建 turn 卡片，提交阶段的 404/500/不可达 SHALL 直接回复错误文本且不开卡片；已提交后的轮询、结算、取消、用量 SHALL 复用现有 turn 语义（无 prompt 锚点，靠 baseline idle 与 outcome 结算）。执行命令后 SHALL 重新同步 session 的 agent/model 与 tasking 侧应用值。重试按钮 SHALL 重放上一次提交；上一次为命令时按原 name/text 重新调用 `session.command`，命令提交信息 SHALL 持久化并在 `/new` 时清空。

#### Scenario: 运行中命令排队不注入
- **WHEN** 当前有回合在运行，用户发送 `/review HEAD~1`
- **THEN** 命令进入队列，当前轮结束后再以 `session.command` 提交，不立即向运行中的 session 发包

#### Scenario: 命令轮使用 turn 卡片与结算
- **WHEN** `/review` 提交成功
- **THEN** 系统创建 turn 卡片并按会话 idle 记录 + 基线护栏结算，完成消息与普通轮一致

#### Scenario: 提交失败不开卡
- **WHEN** `session.command` 提交时返回 500 或 API 不可达
- **THEN** 系统直接回复错误文本，不创建 turn 卡片

#### Scenario: 重试重放上一次命令
- **WHEN** 命令轮失败后用户点击卡片上的重试按钮
- **THEN** 系统以相同的 name/text 重新调用 `session.command`，而不是重发上一个普通 prompt

#### Scenario: 命令改 agent/model 后重同步
- **WHEN** 命令模板 frontmatter 改变了 session 的 agent 或 model
- **THEN** 执行后 tasking 的应用值与 session 实际值保持同步

### Requirement: /compact 会话动作
`compact` SHALL 作为保留的 Session action：`/compact [steer|queue]` 与 `/cmd compact [steer|queue]` 都 SHALL 调用 `session.compact`，不经过 `session.command`。空闲时默认 `delivery:"steer"`；当前有回合在运行时默认 `delivery:"queue"`；显式参数覆盖默认，其余参数 SHALL 回复用法提示。幂等 id SHALL 由飞书消息 id 派生并以 `msg_` 为前缀，409 冲突 SHALL 视为已请求。系统 SHALL 立即 ack（含当前上下文估算）；已有压缩观察进行中时新请求 SHALL 回复“已有压缩在进行中”且不重复发送 API 请求。系统 SHALL 在后台按轮询间隔观察 `session.message.list` 中对应 compaction 消息：完成后发送含「🧹 压缩完成」与默认折叠 `collapsible_panel` 摘要的结果卡（展示 `summary`，不展示压缩前后 ctx 数字）；失败发送「🧹 压缩失败：<原因>」；整体等待超时复用 `opencode.turn_timeout_ms` 并发出提示；`/new`、`/done`、会话过期或移除时 SHALL 静默停止观察。自动压缩 SHALL NOT 主动推送摘要。

#### Scenario: 空闲时立即请求压缩
- **WHEN** 会话空闲且用户发送 `/compact`
- **THEN** 系统立即回复请求已接受的 ack，并以 `delivery:"steer"` 调用 `session.compact`

#### Scenario: 运行中默认排队
- **WHEN** 当前有回合在运行且用户发送 `/compact`
- **THEN** 系统以 `delivery:"queue"` 调用 `session.compact`，ack 说明本轮结束后压缩

#### Scenario: 显式覆盖与非法参数
- **WHEN** 用户发送 `/compact steer` 或 `/compact queue`
- **THEN** 系统使用指定 delivery
- **WHEN** 用户发送 `/compact foo`
- **THEN** 系统回复用法提示，不调用 `session.compact`

#### Scenario: /cmd compact 指向会话动作
- **WHEN** 用户发送 `/cmd compact`
- **THEN** 系统执行与 `/compact` 相同的压缩动作，不调用 `session.command`

#### Scenario: 完成与失败结果卡片
- **WHEN** 被观察的 compaction 消息变为 completed
- **THEN** 系统发送「🧹 压缩完成」卡片，`summary` 位于默认折叠的 `collapsible_panel` 内，不包含压缩前后 ctx 对比数字
- **WHEN** 被观察的 compaction 消息变为 failed
- **THEN** 系统发送「🧹 压缩失败：<原因>」

#### Scenario: 重复请求与取消
- **WHEN** 已有压缩观察进行中，用户再次发送 `/compact`
- **THEN** 系统回复已有压缩在进行中的提示，不重复调用 `session.compact`
- **WHEN** 观察期间用户发送 `/new` 或 `/done`
- **THEN** 观察静默停止，不再为该旧请求发送结果卡片

#### Scenario: 超时提示
- **WHEN** 等待超过 `opencode.turn_timeout_ms` 仍未观察到完成或失败
- **THEN** 系统发送尚未收到压缩结果的提示并停止观察
