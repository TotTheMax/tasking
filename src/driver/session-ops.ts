import { TaskingError } from "../shared/errors.js";
import { type ApiExecFn, execApi } from "./api-client.js";

export interface SessionOpBase {
  command: string;
  serverUrl?: string | null;
}

export interface PermissionRule {
  action: string;
  resource: string;
  effect: "allow" | "ask" | "deny";
}

export const ALLOW_ALL_RULES: PermissionRule[] = [{ action: "*", resource: "*", effect: "allow" }];

export interface CreateSessionOptions extends SessionOpBase {
  directory: string;
  model?: string | null;
  variant?: string | null;
  agent?: string | null;
  autoApprove: boolean;
  title?: string | null;
}

export interface SessionTokens {
  input: number;
  output: number;
  reasoning: number;
  cache: { read: number; write: number };
}

export interface ResolvedModel {
  id: string;
  providerID?: string;
  variant?: string;
}

function parseResolvedModel(value: unknown): ResolvedModel | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.id !== "string" || record.id === "") return undefined;
  const model: ResolvedModel = { id: record.id };
  if (typeof record.providerID === "string") model.providerID = record.providerID;
  if (typeof record.variant === "string") model.variant = record.variant;
  return model;
}

export function formatResolvedModel(model: ResolvedModel): string {
  return model.providerID ? `${model.providerID}/${model.id}` : model.id;
}

export function modelDriftMessage(previous: string, next: string): string {
  return `model changed mid-session: ${previous} → ${next}`;
}

export interface SessionInfo {
  id: string;
  outcome: string | null;
  tokens?: SessionTokens;
  updatedAt?: number | null;
  idleAt?: number | null;
  model?: ResolvedModel;
  agent?: string | null;
}

export interface PendingPermission {
  id: string;
  sessionID: string;
  action: string;
  resources: string[];
  save?: string[];
  source?: { type?: string; messageID?: string; id?: string };
}

export type PermissionDecision = "once" | "always" | "reject";

function parseModelRef(
  model?: string | null,
  variant?: string | null,
): { id: string; providerID?: string; variant?: string } | undefined {
  if (!model) return undefined;
  const sep = model.indexOf("/");
  if (sep === -1) return { id: model, ...(variant ? { variant } : {}) };
  const providerID = model.slice(0, sep);
  const id = model.slice(sep + 1);
  return { id, providerID, ...(variant ? { variant } : {}) };
}

function asRecord(value: unknown): Record<string, unknown> {
  return (value ?? {}) as Record<string, unknown>;
}

export async function createSession(
  exec: ApiExecFn,
  opts: CreateSessionOptions,
): Promise<SessionInfo> {
  const data: Record<string, unknown> = {
    location: { directory: opts.directory },
  };
  const modelRef = parseModelRef(opts.model, opts.variant);
  if (modelRef) data.model = modelRef;
  if (opts.agent) data.agent = opts.agent;
  if (opts.title) data.title = opts.title;
  if (opts.autoApprove) {
    data.permissions = ALLOW_ALL_RULES;
  }
  const res = await execApi(
    {
      command: opts.command,
      serverUrl: opts.serverUrl,
      operation: "session.create",
      data,
    },
    exec,
  );
  const payload = asRecord(res?.data);
  const tokens = payload.tokens as SessionTokens | undefined;
  return {
    id: String(payload.id ?? ""),
    outcome: (payload.outcome as string | null) ?? null,
    ...(tokens ? { tokens } : {}),
    ...(payload.model !== undefined ? { model: parseResolvedModel(payload.model) } : {}),
    ...(typeof payload.agent === "string" ? { agent: payload.agent } : {}),
  };
}

const PROMPT_MAX_CHARS = 120_000;

export async function promptSession(
  exec: ApiExecFn,
  base: SessionOpBase,
  sessionID: string,
  text: string,
): Promise<string | null> {
  if (text.length > PROMPT_MAX_CHARS) {
    throw new TaskingError(
      "prompt_too_large",
      `prompt is ${text.length} chars (max ${PROMPT_MAX_CHARS}); refusing to pass oversized --data on argv`,
      { length: text.length },
    );
  }
  const res = await execApi(
    {
      command: base.command,
      serverUrl: base.serverUrl,
      operation: "session.prompt",
      params: { sessionID },
      data: { text },
    },
    exec,
  );
  const payload = asRecord(res?.data);
  const id = payload.id;
  return typeof id === "string" && id !== "" ? id : null;
}

export interface CommandInfo {
  name: string;
  description?: string;
}

export async function listCommands(
  exec: ApiExecFn,
  base: SessionOpBase,
  directory: string,
): Promise<CommandInfo[]> {
  const res = await execApi(
    {
      command: base.command,
      serverUrl: base.serverUrl,
      operation: "command.list",
      params: { "location[directory]": directory },
    },
    exec,
  );
  const list = Array.isArray(res?.data) ? (res.data as unknown[]) : [];
  const out: CommandInfo[] = [];
  for (const entry of list) {
    if (typeof entry !== "object" || entry === null) continue;
    const record = entry as Record<string, unknown>;
    if (typeof record.name !== "string" || record.name === "") continue;
    out.push({
      name: record.name,
      ...(typeof record.description === "string" ? { description: record.description } : {}),
    });
  }
  return out;
}

export interface CommandRequest {
  name: string;
  text: string;
}

export async function commandSession(
  exec: ApiExecFn,
  base: SessionOpBase,
  sessionID: string,
  request: CommandRequest,
): Promise<void> {
  await execApi(
    {
      command: base.command,
      serverUrl: base.serverUrl,
      operation: "session.command",
      params: { sessionID },
      data: { name: request.name, text: request.text },
    },
    exec,
  );
}

