import { AUTO_CONTINUE_BUDGET_MAX, AUTO_CONTINUE_BUDGET_MIN } from "../config/config-types.js";

export const SENTINEL = "via Feishu";
const LEGACY_SENTINEL = "via 飞书";
const SENTINEL_PREFIX = new RegExp(`^💬 [^\\n]* (?:${LEGACY_SENTINEL}|${SENTINEL}):\\n`);
export const COMMAND_PREFIX = "/";

export function intakeAckTextFor(jiraAvailable: boolean): string {
  return jiraAvailable
    ? "已收到 ✓（/issue 创建任务，/help 看用法）"
    : "已收到 ✓（/chat 创建会话，/help 看用法）";
}

export const THREAD_ACK_TEXT = "✅ 已收到，已同步到 {issue_key}";
export const THREAD_ACK_FAIL_TEXT = "⚠️ 同步失败，请稍后重试";

const HELP_HEADER_LINES = ["tasking 命令:"];
const ISSUE_HELP_LINES = [
  "/issue <title>        创建 issue（仅 intake 群）",
  "  <description>        第 2 行起 = 描述，多行",
  "  --type <name|N>     覆盖 issueType（默认 feishu.create_issue_type）",
  "  --agent <name>      创建时指定 agent（打 agent:<name> 标签）",
  "/issue                列该项目可用 issueType + 默认",
];
const CHAT_HELP_LINES = [
  "/chat <project> <msg> 在已配置项目目录创建 opencode 会话（仅 intake 群）",
  "/chat /abs/path <msg> 在指定目录创建 opencode 会话",
  "/chat                 列出可用项目",
  "/chat 内: 直接回复续聊，/loop 自动续跑，/stop 中断当前任务，/done 结束会话",
];
const STATE_HELP_LINES = [
  "/state                查看当前状态 + 可用转移编号（已绑话题内）",
  "/state <N|name>       转状态",
];
const AGENT_HELP_LINES = [
  "/agent                查看默认 agent + 可用目录（话题内还显示当前 agent）",
  "/agent <name>         切换该任务 agent（话题内，下一 turn 生效）",
  "/agent default        清除 agent 标签，回退默认",
];
const HELP_TAIL_LINES = ["/help                 本帮助"];

export const HELP_LINES: string[] = [
  ...HELP_HEADER_LINES,
  ...ISSUE_HELP_LINES,
  ...CHAT_HELP_LINES,
  ...STATE_HELP_LINES,
  ...AGENT_HELP_LINES,
  ...HELP_TAIL_LINES,
];
export const HELP_TEXT = HELP_LINES.join("\n");

export function helpLinesFor(jiraAvailable: boolean): string[] {
  if (jiraAvailable) return HELP_LINES;
  return [...HELP_HEADER_LINES, ...CHAT_HELP_LINES, ...AGENT_HELP_LINES, ...HELP_TAIL_LINES];
}

export function helpTextFor(jiraAvailable: boolean): string {
  return helpLinesFor(jiraAvailable).join("\n");
}

export function threadHelpLinesFor(jiraAvailable: boolean): string[] {
  const groupOnly = jiraAvailable ? "/issue、/chat" : "/chat";
  return [
    ...HELP_HEADER_LINES,
    ...(jiraAvailable ? STATE_HELP_LINES : []),
    ...AGENT_HELP_LINES,
    ...HELP_TAIL_LINES,
    `群聊命令（intake 群内使用）：${groupOnly}`,
  ];
}

export function threadHelpTextFor(jiraAvailable: boolean): string {
  return threadHelpLinesFor(jiraAvailable).join("\n");
}

function commandNamesOf(lines: string[]): string[] {
  const names = lines
    .map((line) => /^\/(\S+)/.exec(line)?.[0])
    .filter((name): name is string => name !== undefined);
  return [...new Set(names)];
}

