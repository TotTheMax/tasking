/**
 * Fixture-derived builders for opencode v2 REST payloads.
 *
 * The JSON files under tests/fixtures/opencode-v2/rest/ were captured
 * from a real v2 session (see provenance.md). Builders here clone those
 * real payloads and patch only the values a test needs, so the FIELD
 * NAMES always come from the real contract. A test that feeds hand-made
 * v1-shaped data can pass while the code reads the wrong field (that is
 * how the tool-name/output and session.active bugs slipped through);
 * deriving from captured payloads makes such mismatches fail in tests.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const REST_DIR = join(import.meta.dirname, "..", "fixtures", "opencode-v2", "rest");

function load<T>(name: string): T {
  return JSON.parse(readFileSync(join(REST_DIR, `${name}.json`), "utf8")) as T;
}

const TEMPLATES = {
  sessionCreate: load<Record<string, unknown>>("session-create"),
  sessionGet: load<Record<string, unknown>>("session-get-terminal"),
  sessionGetRunning: load<Record<string, unknown>>("session-get-running"),
  messageList: load<Record<string, unknown>>("message-list-settled"),
  messageListTools: load<Record<string, unknown>>("message-list-tools"),
  messageListFailed: load<Record<string, unknown>>("message-list-failed"),
  permissionList: load<Record<string, unknown>>("permission-list-pending"),
  sessionActive: load<Record<string, unknown>>("session-active"),
  interrupt: load<Record<string, unknown>>("interrupt"),
  modelList: load<Record<string, unknown>>("model-list"),
  modelDefault: load<Record<string, unknown>>("model-default"),
  commandList: load<Record<string, unknown>>("command-list"),
  sessionGetAgent: load<Record<string, unknown>>("session-get-agent"),
  commandNotFound: load<Record<string, unknown>>("command-not-found"),
  conflictError: load<Record<string, unknown>>("conflict-error"),
  sessionCompact: load<Record<string, unknown>>("session-compact"),
  compactionCompleted: load<Record<string, unknown>>("message-list-compaction-completed"),
  compactionFailed: load<Record<string, unknown>>("message-list-compaction-failed"),
};

function clone<T>(value: T): T {
  return structuredClone(value);
}

function dataOf(template: Record<string, unknown>): Record<string, unknown> {
  return clone(template.data as Record<string, unknown>);
}

export function sessionCreateResponse(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({ data: { ...dataOf(TEMPLATES.sessionCreate), ...overrides } });
}

export function sessionGetAgentResponse(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({ data: { ...dataOf(TEMPLATES.sessionGetAgent), ...overrides } });
}

export function sessionGetResponse(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({ data: { ...dataOf(TEMPLATES.sessionGet), ...overrides } });
}

export function sessionGetRunningResponse(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({ data: { ...dataOf(TEMPLATES.sessionGetRunning), ...overrides } });
}

export function modelDefaultResponse(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({ data: { ...dataOf(TEMPLATES.modelDefault), ...overrides } });
}

export function modelListResponse(entryOverrides: Array<Record<string, unknown>> = []): string {
  const entries = clone(TEMPLATES.modelList).data as Array<Record<string, unknown>>;
  const patched = entries.map((entry, index) =>
    entryOverrides[index] ? { ...entry, ...entryOverrides[index] } : entry,
  );
  return JSON.stringify({ data: patched });
}

/** A provider/model reference in the captured Model.Info shape. */
export function modelRef(
  id: string,
  providerID: string,
  variant?: string,
): Record<string, unknown> {
  const ref: Record<string, unknown> = { id, providerID };
  if (variant !== undefined) ref.variant = variant;
  return ref;
}

/** A real assistant message envelope; pass content entries built by the helpers below. */
export function assistantMessage(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const messages = clone(TEMPLATES.messageList).data as Array<Record<string, unknown>>;
  const assistant = messages.find((m) => m.type === "assistant");
  const envelope = assistant ?? {
    id: "msg_fixture",
    time: { created: 1, streamed: 1, completed: 1 },
    type: "assistant",
    agent: "build",
    model: { id: "fixture", providerID: "fixture", variant: "default" },
    finish: "stop",
    rawFinish: "stop",
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  };
  return { ...clone(envelope), ...overrides };
}

function scanTool(template: Record<string, unknown>, name: string): Record<string, unknown> | null {
  for (const m of (template.data as Array<Record<string, unknown>>) ?? []) {
    for (const c of (m.content as Array<Record<string, unknown>>) ?? []) {
      if (c.type === "tool" && c.name === name) return clone(c);
    }
  }
  return null;
}

/** The captured tool entry for `name` (shell falls back to the settled capture). */
export function capturedToolEntry(name: string): Record<string, unknown> {
  return (
    scanTool(TEMPLATES.messageListTools, name) ??
    scanTool(TEMPLATES.messageList, name) ?? {
      type: "tool",
      id: "call_fixture",
      name,
      executed: false,
      state: { status: "completed", input: {}, content: [], metadata: {} },
      time: { created: 1000, ran: 1100, completed: 1500 },
    }
  );
}

