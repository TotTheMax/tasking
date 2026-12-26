# opencode v2 fixtures

| 文件 | provenance | 内容 |
|---|---|---|
| `run-error.ndjson` | captured | v2.0.29 `run --format json --server`，模型端点不可达（provider.auth 403）——NDJSON 封皮与 error 事件形状（`{type,timestamp,sessionID,error{...}}`，sessionID 驼峰） |
| `run-success-text.ndjson` | captured | 纯文本 turn：`step_start` + `text`（part 快照，带 messageID/time） |
| `run-success-tool.ndjson` | captured | 工具 turn 全谱：`step_start → tool_use（state{status,title,metadata.exit,time} 终态快照）→ step_finish（tokens{input,output,reasoning,cache}，**无 total**）→ text`。与 v1 事件名同构，tasking 解析层仅 `total` 需自行求和 |
| `sse-session-created.txt` | captured | `POST /api/session` 触发的 SSE 流：`server.connected`、heartbeat、`session.created`（含 `durable.seq`） |
| `sse-session-lifecycle.txt` | captured | 失败 turn 生命周期（至 step.failed/execution.failed），含两次 `mcp.status.changed {server:"jira"}`（tasking jira-server.js 在 v2 成功挂载的证据） |
| `sse-success-tool-permission.txt` | captured | **成功 turn + 权限全谱 SSE**（35 种事件类型）：增量流（`session.reasoning.delta`/`text.delta`）、终态（`session.tool.called{input}`/`tool.success{content,metadata.exit}`/`step.ended{finish,tokens}`/`usage.updated{tokens,cost}`/`execution.succeeded`）、权限（`permission.asked{id:per_*,action,resources,save 建议,source}` → `permission.replied{requestID,reply:"once"}`） |

| `run-interrupted.ndjson` | captured | turn 运行中经 `opencode api session.interrupt` 中断：30 个命令仅执行 10 个，尾部 `error.type:"aborted"`（与真失败可判别）；run 客户端中断后不退出 |

采集环境：2026-10-14，spike 分支 `spike/opencode-v2-adaptation`，v2.0.29 独立安装（`opencode-v2` wrapper，`OPENCODE_CONFIG_DIR`/`OPENCODE_DB` 沙箱隔离），真实模型 turn（zhipuai-coding-plan/glm-5.3，凭据经 serve 进程 env `ZAI_API_KEY` 注入）；采集方法与脚本见 `openspec/changes/opencode-v2-adaptation/{research.md,capture-live-v2.sh}`。

剩余缺口（低风险）：interrupt × pending permission 联动、Code Mode 下 jira 工具命名、后台任务完成判定——`capture-live-v2.sh` 第 2/3 段可补。

## REST 载荷（`rest/`，captured）

由真实 v2 会话抓取（`opencode api` 调用逐条落盘，见下），供 `tests/helpers/opencode-fixtures.ts` 派生 mock 响应——**mock 的字段名一律来自这些真实载荷**，任何“代码读了 v1 字段名”的错误都会在单测里失败（本目录的建立即当场抓出 `durationMs` 读 `state.time` 而真实在条目级 `time` 的错配）。