export interface CompactionRequest {
  id?: string;
  delivery?: "steer" | "queue";
}

export interface CompactionResult {
  id: string;
  delivery: "steer" | "queue";
  createdAt: number;
}

export async function compactSession(
  exec: ApiExecFn,
  base: SessionOpBase,
  sessionID: string,
  request: CompactionRequest = {},
): Promise<CompactionResult> {
  const data: Record<string, unknown> = {};
  if (request.id !== undefined) data.id = request.id;
  if (request.delivery !== undefined) data.delivery = request.delivery;
  const res = await execApi(
    {
      command: base.command,
      serverUrl: base.serverUrl,
      operation: "session.compact",
      params: { sessionID },
      data,
      timeoutMs: 30000,
    },
    exec,
  );
  const payload = asRecord(res?.data);
  const time = asRecord(payload.time);
  return {
    id: String(payload.id ?? ""),
    delivery: payload.delivery === "queue" ? "queue" : "steer",
    createdAt: typeof time.created === "number" ? time.created : 0,
  };
}

export async function getSession(
  exec: ApiExecFn,
  base: SessionOpBase,
  sessionID: string,
): Promise<SessionInfo> {
  const res = await execApi(
    {
      command: base.command,
      serverUrl: base.serverUrl,
      operation: "session.get",
      params: { sessionID },
    },
    exec,
  );
  const payload = asRecord(res?.data);
  const tokens = payload.tokens as SessionTokens | undefined;
  const time = payload.time as Record<string, unknown> | undefined;
  const updatedAt = typeof time?.updated === "number" ? time.updated : null;
  const idleAt = typeof time?.idle === "number" ? time.idle : null;
  return {
    id: String(payload.id ?? sessionID),
    outcome: (payload.outcome as string | null) ?? null,
    ...(tokens ? { tokens } : {}),
    updatedAt,
    idleAt,
    ...(payload.model !== undefined ? { model: parseResolvedModel(payload.model) } : {}),
    ...(typeof payload.agent === "string" ? { agent: payload.agent } : {}),
  };
}

export async function listPendingPermissions(
  exec: ApiExecFn,
  base: SessionOpBase,
  sessionID: string,
): Promise<PendingPermission[]> {
  const res = await execApi(
    {
      command: base.command,
      serverUrl: base.serverUrl,
      operation: "session.permission.list",
      params: { sessionID },
    },
    exec,
  );
  const list = (res?.data as PendingPermission[] | undefined) ?? [];
  return list;
}

export async function replyPermission(
  exec: ApiExecFn,
  base: SessionOpBase,
  sessionID: string,
  requestID: string,
  decision: PermissionDecision,
): Promise<void> {
  await execApi(
    {
      command: base.command,
      serverUrl: base.serverUrl,
      operation: "session.permission.reply",
      params: { sessionID, requestID },
      data: { decision },
    },
    exec,
  );
}

export async function interruptSession(
  exec: ApiExecFn,
  base: SessionOpBase,
  sessionID: string,
): Promise<{ interrupted: boolean }> {
  const res = await execApi(
    {
      command: base.command,
      serverUrl: base.serverUrl,
      operation: "session.interrupt",
      params: { sessionID },
      timeoutMs: 30000,
    },
    exec,
  );
  return { interrupted: res?.interrupted === true };
}

export async function deleteSession(
  exec: ApiExecFn,
  base: SessionOpBase,
  sessionID: string,
): Promise<void> {
  await execApi(
    {
      command: base.command,
      serverUrl: base.serverUrl,
      operation: "session.remove",
      params: { sessionID },
    },
    exec,
  );
}

export interface SessionMessage {
  id: string;
  type: string;
  content?: Array<Record<string, unknown>>;
  tokens?: SessionTokens;
  [key: string]: unknown;
}

export async function listSessionMessages(
  exec: ApiExecFn,
  base: SessionOpBase,
  sessionID: string,
): Promise<SessionMessage[]> {
  const res = await execApi(
    {
      command: base.command,
      serverUrl: base.serverUrl,
      operation: "session.message.list",
      params: { sessionID },
    },
    exec,
  );
  return (res?.data as SessionMessage[] | undefined) ?? [];
}

export async function setSessionPermissions(
  exec: ApiExecFn,
  base: SessionOpBase,
  sessionID: string,
  rules: PermissionRule[] | null,
): Promise<void> {
  await execApi(
    {
      command: base.command,
      serverUrl: base.serverUrl,
      operation: "session.update",
      params: { sessionID },
      data: { permissions: rules ?? [] },
    },
    exec,
  );
}

export async function switchSessionAgent(
  exec: ApiExecFn,
  base: SessionOpBase,
  sessionID: string,
  agent: string,
): Promise<void> {
  await execApi(
    {
      command: base.command,
      serverUrl: base.serverUrl,
      operation: "session.switchAgent",
      params: { sessionID },
      data: { agent },
    },
    exec,
  );
}

export async function switchSessionModel(
  exec: ApiExecFn,
  base: SessionOpBase,
  sessionID: string,
  model: string | null | undefined,
  variant?: string | null,
): Promise<boolean> {
  const ref = parseModelRef(model, variant);
  if (!ref || !ref.providerID) return false;
  await execApi(
    {
      command: base.command,
      serverUrl: base.serverUrl,
      operation: "session.switchModel",
      params: { sessionID },
      data: { model: ref },
    },
    exec,
  );
  return true;
}
