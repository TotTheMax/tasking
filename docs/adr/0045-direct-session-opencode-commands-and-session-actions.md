# 直连会话直通 OpenCode command，并把 compact 作为保留的会话动作

直连会话里用户可以直接用 `/<name> [args]` 或 `/cmd <name> [args]` 执行 opencode 命令注册表里的命令（`command.list` + `session.command`），`/cmd` 无参列出当前目录的全部命令；`compact` 名字保留给手动压缩动作，`/compact` 与 `/cmd compact` 都走 `session.compact`（`session.command {name:"compact"}` 实测 404，因为它是 TUI 动作不是 prompt 命令）。tasking 自己的命令永远优先于同名 opencode 命令；“是不是 tasking 命令”的保留清单是单一数据源，派生分发守卫、`/help` 与未知命令提示。

**不做 allowlist、名称覆盖校验或默认命令集合**：tasking 在直连会话里执行仓库定义的命令模板，信任边界等同于用户在该目录打开 opencode TUI。被否决的方案是 `opencode.commands.allow`（默认 `["review"]` 或 `[]`）+ description 覆盖检测：覆盖检测只是可伪造的启发式，配置层却把“简单直接”变成需要理解与管理授权。保留 `compact` 为保留名（不被同名 opencode 命令覆盖）是因为会话动作与命令注册表是两条不同链路，统一两个入口的语义。只对用户主动发起的直连会话开放，Jira 绑定话题/intake/worker 不暴露，避免无人值守场景下的命令注入。

**命令轮复用 turn 模型**：`/<name>` 提交成功才创建 turn 卡片，提交阶段的 404/500/不可达直接回文本不开卡；运行中进入现有队列排在当前轮之后（类型化队列项，不与文本合并、不 `steer` 注入）；无 prompt 锚点，靠 ADR 0043 的 session idle + 基线护栏结算；重试按钮重放上一次提交（prompt 或 command，持久化于 `last_command` 并在 `/new` 清空）。否决了“跳过 turn 队列直接发 `session.command`”：用户看不到卡片、无法中断、结算失配。所有需会话的命令要求已有 `session_id`，不为命令自动建 session（与普通消息首轮建会话不同，规则更简单）。

**`/compact` 先 ack，后台观察结果**：空闲默认 `steer`、有回合在跑默认 `queue`（与直连消息排队一致，不打断当前轮），支持 `/compact steer|queue` 覆盖；幂等 id 由消息 id 派生（`msg_` 前缀），409 视为已请求；watcher 按 `opencode.poll_interval_ms` 轮询 `session.message.list`，重复请求拦截，超时复用 `opencode.turn_timeout_ms` 并提示，`/new` `/done`/过期静默停止；完成后发“压缩完成”卡，`summary` 放在默认折叠的 `collapsible_panel` 里（不展示压缩前后 ctx 对比数字，新 ctx 要等下一轮 assistant 消息才有），失败发原因。否决了同步等摘要（忙时先等回合结束，用户长时间无反馈）与只 ack 不展示摘要（丢失“压缩有损、可检查摘要”的价值）。自动压缩不主动推送摘要。compaction 消息的 tokens/cost 同时纳入 `diffMessagesToEvents` 用量统计，按 message id 去重。