export function intakeCommandsFor(jiraAvailable: boolean): string[] {
  const commands = jiraAvailable
    ? [...ISSUE_HELP_LINES, ...CHAT_HELP_LINES, ...AGENT_HELP_LINES]
    : [...CHAT_HELP_LINES, ...AGENT_HELP_LINES];
  return [...commandNamesOf(commands), "/help"];
}

export function threadCommandsFor(jiraAvailable: boolean): string[] {
  const commands = jiraAvailable
    ? [...STATE_HELP_LINES, ...AGENT_HELP_LINES]
    : [...AGENT_HELP_LINES];
  return [...commandNamesOf(commands), "/help"];
}

export function isCommand(text: string): boolean {
  return text.trimStart().startsWith(COMMAND_PREFIX);
}

export function isHelp(text: string): boolean {
  const t = text.trim();
  return t === "/help" || t === "/?";
}

export function isAgent(text: string): boolean {
  const t = text.trim();
  return t === "/agent" || t.startsWith("/agent ");
}

export interface ParsedAgent {
  kind: "list" | "switch" | "reset";
  name: string | null;
}

export function parseAgent(text: string): ParsedAgent | null {
  const trimmed = text.trim();
  if (trimmed === "/agent") return { kind: "list", name: null };
  if (!trimmed.startsWith("/agent ")) return null;
  const name = trimmed.slice("/agent ".length).trim();
  if (name === "") return { kind: "list", name: null };
  if (name === "default" || name === "-") return { kind: "reset", name: null };
  return { kind: "switch", name };
}

export interface ParsedIssue {
  kind: "create" | "discover";
  title: string | null;
  description: string;
  typeOverride: string | null;
  agentOverride: string | null;
}

export function parseIssue(text: string): ParsedIssue | null {
  const trimmed = text.trim();
  if (!/^\/issue(?:\s|$)/.test(trimmed)) return null;
  let rest = trimmed.slice("/issue".length).replace(/^\s+/, "");
  if (rest === "") {
    return {
      kind: "discover",
      title: null,
      description: "",
      typeOverride: null,
      agentOverride: null,
    };
  }
  let typeOverride: string | null = null;
  let agentOverride: string | null = null;
  for (;;) {
    const typeMatch = /^--type\s+(\S+)(?:\s+)?/.exec(rest);
    if (typeMatch && typeMatch[1] !== undefined) {
      typeOverride = typeMatch[1];
      rest = rest.slice(typeMatch[0].length);
      continue;
    }
    const agentMatch = /^--agent\s+(\S+)(?:\s+)?/.exec(rest);
    if (agentMatch && agentMatch[1] !== undefined) {
      agentOverride = agentMatch[1];
      rest = rest.slice(agentMatch[0].length);
      continue;
    }
    break;
  }
  const lines = rest.split("\n");
  const title = (lines[0] ?? "").trim();
  const description = lines.slice(1).join("\n").trim();
  if (!title) {
    return {
      kind: "discover",
      title: null,
      description: "",
      typeOverride: null,
      agentOverride: null,
    };
  }
  return { kind: "create", title, description, typeOverride, agentOverride };
}

export type ParsedLoop =
  | { kind: "status" }
  | { kind: "off" }
  | { kind: "on"; budget: number | null }
  | { kind: "start"; budget: number | null }
  | { kind: "prompt"; text: string | null; reset: boolean }
  | { kind: "invalid"; reason: string };