| 文件 | 内容 |
|---|---|
| `session-create.json` | `session.create` 响应：`data.{id,projectID,model{id,providerID,variant},cost,tokens{input,output,reasoning,cache{read,write}},time,...}` |
| `session-get-running.json` | **turn 进行中**的 `session.get`（2026-11-20 真机重采集，v2.3.0）：`outcome` 仍是上一轮的 `"succeeded"`，`time.idle` 仍是上一轮的 idle 时间戳，只有 `time.updated`/`time.busy` 前进——证明会话级 `outcome` 不能当本轮完成信号，`time.idle` 前进才是 |
| `session-get-terminal.json` | 终态 `session.get`：`outcome:"succeeded"`，`time.idle` 已前进到本轮结束时刻 |
| `message-list-pending.json` | 待审批期间的消息列表：工具条目 `state.status:"running"` |
| `message-list-tools.json` | 多工具真实条目（edit/write/read/glob/grep）：**v2 用 `path`**（read/write/edit），glob/grep 用 `pattern`（v1 的 read 用 `filePath`）——驱动 `toolSummary` 的面板摘要修复 |
| `message-list-settled.json` | 完成后的消息列表：assistant 消息（`content[]` 含 `type:"tool"`，`name`、`state.{status,input,content[],metadata.{status,truncated,exit}}`、**条目级 `time.{created,ran,completed}`**）、`tokens`、`time.{created,streamed,completed}`；类型含 `idle/assistant/system/user` |
| `message-list-failed.json` | **provider 失败的真实载荷**：`idle` 消息 `outcome:"failed"` 且 `error{type:"provider.auth",message,status,response.body}`；assistant 消息 `content:[]`、`finish:"error"`、同样的 `error`——驱动 `turn failed` 真因提取的依据 |
| `permission-list-pending.json` | `session.permission.list`：`data[{id:"per_…",sessionID,action,resources,save,source{type,messageID,id}}]` |
| `session-active.json` | `session.active`：`data` 为 **sessionID 为键的 map**（`{ "<ses>": {type:"running"} }`） |
| `interrupt.json` | `session.interrupt`：`{interrupted:true}` |
| `session-update.json` | `session.update` 空响应（204 类），落盘为 `null` |
| `session-remove.json` | `session.remove` 空响应，落盘为 `null` |
| `model-default.json` | `model.default` 响应：`data` 为单个 `Model.Info`（含 `id/providerID/variants/cost/time/enabled` 等），服务端为该目录解析的默认模型 |
| `model-list.json` | `model.list` 响应：`data` 为 `Model.Info[]`，按发布时间倒序。captured 后裁剪：原始载荷 560 条/444KB，保留代表性子集 32 条（最新发布 top20 + 各 provider 代表 + 带 variants + 免费），**条目字段形状未改**；envelope `location` 剥除与其余 rest fixture 一致 |

抓取方式：临时工作区（含 `ask` 规则）建会话 → 提交 shell 任务 → 逐项 `opencode api …` 落盘（含待审批、完成、中断、更新、删除）；脚本见 `openspec/changes/opencode-v2-adaptation/capture-live-v2.sh` 的同类做法。
| `command-list.json` | captured | `command.list [location[directory]]`（2026-12-15，opencode 2.3.0，tasking 仓库目录）：`{location, data:[{name,description}]}`；含内置 init/review/goal 与本地/插件命令，证明返回只有 name/description |
| `command-not-found.json` | captured | `session.command` 不存在的命令名：stdout `{_tag:"CommandNotFoundError",command,message}` + stderr `HTTP 404 Not Found` |
| `session-compact.json` | documented | `session.compact` 成功响应（OpenAPI `Session.Inbox.Compaction` 形状：`{data:{id,sessionID,time{created},type:"compaction",payload:{},delivery}}`）；未真机执行避免真实摘要模型调用，首次真机接触后升级 captured |
| `message-list-compaction-completed.json` | documented | `session.message.list` 中 completed compaction 消息（OpenAPI `Session.Message.Compaction.Completed`：`status/reason/summary/recent/tokens/cost/model`）；首次真机 contact 后升级 captured |
| `message-list-compaction-failed.json` | documented | `session.message.list` 中 failed compaction 消息（OpenAPI `Session.Message.Compaction.Failed`：`status/reason/error/tokens/cost`） |
| `conflict-error.json` | documented | 409 冲突响应（OpenAPI `ConflictErrorEncoded`：`{_tag:"ConflictError",message,resource?}`）；未真机触发 409，首次接触后升级 captured |
| `session-get-agent.json` | captured | 2026-12-15 真机 `session.get`（opencode 2.3.0）：`data.agent:"build"`，证实会话级 agent 字段形状（用于命令后重同步） |

| `session-create-agent.json` | captured | 2026-12-15 真机 `session.create`（opencode 2.3.0）：响应**不含** `agent` 字段，证明 `createSession` 必须容忍 `agent` 缺失（只有 `session.get` 带 agent） |