/**
 * A tool content entry in the REAL v2 shape (name + state.{input,content},
 * entry-level time), cloned from the captured entry for `name` so the input
 * keys (e.g. read/edit/write use `path`, glob/grep use `pattern`) are real.
 */
export function toolEntry(overrides: {
  id?: string;
  name?: string;
  command?: string;
  input?: Record<string, unknown>;
  output?: string;
  exit?: number;
  status?: string;
  truncated?: boolean;
  created?: number;
  completed?: number;
}): Record<string, unknown> {
  const name = overrides.name ?? "shell";
  const entry = capturedToolEntry(name);
  const time = entry.time as Record<string, unknown>;
  const created = overrides.created ?? (typeof time.created === "number" ? time.created : 1000);
  const completed = overrides.completed ?? created + 500;
  const state = entry.state as Record<string, unknown>;
  if (overrides.input !== undefined) state.input = overrides.input;
  else if (overrides.command !== undefined) state.input = { command: overrides.command };
  if (overrides.status !== undefined) state.status = overrides.status;
  if (overrides.output !== undefined) state.content = [{ type: "text", text: overrides.output }];
  const metadata = (state.metadata ?? {}) as Record<string, unknown>;
  if (overrides.exit !== undefined) metadata.exit = overrides.exit;
  if (overrides.truncated !== undefined) metadata.truncated = overrides.truncated;
  if (overrides.status !== undefined) metadata.status = overrides.status;
  state.metadata = metadata;
  if (overrides.id !== undefined) entry.id = overrides.id;
  entry.time = { created, ran: created + 100, completed };
  return entry;
}

/** A real user message envelope (from the captured list). */
export function userMessage(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const messages = clone(TEMPLATES.messageList).data as Array<Record<string, unknown>>;
  const user = messages.find((m) => m.type === "user") ?? {
    id: "msg_user",
    time: { created: 1 },
    type: "user",
  };
  return { ...clone(user), ...overrides };
}

/** A real turn-completion `idle` message envelope (v2 appends one per finished turn). */
export function idleMessage(
  overrides: { id?: string; outcome?: string } = {},
): Record<string, unknown> {
  const messages = clone(TEMPLATES.messageList).data as Array<Record<string, unknown>>;
  const idle = messages.find((m) => m.type === "idle") ?? {
    id: "msg_idle",
    time: { created: 1 },
    type: "idle",
    outcome: "succeeded",
  };
  return {
    ...clone(idle),
    ...(overrides.id === undefined ? {} : { id: overrides.id }),
    outcome: overrides.outcome ?? "succeeded",
  };
}

export function messageListResponse(messages: Array<Record<string, unknown>>): string {
  return JSON.stringify({ data: messages });
}

export function failedTurnMessages(): Array<Record<string, unknown>> {
  return clone(TEMPLATES.messageListFailed.data as Array<Record<string, unknown>>);
}

export function messageListFailedResponse(): string {
  return JSON.stringify({ data: failedTurnMessages() });
}

export function permission(overrides: {
  id?: string;
  sessionID?: string;
  action?: string;
  resources?: string[];
  save?: string[];
}): Record<string, unknown> {
  const template =
    (clone(TEMPLATES.permissionList).data as Array<Record<string, unknown>>)[0] ?? {};
  return {
    ...template,
    id: overrides.id ?? "per_fixture",
    sessionID: overrides.sessionID ?? "ses_fixture",
    action: overrides.action ?? "shell",
    resources: overrides.resources ?? ["echo fixture"],
    ...(overrides.save ? { save: overrides.save } : {}),
  };
}

export function permissionListResponse(items: Array<Record<string, unknown>>): string {
  return JSON.stringify({ data: items });
}

export function sessionActiveResponse(sessionIds: string[]): string {
  const template = clone(TEMPLATES.sessionActive).data as Record<string, unknown>;
  const entry = Object.values(template)[0] ?? { type: "running" };
  const data: Record<string, unknown> = {};
  for (const id of sessionIds) data[id] = clone(entry);
  return JSON.stringify({ data });
}

export function interruptResponse(): string {
  return JSON.stringify(clone(TEMPLATES.interrupt));
}

export function commandListResponse(entries?: Array<Record<string, unknown>>): string {
  const template = clone(TEMPLATES.commandList);
  if (entries !== undefined) template.data = entries;
  return JSON.stringify(template);
}

export function commandNotFoundOutput(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({ ...clone(TEMPLATES.commandNotFound), ...overrides });
}

export function conflictErrorOutput(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({ ...clone(TEMPLATES.conflictError), ...overrides });
}

export function sessionCompactResponse(overrides: Record<string, unknown> = {}): string {
  const data = clone(TEMPLATES.sessionCompact.data as Record<string, unknown>);
  return JSON.stringify({ data: { ...data, ...overrides } });
}

export function compactionCompletedMessage(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const template = clone(TEMPLATES.compactionCompleted.data as Array<Record<string, unknown>>)[0];
  return { ...clone(template ?? {}), ...overrides };
}

export function compactionFailedMessage(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const template = clone(TEMPLATES.compactionFailed.data as Array<Record<string, unknown>>)[0];
  return { ...clone(template ?? {}), ...overrides };
}