export function parseLoop(text: string): ParsedLoop | null {
  const trimmed = text.trim();
  if (trimmed === "/loop") return { kind: "status" };
  if (!trimmed.startsWith("/loop ")) return null;
  const rest = trimmed.slice("/loop ".length).trim();
  if (rest === "") return { kind: "status" };
  if (rest === "off") return { kind: "off" };

  const promptPrefix = "prompt";
  if (rest === promptPrefix || rest.startsWith(`${promptPrefix} `)) {
    const promptText = rest.slice(promptPrefix.length).trim();
    if (promptText === "") return { kind: "prompt", text: null, reset: false };
    if (promptText === "reset") return { kind: "prompt", text: null, reset: true };
    return { kind: "prompt", text: promptText, reset: false };
  }

  const [verb, ...tail] = rest.split(/\s+/);
  if (verb === "on" || verb === "start") {
    if (tail.length === 0) return { kind: verb, budget: null };
    if (tail.length > 1) {
      return { kind: "invalid", reason: `用法：/loop ${verb} [N]（N 为 1–20 的整数）` };
    }
    const raw = tail[0] ?? "";
    const budget = Number(raw);
    if (
      !Number.isInteger(budget) ||
      budget < AUTO_CONTINUE_BUDGET_MIN ||
      budget > AUTO_CONTINUE_BUDGET_MAX
    ) {
      return { kind: "invalid", reason: "预算 N 必须是 1–20 的整数" };
    }
    return { kind: verb, budget };
  }

  return { kind: "invalid", reason: "用法：/loop [on [N]|start [N]|off|prompt [文本|reset]]" };
}

export interface ParsedState {
  kind: "list" | "transition";
  target: string | null;
}

export interface ParsedChat {
  kind: "list" | "help" | "start";
  target: string | null;
  isPath: boolean;
  message: string;
}

export function parseChat(text: string): ParsedChat | null {
  const trimmed = text.trim();
  if (trimmed === "/chat") {
    return { kind: "list", target: null, isPath: false, message: "" };
  }
  if (!trimmed.startsWith("/chat ")) return null;
  const rest = trimmed.slice("/chat ".length).trim();
  if (rest === "") return { kind: "list", target: null, isPath: false, message: "" };
  if (rest === "list") return { kind: "list", target: null, isPath: false, message: "" };
  if (rest === "help") return { kind: "help", target: null, isPath: false, message: "" };
  const firstSpace = rest.search(/\s/);
  const head = firstSpace === -1 ? rest : rest.slice(0, firstSpace);
  const message = firstSpace === -1 ? "" : rest.slice(firstSpace + 1).trim();
  const isPath = head.startsWith("/");
  return { kind: "start", target: head, isPath, message };
}

export function parseState(text: string): ParsedState | null {
  const trimmed = text.trim();
  if (trimmed === "/state") {
    return { kind: "list", target: null };
  }
  if (!trimmed.startsWith("/state ")) {
    return null;
  }
  const target = trimmed.slice("/state ".length).trim();
  if (target === "") {
    return { kind: "list", target: null };
  }
  return { kind: "transition", target };
}

export function buildBridgedCommentBody(senderName: string, text: string): string {
  return `💬 ${senderName} ${SENTINEL}:\n${text}`;
}

export function hasSentinel(commentText: string): boolean {
  return SENTINEL_PREFIX.test(commentText);
}

export function renderForwardedComment(
  authorName: string | null,
  text: string,
  isAgent: boolean,
): string {
  const prefix = isAgent ? "🤖 agent" : `💬 ${authorName ?? "someone"} (Jira)`;
  return `${prefix}:\n${text}`;
}

export interface DirectSlashCommand {
  token: string;
  name: string;
  args: string;
}

export function parseSlashCommand(text: string): DirectSlashCommand | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("/")) return null;
  const body = trimmed.slice(1);
  if (body === "") return null;
  const ws = body.search(/\s/);
  const name = ws === -1 ? body : body.slice(0, ws);
  if (name === "") return null;
  const args = ws === -1 ? "" : body.slice(ws + 1).trimStart();
  return { token: `/${name}`, name, args };
}

export type ParsedCmd = { kind: "list" } | { kind: "run"; name: string; args: string };

