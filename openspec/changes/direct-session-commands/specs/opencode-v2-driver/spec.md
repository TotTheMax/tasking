## ADDED Requirements

### Requirement: OpenCode 命令与会话动作的驱动封装
`src/driver/session-ops.ts` SHALL 提供三个封装：`listCommands`（`command.list`，按 `location[directory]` 返回命令 `{name, description}` 列表）、`commandSession`（`session.command`，body `{name, text}`，成功为 204）、`compactSession`（`session.compact`，body 可含 `id` 与 `delivery`，返回 inbox item 的 id/delivery/created）。调用 SHALL 复用现有 `execApi` 的 `--param`/`--data` 机制，SHALL NOT 新增命令行机制。错误 SHALL 保留上游分类：`CommandNotFoundError`、`CommandExecutionError`、`SessionNotFoundError`、`ConflictError`（409），供上层映射为友好文本与幂等语义。

#### Scenario: listCommands 传 directory 并解析列表
- **WHEN** 以 directory `/repos/tasking` 调用 `listCommands`
- **THEN** 执行 `command.list` 且 query 携带 `location[directory]=/repos/tasking`，返回 `[{name, description}]`

#### Scenario: commandSession 透传 name/text
- **WHEN** 以 `{name:"review", text:"HEAD~1"}` 调用 `commandSession`
- **THEN** 执行 `session.command`，参数含 `sessionID`，body 为 `{name:"review", text:"HEAD~1"}`

#### Scenario: compactSession 传 delivery 与 id
- **WHEN** 以 `{id:"msg_tasking_compact_x", delivery:"queue"}` 调用 `compactSession`
- **THEN** 执行 `session.compact`，body 含 `id` 与 `delivery:"queue"`，返回解析后的 `{id, delivery, createdAt}`

#### Scenario: 错误映射保留分类
- **WHEN** `session.command` 返回 404 `CommandNotFoundError`
- **THEN** 上层收到可识别的命令不存在错误；`session.compact` 返回 409 时上层收到冲突错误

### Requirement: 命令轮提交与结算
`runTurn` SHALL 支持以 OpenCode command 提交一轮：在提交前抓取 session 与消息基线，提交动作调用 `session.command` 而非 `session.prompt`，不产生 prompt 消息锚点；提交失败 SHALL 向上抛出且不进入轮询；提交成功后 SHALL 走既有的轮次结算路径（会话 `time.idle` 前进 + 基线护栏/outcome），并正常产出事件、用量与 `contextTokens`。命令轮 SHALL NOT 调用 `command.list` 预校验。

#### Scenario: 命令轮无 prompt 锚点仍能结算
- **WHEN** 以命令 `review` 提交一轮，消息页内没有对应的 prompt 消息但 idle 记录前进且有新的已结算 assistant 消息
- **THEN** turn 正常结算为 succeeded

#### Scenario: 命令提交失败不进入轮询
- **WHEN** `session.command` 返回 `CommandNotFoundError`
- **THEN** `runTurn` 抛出该错误，不创建轮询循环、不产生 turn 事件

### Requirement: compaction 用量计入
`diffMessagesToEvents` SHALL 处理 `type:"compaction"` 且状态为 `completed` 或 `failed` 的消息：按 message id 去重把其 `tokens` 计入 `TurnUsage` 并发 `step_usage`；SHALL NOT 生成内容事件，SHALL NOT 改变 `contextTokens` 的语义。同一 compaction 消息在一次会话内跨 turn/跨 watcher 处理时 SHALL 只计一次。

#### Scenario: completed compaction 计入用量一次
- **WHEN** 消息页新增一条 completed compaction 消息（tokens input=1000/output=200/reasoning=0）
- **THEN** diff 的 usage 增加对应值并发出 `step_usage`，再次轮询同一消息不重复计入

#### Scenario: failed compaction 也计入已耗 tokens
- **WHEN** 一条 failed compaction 消息带有 `tokens`
- **THEN** 同样按 message id 去重计入 usage

#### Scenario: compaction 不改变内容事件与 contextTokens
- **WHEN** 消息页仅新增 compaction 消息、无新 assistant 消息
- **THEN** `events` 只含用量事件（无 text/tool 事件），`contextTokens` 保持原值
