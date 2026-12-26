import { execFile } from "node:child_process";
import { type ErrorCategory, TaskingError } from "../shared/errors.js";

export interface ApiCallSpec {
  command: string;
  operation: string;
  serverUrl?: string | null;
  params?: Record<string, string>;
  data?: unknown;
  timeoutMs?: number;
}

export interface ApiExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export type ApiExecFn = (args: string[], timeoutMs: number) => Promise<ApiExecResult>;

export function buildApiArgs(spec: {
  command: string;
  operation: string;
  serverUrl?: string | null;
  params?: Record<string, string>;
  data?: unknown;
}): string[] {
  const base = spec.command.split(/\s+/).filter(Boolean);
  const args = [...base, "api"];
  if (spec.serverUrl) {
    args.push("--server", spec.serverUrl);
  }
  args.push(spec.operation);
  for (const [key, value] of Object.entries(spec.params ?? {})) {
    args.push("--param", `${key}=${value}`);
  }
  if (spec.data !== undefined) {
    args.push("--data", JSON.stringify(spec.data));
  }
  return args;
}

export function describeApiCommand(spec: {
  command: string;
  operation: string;
  serverUrl?: string | null;
}): string {
  return [
    ...spec.command.split(/\s+/).filter(Boolean),
    "api",
    ...(spec.serverUrl ? ["--server", spec.serverUrl] : []),
    spec.operation,
  ].join(" ");
}

export class ApiError extends TaskingError {}

export interface ApiFailureInfo {
  tag: string | null;
  status: number | null;
  apiMessage: string | null;
}

export function parseApiFailure(stdout: string, stderr: string): ApiFailureInfo {
  let tag: string | null = null;
  let apiMessage: string | null = null;
  const trimmed = stdout.trim();
  if (trimmed !== "") {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (typeof parsed._tag === "string" && parsed._tag !== "") tag = parsed._tag;
      if (typeof parsed.message === "string" && parsed.message !== "") apiMessage = parsed.message;
    } catch {
      void 0;
    }
  }
  const statusMatch = /HTTP\s+(\d{3})/.exec(stderr);
  const status = statusMatch?.[1] !== undefined ? Number(statusMatch[1]) : null;
  return { tag, status, apiMessage };
}

export function apiFailureInfo(error: unknown): ApiFailureInfo | null {
  if (!(error instanceof ApiError)) return null;
  const details = error.details as Record<string, unknown> | null | undefined;
  if (!details || typeof details !== "object") return null;
  const tag = typeof details.tag === "string" ? details.tag : null;
  const status = typeof details.status === "number" ? details.status : null;
  const apiMessage = typeof details.apiMessage === "string" ? details.apiMessage : null;
  if (tag === null && status === null && apiMessage === null) return null;
  return { tag, status, apiMessage };
}

export async function execApi(
  spec: ApiCallSpec,
  exec: ApiExecFn,
): Promise<Record<string, unknown> | null> {
  const args = buildApiArgs(spec);
  const timeoutMs = spec.timeoutMs ?? 15000;
  const res = await exec(args, timeoutMs);
  if (res.timedOut) {
    throw new ApiError("opencode_api_timeout", `opencode api ${spec.operation} timed out`, {
      timedOut: true,
    });
  }
  if (res.exitCode !== 0) {
    const failure = parseApiFailure(res.stdout, res.stderr);
    throw new ApiError(
      "opencode_api_error",
      `opencode api ${spec.operation} failed (exit ${res.exitCode ?? "?"}): ${(failure.apiMessage ?? res.stderr).trim().slice(0, 500)}`,
      {
        stderr: res.stderr,
        stdout: res.stdout,
        exitCode: res.exitCode,
        tag: failure.tag,
        status: failure.status,
        apiMessage: failure.apiMessage,
      },
    );
  }
  const stdout = res.stdout.trim();
  if (stdout === "") return null;
  try {
    return JSON.parse(stdout) as Record<string, unknown>;
  } catch {
    throw new ApiError(
      "opencode_api_parse",
      `opencode api ${spec.operation} returned non-JSON output: ${stdout.slice(0, 200)}`,
      { stderr: res.stderr },
    );
  }
}

export function defaultApiExec(): ApiExecFn {
  return (args, timeoutMs) =>
    new Promise<ApiExecResult>((resolve) => {
      execFile(
        args[0] ?? "opencode",
        args.slice(1),
        { timeout: timeoutMs, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
        (err, stdout, stderr) => {
          const errnoErr = err as (NodeJS.ErrnoException & { killed?: boolean }) | undefined;
          const timedOut = errnoErr?.killed === true;
          const exitCode =
            err && typeof (err as { code?: number | string }).code === "number"
              ? ((err as { code?: number }).code ?? null)
              : err
                ? null
                : 0;
          resolve({
            exitCode,
            stdout: stdout ?? "",
            stderr: stderr ?? "",
            timedOut,
          });
        },
      );
    });
}