export function parseCmd(text: string): ParsedCmd | null {
  const parsed = parseSlashCommand(text);
  if (!parsed || parsed.name !== "cmd") return null;
  const rest = parsed.args.trim();
  if (rest === "") return { kind: "list" };
  const ws = rest.search(/\s/);
  const rawName = ws === -1 ? rest : rest.slice(0, ws);
  const args = ws === -1 ? "" : rest.slice(ws + 1).trimStart();
  const name = rawName.replace(/^\/+/, "");
  if (name === "") return { kind: "list" };
  return { kind: "run", name, args };
}

export type ParsedCompact =
  | { kind: "request"; delivery: "steer" | "queue" | null }
  | { kind: "invalid"; reason: string };

export function parseCompact(text: string): ParsedCompact | null {
  const parsed = parseSlashCommand(text);
  if (!parsed || parsed.name !== "compact") return null;
  const arg = parsed.args.trim();
  if (arg === "") return { kind: "request", delivery: null };
  if (arg === "steer" || arg === "queue") return { kind: "request", delivery: arg };
  return { kind: "invalid", reason: "用法：/compact [steer|queue]" };
}

export interface DirectCommandHelpEntry {
  names: string[];
  lines: string[];
}

export const DIRECT_COMMAND_HELP_ENTRIES: DirectCommandHelpEntry[] = [
  {
    names: ["help", "?"],
    lines: ["`/help` → 本帮助"],
  },
  {
    names: ["cmd"],
    lines: ["`/cmd` → 列出并执行 opencode 命令"],
  },
  {
    names: ["compact"],
    lines: ["`/compact [steer|queue]` → 压缩当前会话上下文"],
  },
  {
    names: ["collect", "send", "cancel"],
    lines: ["`/collect` → 收集多条消息；`/send` 提交为一轮；`/cancel` 丢弃"],
  },
  {
    names: ["auto"],
    lines: ["`/auto [on|once|off|reset]` → 本会话权限姿态（下一轮生效）"],
  },
  {
    names: ["loop"],
    lines: [
      "`/loop on [N]` → 为下一条任务开启自动续跑；`/loop start` 立即继续；`/loop off` 关闭",
      "`/loop prompt <文本>` → 设置续跑提示词（`reset` 恢复默认）",
    ],
  },
  {
    names: ["name"],
    lines: ["`/name <文本>` → 会话改名（卡片头部与 TUI）"],
  },
  {
    names: ["agent", "model"],
    lines: ["`/agent <name>` · `/model <name>` → 切换 agent/model（`reset` 恢复）"],
  },
  {
    names: ["new"],
    lines: ["`/new` → 清空上下文开启新会话"],
  },
  {
    names: ["status"],
    lines: ["`/status` → 查看会话状态"],
  },
  {
    names: ["result"],
    lines: ["`/result` → 把最近一轮的结果导出为 `.md` 文件"],
  },
  {
    names: ["stop"],
    lines: ["`/stop` → 中断当前任务（含清空排队）"],
  },
  {
    names: ["done"],
    lines: ["`/done` → 结束会话"],
  },
];

export const DIRECT_RESERVED_COMMANDS = [
  "/help",
  "/?",
  "/done",
  "/stop",
  "/collect",
  "/send",
  "/cancel",
  "/name",
  "/status",
  "/result",
  "/new",
  "/auto",
  "/agent",
  "/model",
  "/loop",
  "/cmd",
  "/compact",
] as const;

export type DirectReservedCommand = (typeof DIRECT_RESERVED_COMMANDS)[number];

export function isDirectReservedCommand(token: string): token is DirectReservedCommand {
  return (DIRECT_RESERVED_COMMANDS as readonly string[]).includes(token);
}

export function directCommandHelpLines(): string[] {
  return DIRECT_COMMAND_HELP_ENTRIES.flatMap((entry) => entry.lines);
}

export function directUnknownCommandText(): string {
  const names = DIRECT_RESERVED_COMMANDS.filter((name) => name !== "/?").join(" ");
  return `未知命令。tasking 命令见 /help（${names}），opencode 命令见 /cmd。`;
}
