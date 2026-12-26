import { existsSync, mkdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import type { FeishuCardAction } from "../adapters/feishu/events.js";
import {
  type FeishuAttachment,
  type FeishuPolledMessage,
  toSecondsStr,
} from "../adapters/feishu/source.js";
import type { BindingStore, DirectLastCommand, DirectSession } from "../bridge/binding-store.js";
import {
  type DirectReservedCommand,
  type ParsedCmd,
  directCommandHelpLines,
  directUnknownCommandText,
  isDirectReservedCommand,
  parseChat,
  parseCmd,
  parseCompact,
  parseLoop,
  parseSlashCommand,
} from "../bridge/commands.js";
import { readTaskingVersion } from "../cli/version.js";
import {
  AUTO_CONTINUE_PROMPT_MAX_CHARS,
  type DirectConfig,
  type EffectiveConfig,
} from "../config/config-types.js";
import {
  type ApiExecFn,
  apiFailureInfo,
  defaultApiExec,
  describeApiCommand,
} from "../driver/api-client.js";
import { ApprovalCoordinator, type ApprovalRequest } from "../driver/approval.js";
import type {
  PendingPermission,
  PermissionDecision,
  SessionMessage,
  SessionOpBase,
} from "../driver/session-ops.js";
import {
  ALLOW_ALL_RULES,
  compactSession,
  formatResolvedModel,
  listCommands,
  listSessionMessages,
  modelDriftMessage,
  replyPermission,
  setSessionPermissions,
} from "../driver/session-ops.js";
import { type TurnDriverEvent, diffMessagesToEvents } from "../driver/turn-driver.js";
import type { ActivityEvent } from "../observability/activity-store.js";
import type { Logger } from "../observability/logger.js";
import { TaskingError, toTaskingError } from "../shared/errors.js";
import { redactSecrets } from "../shared/redact.js";
import type { RuntimeDirectDir, RuntimeDirectSession } from "../shared/types.js";
import {
  type AutoContinuePauseReason,
  type AutoContinueState,
  type AutoContinueStopReason,
  type AutoTurnMarker,
  type AutoTurnMetrics,
  classifyAutoTurn,
  freshAutoContinueState,
  isFileMutationTool,
  resetAutoContinueRuns,
} from "./auto-continue.js";
import {
  CARD_BUDGET_BYTES,
  type TurnCardEvent,
  type TurnCardPhase,
  type TurnCardSessionStatus,
  type TurnCardState,
  type TurnCardToolEvent,
  buildApprovalCard,
  buildCompactionSummaryCard,
  buildCompletionCard,
  buildInfoCard,
  buildTurnCard,
  cardFits,
  cardPayloadBytes,
  formatTokens,
  isFailed,
  renderedCardFits,
  toolSummary,
} from "./card.js";
import { type DirectTurnDriver, createDefaultTurnDriver } from "./driver.js";

export interface DirectFeishuPort {
  replyInThread(
    rootId: string,
    text: string,
  ): Promise<{ message_id: string; root_id: string | null; thread_id: string | null }>;
  replyFlat(rootId: string, text: string): Promise<void>;
  listThreadReplies?(threadId: string, since?: string | null): Promise<FeishuPolledMessage[]>;
  replyCardInThread?(
    rootId: string,
    card: unknown,
  ): Promise<{ message_id: string; root_id: string | null; thread_id: string | null }>;
  updateCard?(messageId: string, card: unknown): Promise<void>;
  uploadFile?(content: Uint8Array, fileName: string): Promise<string>;
  listChatMembers?(chatId: string): Promise<Array<{ open_id: string; name: string }>>;
  downloadMessageResource?(
    messageId: string,
    fileKey: string,
    kind: "image" | "file",
  ): Promise<{ data: Uint8Array; contentType: string | null }>;
  sendFileMessage?(
    rootId: string,
    fileKey: string,
  ): Promise<{ message_id: string; root_id: string | null; thread_id: string | null }>;
}

export interface DirectManagerDeps {
  feishu: DirectFeishuPort;
  store: BindingStore;
  config: () => EffectiveConfig;
  logger: Logger;
  turnDriver?: DirectTurnDriver;
  apiExec?: ApiExecFn;
  activity?: (sessionKey: string, evt: ActivityEvent) => void;
  clearActivity?: (sessionKey: string) => void;
  deleteSession?: (sessionId: string) => Promise<void>;
  interruptSession?: (sessionId: string) => Promise<void>;
  cardRetryDelayMs?: number;
}

const MAX_MESSAGE_CHARS = 3500;
const TTL_SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000;
const CARD_UPDATE_INTERVAL_MS = 1500;
const CARD_RETRY_DELAY_MS = 2000;
const CARD_RETRY_JITTER_MS = 1000;
const CARD_ACTION_DEDUP_MS = 2 * 60 * 1000;
const MEMBER_CACHE_TTL_MS = 60 * 60 * 1000;
const CARD_HEARTBEAT_MS = 5000;
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const COLLECT_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const FULL_DETAIL_MAX_BYTES = 1_000_000;
const FULL_TEXT_LIMIT_BYTES = 140_000;

export interface DirectCardActionValue {
  action?: unknown;
  root_id?: unknown;
  turn?: unknown;
  request_id?: unknown;
}

import type { CardActionReply, InfoCardButton } from "../shared/info-card.js";
import { translate } from "../translate/locale.js";

export type { CardActionReply };

type QueuedTurn =
  | { kind: "prompt"; text: string }
  | { kind: "command"; name: string; text: string };

interface CompactionWatch {
  requestId: string;
  sessionId: string;
  startedAt: number;
  timer: NodeJS.Timeout | null;
  stopped: boolean;
}

interface SessionRuntime {
  queue: QueuedTurn[];
  turnInFlight: boolean;
  abort: AbortController | null;
  stopRequested: boolean;
  cardId: string | null;
  cardsAvailable: boolean;
  turn: TurnCardState | null;
  turnStartedAt: number;
  flushedTools: number;
  toolPanels: TurnCardToolEvent[];
  autoOnce: boolean;
  turnUsedOnce: boolean;
  postureOpen: boolean;
  appliedAgent: string | null;
  appliedModel: string | null;
  lastResolvedModel: string | undefined;
  lastResolvedModelSession: string | undefined;
  contextTokens: number;
  waitingApproval: boolean;
  waitingSince: number | null;
  seenMessages: Map<string, string>;
  heartbeatTimer: NodeJS.Timeout | null;
  collect: string[] | null;
  collectTimer: NodeJS.Timeout | null;
  fullDetail: TurnCardToolEvent[];
  fullDetailBytes: number;
  fullDetailDropped: number;
  lastResult: TurnResult | null;
  flushTimer: NodeJS.Timeout | null;
  flushInFlight: boolean;
  flushQueued: boolean;
  flushPromise: Promise<void> | null;
  lastCardError: "retryable" | "permanent" | null;
  autoContinue: AutoContinueState | null;
  autoContinueBudget: number | null;
  compactWatch: CompactionWatch | null;
}

interface TurnStats {
  toolCalls: number;
  fileMutations: number;
  permissionRejections: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  textChars: number;
  lastText: string;
}

interface TurnResult {
  turn: number;
  answer: string;
  statsLine: string;
  note: string;
  durationSec: number;
}

type ExportKind = "result" | "full" | "both";

export function isDirectEnabled(config: EffectiveConfig): boolean {
  return config.feishu.enabled && config.feishu.direct.enabled;
}

const defaultDriverFor = (exec: ApiExecFn): DirectTurnDriver => createDefaultTurnDriver(exec);

function compactRequestId(messageId: string): string {
  const safe = messageId.replace(/[^A-Za-z0-9_-]/g, "_");
  return `msg_tasking_compact_${safe === "" ? "anonymous" : safe}`;
}

function commandSubmitFailureText(name: string, error: unknown): string {
  const info = apiFailureInfo(error);
  if (info?.tag === "CommandNotFoundError") {
    return `未找到 opencode 命令 ${name}。发送 /cmd 查看可用命令。`;
  }
  const detail = info?.apiMessage ?? toTaskingError(error).message;
  return `命令 ${name} 执行失败：${detail}`;
}

function takeNextQueued(queue: QueuedTurn[]): QueuedTurn | null {
  const first = queue.shift();
  if (!first) return null;
  if (first.kind === "command") return first;
  const parts = [first.text];
  while (queue.length > 0 && queue[0]?.kind === "prompt") {
    const next = queue.shift();
    if (next?.kind === "prompt") parts.push(next.text);
  }
  return { kind: "prompt", text: parts.join("\n---\n") };
}

function approvalCardResolution(
  state: "replied" | "expired" | "cancelled" | "external" | "pending",
  decision?: PermissionDecision,
):
  | { state: "replied"; decision: "once" | "always" | "reject" }
  | { state: "expired" | "cancelled" | "external" } {
  if (
    state === "replied" &&
    (decision === "once" || decision === "always" || decision === "reject")
  ) {
    return { state: "replied", decision };
  }
  return { state: state as "expired" | "cancelled" | "external" };
}

interface DirSlot {
  active: number;
  waiters: Array<() => void>;
}

export class DirectSessionManager {
  private readonly deps: DirectManagerDeps;
  private readonly runtime = new Map<string, SessionRuntime>();
  private readonly aggregate = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  private readonly terminalHintedRoots = new Set<string>();
  private readonly cardActionSeen = new Map<string, number>();
  private readonly memberCache = new Map<string, { at: number; names: Map<string, string> }>();
  private pendingWork = 0;
  private readonly approvalRoots = new Map<string, string>();
  private readonly approvalCards = new Map<
    string,
    { messageId: string; rootId: string; request: ApprovalRequest }
  >();
  private readonly approvals: ApprovalCoordinator;
  private readonly dirSlots = new Map<string, DirSlot>();
  private running = false;
  private halted = false;
  private sameDirWarned = false;
  private ttlTimer: NodeJS.Timeout | null = null;
  private activeTurns = 0;
  private readonly waiters: Array<() => void> = [];
  private readonly directCommandHandlers: Record<
    DirectReservedCommand,
    (session: DirectSession, trimmed: string, m: FeishuPolledMessage) => Promise<void>
  > = {
    "/done": (session) => this.executeDone(session),
    "/stop": (session) => this.executeStop(session),
    "/help": (session) => this.replyInfoCard(session, this.helpCard(), renderChatHelp("thread")),
    "/?": (session) => this.replyInfoCard(session, this.helpCard(), renderChatHelp("thread")),
    "/collect": (session) => this.executeCollect(session),
    "/send": (session) => this.executeSend(session),
    "/cancel": (session) => this.executeCancel(session),
    "/name": (session, trimmed) => this.executeName(session, trimmed),
    "/status": (session) => this.replyStatus(session),
    "/result": (session) => this.executeResult(session),
    "/new": (session) => this.executeNew(session),
    "/auto": (session, trimmed) => this.executeAuto(session, trimmed),
    "/agent": (session, trimmed) => this.executeAgent(session, trimmed),
    "/model": (session, trimmed) => this.executeModel(session, trimmed),
    "/loop": (session, trimmed) => this.executeLoop(session, trimmed),
    "/cmd": async (session, trimmed, m) => {
      const parsed = parseCmd(trimmed);
      if (parsed === null) {
        await this.replySafe(session.root_id, directUnknownCommandText());
        return;
      }
      await this.executeCmd(session, parsed, m.message_id);
    },
    "/compact": async (session, trimmed, m) => {
      const parsed = parseCompact(trimmed);
      if (parsed === null) {
        await this.replySafe(session.root_id, directUnknownCommandText());
        return;
      }
      if (parsed.kind === "invalid") {
        await this.replySafe(session.root_id, parsed.reason);
        return;
      }
      await this.executeCompact(session, parsed.delivery ?? "", m.message_id);
    },
  };

  constructor(deps: DirectManagerDeps) {
    this.deps = deps;
    const exec = () => deps.apiExec ?? defaultApiExec();
    this.approvals = new ApprovalCoordinator({
      replyPermission: async (sessionId, requestID, decision) => {
        const cfg = deps.config();
        await replyPermission(
          exec(),
          { command: cfg.opencode.command, serverUrl: cfg.opencode.server_url },
          sessionId,
          requestID,
          decision,
        );
      },
      onCardRequested: (request) => {
        void this.sendApprovalCard(request);
      },
      onCardResolved: (requestID, state, decision) => {
        if (state === "pending") return;
        void this.stampApprovalCard(requestID);
      },
    });
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.halted = false;
    this.syncSameDirConcurrencyWarning();
    this.ttlTimer = setInterval(() => this.expireIdle(), TTL_SWEEP_INTERVAL_MS);
    this.ttlTimer.unref?.();
  }

  syncSameDirConcurrencyWarning(): void {
    const config = this.deps.config();
    const limit = this.dirConcurrencyLimit();
    if (limit <= 1) {
      this.sameDirWarned = false;
      return;
    }
    if (this.sameDirWarned) return;
    this.sameDirWarned = true;
    const autoNote = config.feishu.direct.auto_approve
      ? " auto_approve is on: concurrent turns can write files without prompting."
      : "";
    this.deps.logger.warn(
      `same-directory turn concurrency enabled; concurrent turns share one working tree and may race on files or git.${autoNote}`,
      { max_concurrent_turns_per_dir: limit },
    );
  }

  stop(): void {
    this.running = false;
    this.halted = true;
    if (this.ttlTimer) {
      clearInterval(this.ttlTimer);
      this.ttlTimer = null;
    }
    for (const rt of this.runtime.values()) {
      this.stopHeartbeat(rt);
      if (rt.collectTimer) {
        clearTimeout(rt.collectTimer);
        rt.collectTimer = null;
      }
      if (rt.flushTimer) {
        clearTimeout(rt.flushTimer);
        rt.flushTimer = null;
      }
      rt.queue = [];
      rt.collect = null;
      if (rt.compactWatch) {
        rt.compactWatch.stopped = true;
        if (rt.compactWatch.timer) clearTimeout(rt.compactWatch.timer);
        rt.compactWatch = null;
      }
      if (rt.turnInFlight) {
        rt.stopRequested = true;
        rt.abort?.abort();
      }
    }
  }

  get isRunning(): boolean {
    return this.running;
  }

  async whenIdle(): Promise<void> {
    for (;;) {
      const busy = this.activeTurns > 0 || this.hasQueuedWork();
      if (!busy) return;
      await new Promise((r) => setImmediate(r));
    }
  }

  private hasQueuedWork(): boolean {
    if (this.pendingWork > 0) return true;
    for (const rt of this.runtime.values()) {
      if (
        rt.turnInFlight ||
        rt.queue.length > 0 ||
        rt.flushTimer !== null ||
        rt.flushInFlight ||
        rt.flushQueued
      ) {
        return true;
      }
    }
    return false;
  }

  async handleCardAction(action: FeishuCardAction): Promise<CardActionReply | undefined> {
    try {
      return await this.handleCardActionClaimed(action);
    } catch (e) {
      this.releaseCardAction(action);
      throw e;
    }
  }

  private releaseCardAction(action: FeishuCardAction): void {
    const key = `${action.messageId}:${action.operatorOpenId ?? ""}:${JSON.stringify(action.value ?? null)}`;
    this.cardActionSeen.delete(key);
  }

  private async handleCardActionClaimed(
    action: FeishuCardAction,
  ): Promise<CardActionReply | undefined> {
    const value = (action.value ?? {}) as DirectCardActionValue;
    const rootId = typeof value.root_id === "string" ? value.root_id : "";
    const name = typeof value.action === "string" ? value.action : "";
    const turn = typeof value.turn === "number" ? value.turn : null;
    if (rootId === "" || name === "") return undefined;
    const idempotent =
      name.startsWith("auto_") ||
      name.startsWith("collect_") ||
      name === "export" ||
      name === "export_cancel";
    if (!idempotent && !this.claimCardAction(action)) {
      this.deps.logger.debug("direct card action deduplicated", {
        root_id: rootId,
        action: name,
        turn,
      });
      return { toast: { type: "info", content: "该操作已处理" } };
    }
    const session = this.deps.store.getDirectSession(rootId);
    if (!session) return { toast: { type: "error", content: "会话不存在或已清理" } };
    const rt = this.runtimeFor(rootId);
    const currentTurn = rt.turn?.turn ?? session.turns;
    this.deps.logger.debug("direct card action received", {
      root_id: rootId,
      action: name,
      turn,
      operator: action.operatorName ?? action.operatorOpenId ?? null,
      message_id: action.messageId,
    });

    if (name === "done" || name === "done_confirm" || name === "cancel") {
      return this.handleLifecycleAction(name, session, rt, action);
    }
    if (name === "approve_once" || name === "approve_always" || name === "approve_reject") {
      return await this.handleApprovalAction(name, value);
    }
    if (name === "perm" || name === "perm_on" || name === "perm_once" || name === "perm_cancel") {
      return await this.handlePermissionAction(name, session, rt);
    }
    if (name.startsWith("auto_") || name.startsWith("collect_")) {
      return this.handleInfoAction(name, session, rt, action);
    }
    if (turn !== null && turn !== currentTurn) {
      return { toast: { type: "info", content: "该轮已结束" } };
    }
    const activeCardId = rt.cardId ?? session.card_message_id;
    if (
      (name === "stop" ||
        name === "retry" ||
        name === "full" ||
        name === "result" ||
        name === "export") &&
      activeCardId !== null &&
      action.messageId !== activeCardId
    ) {
      return { toast: { type: "info", content: translate("该片段已结束") } };
    }
    if (name === "stop") {
      if (!rt.turnInFlight || !rt.abort) {
        return { toast: { type: "info", content: "该轮已结束" } };
      }
      const queued = this.beginInterrupt(session, rt);
      const interrupted = rt.turn ? { ...rt.turn, phase: "interrupted" as TurnCardPhase } : null;
      this.deferAction(async () => {
        await this.finalizeCardPhase(session.root_id, "interrupted");
        await this.announceInterrupt(session.root_id, queued, await this.operatorLabel(action));
      });
      return {
        toast: { type: "success", content: "已中断当前任务" },
        ...(interrupted ? { card: buildTurnCard(interrupted) } : {}),
      };
    }
    if (name === "retry") {
      const fresh = this.deps.store.getDirectSession(rootId) ?? session;
      const item = this.lastSubmissionOf(fresh);
      if (!item) return { toast: { type: "error", content: "没有可重试的上一轮" } };
      this.deferAction(() =>
        Promise.resolve(this.enqueueSubmission(session.root_id, item, currentTurn)),
      );
      return { toast: { type: "success", content: "已重试上一轮" } };
    }
    if (session.status === "done" || session.status === "expired") {
      return { toast: { type: "info", content: "会话已结束" } };
    }
    if (name === "export") {
      const hasResult = rt.lastResult !== null && rt.lastResult.answer.trim() !== "";
      const hasFull = rt.fullDetail.length > 0;
      if (hasResult && hasFull) {
        this.deferAction(async () => {
          await this.replyInfoCard(
            session,
            this.exportCard(session.root_id, rt),
            "请选择要导出的内容。",
          );
        });
        return { toast: { type: "info", content: "请选择导出内容" } };
      }
      if (hasResult) {
        this.deferAction(() => this.sendResultFile(session, rt));
        return { toast: { type: "info", content: "正在整理结果文件…" } };
      }
      if (hasFull) {
        this.deferAction(() => this.sendFullDetail(session, rt));
        return { toast: { type: "info", content: "正在整理完整输出…" } };
      }
      return { toast: { type: "info", content: "该轮没有可导出的内容" } };
    }
    if (name === "export_result" || name === "export_full" || name === "export_both") {
      const kind = name.slice("export_".length) as ExportKind;
      this.deferAction(async () => {
        await this.sendExport(session, rt, kind);
        await this.stampExportCard(action.messageId, kind);
      });
      return { toast: { type: "info", content: "正在整理导出文件…" } };
    }
    if (name === "export_cancel") {
      this.refreshInfoCard(action.messageId, () =>
        this.exportDoneCard(session.root_id, "已取消导出"),
      );
      return { toast: { type: "info", content: "已取消" } };
    }
    if (name === "full") {
      this.deferAction(() => this.sendFullDetail(session, rt));
      return { toast: { type: "info", content: "正在整理完整输出…" } };
    }
    if (name === "result") {
      this.deferAction(() => this.sendResultFile(session, rt));
      return { toast: { type: "info", content: "正在整理结果文件…" } };
    }
    return { toast: { type: "warning", content: "未知操作" } };
  }

  private turnNow(rootId: string): number {
    const session = this.deps.store.getDirectSession(rootId);
    return (session?.turns ?? 0) + 1;
  }

  private async handlePendingPermissions(
    rootId: string,
    pending: PendingPermission[],
  ): Promise<void> {
    const bySession = new Map<string, PendingPermission[]>();
    for (const p of pending) {
      this.approvalRoots.set(p.sessionID, rootId);
      const list = bySession.get(p.sessionID) ?? [];
      list.push(p);
      bySession.set(p.sessionID, list);
    }
    for (const [sessionId, items] of bySession) {
      this.approvals.ingest(sessionId, items);
    }
  }

  private async sendApprovalCard(request: ApprovalRequest): Promise<void> {
    const rootId = this.sessionRootByApproval(request);
    if (rootId === null) return;
    const card = buildApprovalCard({
      rootId,
      turn: this.turnNow(rootId),
      requestID: request.requestID,
      action: request.action,
      resources: request.resources,
      save: request.save,
      kind: "direct",
    });
    const replyCard = this.deps.feishu.replyCardInThread;
    if (!replyCard) {
      await this.replySafe(
        rootId,
        `🔐 等待审批：${request.action} ${redactSecrets(request.resources.join("、"))}（当前客户端不支持卡片，30 分钟未处理将自动拒绝）`,
      );
      return;
    }
    try {
      const res = await replyCard.call(this.deps.feishu, rootId, card);
      if (res.message_id) {
        this.approvalCards.set(request.requestID, { messageId: res.message_id, rootId, request });
        const state = this.approvals.state(request.requestID);
        if (state !== undefined && state !== "pending") {
          void this.stampApprovalCard(request.requestID);
        }
      }
    } catch (e) {
      this.deps.logger.warn("approval card send failed", {
        request_id: request.requestID,
        error: toTaskingError(e).message,
      });
    }
  }

  private sessionRootByApproval(request: ApprovalRequest): string | null {
    const recorded = this.approvalRoots.get(request.sessionId);
    if (recorded !== undefined) return recorded;
    for (const rootId of this.runtime.keys()) {
      const session = this.deps.store.getDirectSession(rootId);
      if (session?.session_id === request.sessionId) return rootId;
    }
    return null;
  }

  private async stampApprovalCard(requestID: string): Promise<void> {
    const entry = this.approvalCards.get(requestID);
    const resolution = this.approvals.resolutionOf(requestID);
    if (!entry || !resolution || resolution.state === "pending") return;
    const update = this.deps.feishu.updateCard;
    if (!update) {
      this.approvalCards.delete(requestID);
      return;
    }
    const card = buildApprovalCard(
      {
        rootId: entry.rootId,
        turn: this.turnNow(entry.rootId),
        requestID,
        action: entry.request.action,
        resources: entry.request.resources,
        save: entry.request.save,
      },
      approvalCardResolution(resolution.state, resolution.decision),
    );
    try {
      await update.call(this.deps.feishu, entry.messageId, card);
      this.approvalCards.delete(requestID);
    } catch (e) {
      this.deps.logger.warn("approval card stamp failed", {
        request_id: requestID,
        error: toTaskingError(e).message,
      });
    }
  }

  private async handleApprovalAction(
    name: string,
    value: DirectCardActionValue,
  ): Promise<CardActionReply> {
    const requestID = typeof value.request_id === "string" ? value.request_id : null;
    if (!requestID) {
      return { toast: { type: "error", content: "审批单标识缺失，无法处理" } };
    }
    const decision: PermissionDecision =
      name === "approve_once" ? "once" : name === "approve_always" ? "always" : "reject";
    const outcome = await this.approvals.reply(requestID, decision);
    const toast =
      outcome === "replied"
        ? { type: "success" as const, content: decision === "reject" ? "已拒绝" : "已允许" }
        : outcome === "already"
          ? { type: "info" as const, content: "该审批已处理" }
          : outcome === "unknown"
            ? { type: "warning" as const, content: "审批单不存在或已过期" }
            : { type: "error" as const, content: "审批提交失败，请重试" };
    const card =
      outcome === "replied" || outcome === "already"
        ? this.stampedApprovalCard(requestID)
        : undefined;
    return { toast, ...(card !== undefined ? { card } : {}) };
  }

  private stampedApprovalCard(requestID: string): unknown | undefined {
    const request = this.approvals.requestOf(requestID);
    if (!request) return undefined;
    const resolution = this.approvals.resolutionOf(requestID);
    if (!resolution || resolution.state === "pending") return undefined;
    const rootId = this.approvalRoots.get(request.sessionId) ?? "";
    return buildApprovalCard(
      {
        rootId,
        turn: this.turnNow(rootId),
        requestID,
        action: request.action,
        resources: request.resources,
        ...(request.save ? { save: request.save } : {}),
        kind: "direct",
      },
      approvalCardResolution(resolution.state, resolution.decision),
    );
  }

  private async applySessionPosture(
    session: DirectSession,
    rt: SessionRuntime,
    open: boolean,
  ): Promise<void> {
    const sessionId = session.session_id;
    if (!sessionId) {
      rt.postureOpen = open;
      return;
    }
    const cfg = this.deps.config();
    try {
      await setSessionPermissions(
        this.deps.apiExec ?? defaultApiExec(),
        { command: cfg.opencode.command, serverUrl: cfg.opencode.server_url },
        sessionId,
        open ? ALLOW_ALL_RULES : null,
      );
      rt.postureOpen = open;
    } catch (e) {
      this.deps.logger.warn("session posture update failed", {
        root_id: session.root_id,
        open,
        error: toTaskingError(e).message,
      });
    }
  }

  private async handlePermissionAction(
    name: string,
    session: DirectSession,
    rt: SessionRuntime,
  ): Promise<CardActionReply> {
    const card = (confirm: boolean): { card?: unknown } => {
      const built = this.permissionCard(session, rt, confirm);
      return built === null ? {} : { card: built };
    };
    if (name === "perm_cancel") {
      return { toast: { type: "info", content: "已取消" }, ...card(false) };
    }
    const fresh = this.deps.store.getDirectSession(session.root_id) ?? session;
    if (name === "perm") {
      if (fresh.auto_approve_override === "on" || rt.autoOnce || rt.turnUsedOnce) {
        rt.autoOnce = false;
        rt.turnUsedOnce = false;
        this.deps.store.updateDirectSession(session.root_id, { auto_approve_override: null });
        await this.applySessionPosture(fresh, rt, false);
        return { toast: { type: "success", content: "已收回权限放开" }, ...card(false) };
      }
      return { toast: { type: "warning", content: "请确认是否放开权限" }, ...card(true) };
    }
    if (name === "perm_once") {
      rt.autoOnce = true;
      return { toast: { type: "success", content: "已设置为仅下一轮放开" }, ...card(false) };
    }
    this.deps.store.updateDirectSession(session.root_id, { auto_approve_override: "on" });
    await this.applySessionPosture(fresh, rt, true);
    return {
      toast: { type: "success", content: "已放开本会话权限（立即生效）" },
      ...card(false),
    };
  }

  private permissionCard(session: DirectSession, rt: SessionRuntime, confirm: boolean): unknown {
    if (!rt.turn) return null;
    const fresh = this.deps.store.getDirectSession(session.root_id) ?? session;
    const state: TurnCardState = {
      ...rt.turn,
      autoPosture: this.turnAutoPosture(fresh, rt),
      ...(rt.waitingApproval
        ? {
            waitingRemainingMs:
              rt.waitingSince !== null
                ? Math.max(
                    0,
                    this.deps.config().opencode.permission_timeout_ms -
                      (Date.now() - rt.waitingSince),
                  )
                : null,
          }
        : {}),
      agentOverride: fresh.agent_override,
    };
    if (confirm) state.confirmPermission = true;
    return buildTurnCard(state);
  }

  private handleInfoAction(
    name: string,
    session: DirectSession,
    rt: SessionRuntime,
    action: FeishuCardAction,
  ): CardActionReply {
    if (name.startsWith("auto_")) {
      const arg = name.slice("auto_".length);
      const result = this.applyAutoArg(session, rt, arg);
      this.refreshInfoCard(action.messageId, () => this.autoCard(this.freshSession(session), rt));
      return { toast: { type: result.toast, content: result.toastText } };
    }
    if (name === "collect_start") {
      if (rt.collect !== null) {
        return { toast: { type: "info", content: "已在收集模式" } };
      }
      rt.collect = [];
      this.armCollectTimer(session.root_id);
      this.refreshInfoCard(action.messageId, () => this.collectCard(rt, session.root_id));
      return { toast: { type: "success", content: "已进入收集模式" } };
    }
    if (name === "collect_cancel") {
      if (rt.collect === null) {
        return { toast: { type: "info", content: "当前不在收集模式" } };
      }
      const dropped = rt.collect.length;
      this.clearCollect(session.root_id);
      this.refreshInfoCard(action.messageId, () => this.collectCard(rt, session.root_id));
      return {
        toast: {
          type: "success",
          content: dropped === 0 ? "已退出收集模式" : `已退出收集模式，丢弃 ${dropped} 条`,
        },
      };
    }
    if (rt.collect === null) {
      return { toast: { type: "info", content: "当前不在收集模式" } };
    }
    const buffered = rt.collect;
    this.clearCollect(session.root_id);
    if (buffered.length === 0) {
      this.refreshInfoCard(action.messageId, () => this.collectCard(rt, session.root_id));
      return { toast: { type: "info", content: "没有待提交内容" } };
    }
    this.enqueueTurn(session.root_id, buffered.join("\n---\n"));
    this.refreshInfoCard(action.messageId, () => this.collectCard(rt, session.root_id));
    return { toast: { type: "success", content: `已提交 ${buffered.length} 条为一轮` } };
  }

  private freshSession(session: DirectSession): DirectSession {
    return this.deps.store.getDirectSession(session.root_id) ?? session;
  }

  private refreshInfoCard(messageId: string, build: () => unknown): void {
    const updateCard = this.deps.feishu.updateCard;
    if (!updateCard || messageId === "") return;
    this.deferAction(async () => {
      try {
        await updateCard.call(this.deps.feishu, messageId, build());
      } catch (e) {
        this.deps.logger.debug("direct info card refresh failed", {
          message_id: messageId,
          error: toTaskingError(e).message,
        });
      }
    });
  }

  private async replyInfoCard(
    session: DirectSession,
    card: unknown,
    fallbackText: string,
  ): Promise<void> {
    const replyCard = this.deps.feishu.replyCardInThread;
    if (replyCard) {
      try {
        await replyCard.call(this.deps.feishu, session.root_id, card);
        return;
      } catch (e) {
        this.deps.logger.warn("direct info card failed; falling back to text", {
          root_id: session.root_id,
          error: toTaskingError(e).message,
        });
      }
    }
    await this.replySafe(session.root_id, fallbackText);
  }

  private helpCard(): unknown {
    return buildInfoCard({
      title: "📖 直连会话帮助",
      lines: [
        "**续聊**：直接回复本话题 → 与 agent 对话（排队串行执行）",
        "**富输入**：直接发图片/文件 → 下载到工作区并把路径交给 agent",
        "",
        "**命令**",
        ...directCommandHelpLines(),
        "",
        "新建会话 → 在群里发 `/chat <项目|路径> <消息>`",
      ],
    });
  }

  private autoPostureOf(session: DirectSession, rt: SessionRuntime): "on" | "once" | "off" {
    if (session.auto_approve_override === "on") return "on";
    if (rt.autoOnce) return "once";
    return "off";
  }

  private autoCard(session: DirectSession, rt: SessionRuntime): unknown {
    const current = this.autoPostureOf(session, rt);
    const label =
      current === "on"
        ? translate("🔓 本会话放开")
        : current === "once"
          ? translate("⚡ 仅下一轮放开")
          : translate("🔒 默认（跟随项目配置）");
    return buildInfoCard({
      title: "🔐 权限姿态",
      rootId: session.root_id,
      lines: [
        `当前：${label}`,
        this.autoSourceLabel(session),
        "",
        "放开后本会话后续轮次不再询问权限；目标仓库自身的 deny 规则仍然生效。",
      ],
      buttons: [
        {
          label: "🔓 本会话放开",
          action: "auto_on",
          type: current === "on" ? "primary" : "default",
        },
        {
          label: "⚡ 仅下一轮",
          action: "auto_once",
          type: current === "once" ? "primary" : "default",
        },
        {
          label: "🔒 恢复默认",
          action: "auto_off",
          type: current === "off" ? "primary" : "default",
        },
      ],
    });
  }

  private collectCard(rt: SessionRuntime, rootId: string): unknown {
    const buffered = rt.collect;
    if (buffered === null) {
      return buildInfoCard({
        title: "📥 收集模式",
        lines: [
          "把接下来的多条消息（含图片/文件）攒成**一轮**再执行。",
          "点下方按钮开始，或直接发 `/collect`。",
        ],
        buttons: [{ label: "📥 开始收集", action: "collect_start", type: "primary" }],
        rootId,
      });
    }
    const idleMinutes = Math.round(COLLECT_IDLE_TIMEOUT_MS / 60000);
    return buildInfoCard({
      title: "📥 收集模式",
      lines: [
        `📥 收集中：已收集 **${buffered.length}** 条待提交。`,
        "后续消息（含图片/文件）都会先收集，不立即执行。",
        `发完点下方按钮提交为一轮（或发 \`/send\`）；${idleMinutes} 分钟无新消息会自动提交。`,
        "（缓冲仅在内存，daemon 重启会丢失。）",
      ],
      buttons: [
        { label: "📤 提交为一轮", action: "collect_send", type: "primary" },
        { label: "🗑 丢弃", action: "collect_cancel", type: "danger" },
      ],
      rootId,
    });
  }

  private applyAutoArg(
    session: DirectSession,
    rt: SessionRuntime,
    arg: string,
  ): { text: string; toast: CardActionReply["toast"]["type"]; toastText: string } {
    if (arg === "on") {
      this.deps.store.updateDirectSession(session.root_id, { auto_approve_override: "on" });
      return {
        text: "🔓 已放开本会话权限（下一轮生效）。目标仓库自身的 deny 规则仍然生效；/auto reset 可恢复。",
        toast: "success",
        toastText: "已放开本会话权限",
      };
    }
    if (arg === "once") {
      rt.autoOnce = true;
      return {
        text: "⚡ 仅下一轮放开权限（用完自动恢复默认）。",
        toast: "success",
        toastText: "仅下一轮放开权限",
      };
    }
    if (arg === "off" || arg === "reset") {
      rt.autoOnce = false;
      this.deps.store.updateDirectSession(session.root_id, { auto_approve_override: null });
      return {
        text: `🔒 已恢复默认权限姿态（下一轮生效）。${this.autoSourceLabel(session)}`,
        toast: "success",
        toastText: "已恢复默认权限姿态",
      };
    }
    return {
      text: "用法：/auto（查看）｜/auto on｜/auto once｜/auto off｜/auto reset",
      toast: "warning",
      toastText: "未知的 /auto 参数",
    };
  }

  private handleLifecycleAction(
    name: string,
    session: DirectSession,
    rt: SessionRuntime,
    action: FeishuCardAction,
  ): CardActionReply {
    if (name === "cancel") {
      const restored = rt.turn
        ? { ...rt.turn, phase: rt.turnInFlight ? "running" : rt.turn.phase }
        : null;
      return {
        toast: { type: "info", content: "已取消" },
        ...(restored ? { card: buildTurnCard(restored) } : {}),
      };
    }
    if (name === "done") {
      const confirming = rt.turn ? { ...rt.turn, phase: "confirm" as TurnCardPhase } : null;
      return {
        toast: { type: "warning", content: "请确认是否结束会话" },
        ...(confirming ? { card: buildTurnCard(confirming) } : {}),
      };
    }
    this.deferAction(async () => this.executeDone(session, await this.operatorLabel(action)));
    const ended = rt.turn ? { ...rt.turn, sealed: true } : null;
    return {
      toast: { type: "success", content: "会话已结束" },
      ...(ended ? { card: buildTurnCard(ended) } : {}),
    };
  }

  private async operatorLabel(action: FeishuCardAction): Promise<string> {
    if (action.operatorName !== null && action.operatorName !== "") return action.operatorName;
    const openId = action.operatorOpenId;
    if (openId === null || openId === "") return "未知";
    const cached = this.memberCache.get(action.chatId);
    if (cached && Date.now() - cached.at < MEMBER_CACHE_TTL_MS) {
      const hit = cached.names.get(openId);
      if (hit !== undefined && hit !== "") return hit;
    }
    const names = await this.fetchMemberNames(action.chatId);
    const name = names?.get(openId);
    return name !== undefined && name !== "" ? name : openId;
  }

  private async fetchMemberNames(chatId: string): Promise<Map<string, string> | null> {
    const list = this.deps.feishu.listChatMembers;
    if (!list || chatId === "") return null;
    try {
      const members = await list.call(this.deps.feishu, chatId);
      const names = new Map(members.map((m) => [m.open_id, m.name]));
      this.memberCache.set(chatId, { at: Date.now(), names });
      return names;
    } catch (e) {
      this.deps.logger.debug("direct member lookup failed", {
        chat_id: chatId,
        error: toTaskingError(e).message,
      });
      return this.memberCache.get(chatId)?.names ?? null;
    }
  }

  private deferAction(work: () => Promise<void>): void {
    this.pendingWork++;
    setImmediate(() => {
      void work()
        .catch((e) =>
          this.deps.logger.warn("direct card action failed", {
            error: toTaskingError(e).message,
          }),
        )
        .finally(() => {
          this.pendingWork = Math.max(0, this.pendingWork - 1);
        });
    });
  }

  private claimCardAction(action: FeishuCardAction): boolean {
    const key = `${action.messageId}:${action.operatorOpenId ?? ""}:${JSON.stringify(action.value ?? null)}`;
    const now = Date.now();
    for (const [seen, ts] of this.cardActionSeen) {
      if (now - ts > CARD_ACTION_DEDUP_MS) this.cardActionSeen.delete(seen);
    }
    if (this.cardActionSeen.has(key)) return false;
    this.cardActionSeen.set(key, now);
    return true;
  }

  private enqueueSubmission(rootId: string, item: QueuedTurn, fromTurn?: number): void {
    const rt = this.runtimeFor(rootId);
    this.resumeAutoContinueForUserTurn(rt);
    if (rt.turnInFlight) {
      rt.queue.push(item);
      if (this.cardsLive(rt)) {
        this.flushTurnCardSafe(rootId);
      } else {
        const allPrompts = rt.queue.every((q) => q.kind === "prompt");
        const mergeNote =
          rt.queue.length >= 2 && allPrompts ? translate("（多条排队消息将合并为一轮执行）") : "";
        void this.replySafe(rootId, `⏳ 已排队，当前任务完成后自动继续。${mergeNote}`);
      }
      return;
    }
    void this.runTurnLoop(rootId, item, fromTurn).catch((e) =>
      this.deps.logger.error("direct turn loop failed", {
        root_id: rootId,
        error: toTaskingError(e).message,
      }),
    );
  }

  async handleIntakeMessage(m: FeishuPolledMessage): Promise<boolean> {
    const config = this.deps.config();
    if (!isDirectEnabled(config)) return false;
    if (parseLoop(m.text) !== null) {
      await this.deps.feishu.replyFlat(m.message_id, "请在 /chat 话题内使用 /loop。");
      return true;
    }
    const parsed = parseChat(m.text);
    if (!parsed) return false;
    try {
      if (parsed.kind === "list") {
        await this.deps.feishu.replyFlat(
          m.message_id,
          this.renderProjectList(config.feishu.direct),
        );
        return true;
      }
      if (parsed.kind === "help") {
        await this.deps.feishu.replyFlat(m.message_id, renderChatHelp("intake"));
        return true;
      }
      if (parsed.message.trim() === "") {
        await this.deps.feishu.replyFlat(
          m.message_id,
          "请在 /chat 命令后带上首条消息，例如 `/chat tasking 帮我跑下测试`",
        );
        return true;
      }
      const existing = this.deps.store.getDirectSession(m.message_id);
      if (existing) {
        this.deps.logger.debug("direct chat root re-delivered; skipping silently", {
          root_id: m.message_id,
          status: existing.status,
        });
        return true;
      }
      const target = this.resolveTarget(parsed.target ?? "", parsed.isPath, config.feishu.direct);
      if ("error" in target) {
        await this.deps.feishu.replyFlat(m.message_id, target.error);
        return true;
      }
      const dir = target.path;
      this.deps.store.upsertDirectSession({
        root_id: m.message_id,
        chat_id: m.chat_id,
        project: parsed.isPath ? null : (parsed.target ?? "").toLowerCase(),
        name: sessionName(parsed.message),
        path: dir,
        session_id: null,
        status: "idle",
      });
      const detailedCards =
        config.feishu.direct.verbosity === "detailed" &&
        typeof this.deps.feishu.replyCardInThread === "function";
      if (!detailedCards) {
        const label = parsed.isPath
          ? translate(`目录 ${basename(dir)}`)
          : translate(`项目 ${parsed.target}`);
        await this.replySafe(m.message_id, `✅ 会话已创建（${label}），正在开始…`);
      }
      void this.fetchMemberNames(m.chat_id);
      this.enqueueTurn(m.message_id, parsed.message);
      return true;
    } catch (e) {
      this.deps.logger.warn("direct chat intake failed", {
        msg_id: m.message_id,
        error: toTaskingError(e).message,
      });
      await this.deps.feishu
        .replyFlat(m.message_id, `⚠️ /chat 处理失败：${toTaskingError(e).message}`)
        .catch(() => {});
      return true;
    }
  }

  async handleThreadMessage(m: FeishuPolledMessage): Promise<boolean> {
    const config = this.deps.config();
    if (!isDirectEnabled(config)) return false;
    if (m.root_id === null) return false;
    const session = this.deps.store.getDirectSession(m.root_id);
    if (!session) return false;
    const curSec = toSecondsStr(session.last_msg_id ?? "");
    if (curSec !== "") {
      const t = Number(m.create_time);
      if (t < Number(curSec)) return true;
      if (t === Number(curSec) && session.seen_ids.includes(m.message_id)) return true;
    }
    this.deps.store.advanceDirectCursor(m.root_id, m.message_id, m.create_time);
    if (m.sender_type === "app") return true;
    if (session.status === "done" || session.status === "expired") {
      if (!this.terminalHintedRoots.has(m.root_id)) {
        this.terminalHintedRoots.add(m.root_id);
        await this.replySafe(
          m.root_id,
          session.status === "done"
            ? "ℹ️ 此会话已结束（/done）。重新发起请 /chat 创建新会话。"
            : "ℹ️ 此会话已过期。重新发起请 /chat 创建新会话。",
        );
      }
      return true;
    }
    const trimmed = m.text.trim();
    const slash = parseSlashCommand(trimmed);
    if (slash !== null) {
      if (isDirectReservedCommand(slash.token)) {
        const handler = this.directCommandHandlers[slash.token];
        await handler(session, trimmed, m);
        return true;
      }
      if (!(await this.requireExistingSession(session))) return true;
      this.enqueueCommand(session.root_id, slash.name, slash.args);
      return true;
    }
    const attachments = m.attachments ?? [];
    if (trimmed === "" && attachments.length === 0) {
      await this.replySafe(m.root_id, "⚠️ 暂仅支持文本消息，图片/文件请用文字描述～");
      return true;
    }
    const prompt = await this.composePromptWithAttachments(session, m, trimmed);
    if (prompt === null) {
      await this.replySafe(
        m.root_id,
        "⚠️ 附件未能读取，本轮未执行；请重发，或把文件放到工作目录后把路径发给我。",
      );
      return true;
    }
    const rt = this.runtimeFor(m.root_id);
    if (rt.collect !== null) {
      rt.collect.push(prompt);
      this.armCollectTimer(session.root_id);
      await this.replySafe(
        m.root_id,
        `📥 已收集 ${rt.collect.length} 条（/send 提交为一轮，/cancel 丢弃）`,
      );
      return true;
    }
    this.enqueueTurn(m.root_id, prompt);
    return true;
  }

  async deleteSessionByRoot(rootId: string, operator?: string): Promise<boolean> {
    const session = this.deps.store.getDirectSession(rootId);
    if (!session) return false;
    if (session.status === "done" || session.status === "expired") return true;
    await this.executeDone(session, operator ?? "TUI");
    return true;
  }

  async recover(): Promise<void> {
    const running = this.deps.store.listDirectSessionsByStatus("running");
    for (const s of running) {
      if (s.session_id && this.deps.interruptSession) {
        try {
          await this.deps.interruptSession(s.session_id);
          this.deps.logger.info("direct session interrupted on restart", {
            root_id: s.root_id,
            session_id: s.session_id,
          });
        } catch (e) {
          this.deps.logger.warn("direct session interrupt on restart failed", {
            root_id: s.root_id,
            session_id: s.session_id,
            error: toTaskingError(e).message,
          });
        }
      }
      this.deps.store.markDirectSessionStatus(s.root_id, "idle");
      await this.finalizeStoredCard(
        s,
        "interrupted",
        "idle",
        true,
        "daemon 重启，上一轮已中断；工具明细未保留，可点「重试」重跑上一轮。",
      );
      await this.replySafe(
        s.root_id,
        "⚠️ 上次运行被中断（daemon 重启），请重发消息继续；若当时是第一轮对话，此前内容不会保留。",
      );
    }
  }

  private async finalizeStoredCard(
    session: DirectSession,
    phase: TurnCardPhase,
    sessionStatus: TurnCardSessionStatus,
    hideFullDetail: boolean,
    note = "",
    sealed = false,
  ): Promise<void> {
    const cardId = session.card_message_id;
    const updateCard = this.deps.feishu.updateCard;
    if (!cardId || !updateCard) return;
    const state: TurnCardState = {
      rootId: session.root_id,
      sessionName: session.name ?? sessionName(session.path),
      sessionStatus,
      turns: session.turns,
      totalTokens: session.total_tokens,
      queued: 0,
      turn: session.turns,
      phase,
      toolCalls: 0,
      segmentToolCalls: 0,
      durationSec: 0,
      turnTokens: 0,
      events: note === "" ? [] : [{ kind: "text", text: note }],
    };
    if (hideFullDetail) state.hideFullDetail = true;
    if (sealed) state.sealed = true;
    this.runtimeFor(session.root_id).turn = state;
    try {
      await updateCard.call(this.deps.feishu, cardId, buildTurnCard(state));
    } catch (e) {
      this.deps.logger.warn("direct card finalize failed", {
        root_id: session.root_id,
        error: toTaskingError(e).message,
      });
    }
  }

  listDirectDirs(): RuntimeDirectDir[] {
    const limit = this.dirConcurrencyLimit();
    return [...this.dirSlots.entries()]
      .filter(([, slot]) => slot.active > 0 || slot.waiters.length > 0)
      .map(([path, slot]) => ({
        path,
        active: slot.active,
        limit,
        waiters: slot.waiters.length,
      }))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }

  listActive(): RuntimeDirectSession[] {
    const sessions = this.deps.store.listActiveDirectSessions();
    const config = this.deps.config();
    return sessions.map((s) => {
      const rt = this.runtime.get(s.root_id);
      return {
        id: `direct:${s.root_id}`,
        root_id: s.root_id,
        name: s.name,
        project: s.project,
        path: s.path,
        status: s.status === "running" ? "running" : "idle",
        session_id: s.session_id,
        queued: rt?.queue.length ?? 0,
        updated_at: s.updated_at,
        agent: config.opencode.agent,
        model: config.opencode.model,
        variant: config.opencode.variant,
        turns: s.turns,
        input_tokens: s.input_tokens,
        output_tokens: s.output_tokens,
        total_tokens: s.total_tokens,
        ...(rt?.waitingApproval
          ? {
              waiting_approval: true,
              waiting_remaining_ms:
                rt.waitingSince !== null
                  ? Math.max(
                      0,
                      config.opencode.permission_timeout_ms - (Date.now() - rt.waitingSince),
                    )
                  : null,
            }
          : {}),
      };
    });
  }

  aggregateTotals(): { input_tokens: number; output_tokens: number; total_tokens: number } {
    return {
      input_tokens: this.aggregate.inputTokens,
      output_tokens: this.aggregate.outputTokens,
      total_tokens: this.aggregate.totalTokens,
    };
  }

  private async cleanupSession(session: DirectSession): Promise<void> {
    this.clearCollect(session.root_id);
    this.stopCompactionWatch(session.root_id);
    this.runtime.delete(session.root_id);
    rmSync(join(this.deps.config().workspace.root, "direct-inbox", session.root_id), {
      recursive: true,
      force: true,
    });
    this.deps.clearActivity?.(`direct:${session.root_id}`);
    const remove = this.deps.deleteSession;
    const sessionId = session.session_id;
    if (!remove || !sessionId) return;
    try {
      await remove(sessionId);
    } catch (e) {
      this.deps.logger.warn("direct session delete failed", {
        root_id: session.root_id,
        error: toTaskingError(e).message,
      });
    }
  }

  expireIdle(now: number = Date.now()): number {
    const ttl = this.deps.config().feishu.direct.idle_ttl_ms;
    const expired = this.deps.store.listExpiredDirectSessions(now - ttl);
    for (const s of expired) {
      this.deps.store.markDirectSessionStatus(s.root_id, "expired");
      this.terminalHintedRoots.add(s.root_id);
      this.pendingWork++;
      void this.finalizeStoredCard(s, "expired", "expired", true, "", true).finally(() => {
        this.pendingWork = Math.max(0, this.pendingWork - 1);
      });
      void this.replySafe(s.root_id, "ℹ️ 会话空闲超时已过期。重新发起请 /chat 创建新会话。");
      void this.cleanupSession(s).catch((e) =>
        this.deps.logger.warn("direct session expiry cleanup failed", {
          root_id: s.root_id,
          error: toTaskingError(e).message,
        }),
      );
    }
    return expired.length;
  }

  private renderProjectList(direct: DirectConfig): string {
    const names = Object.keys(direct.projects);
    const lines: string[] = ["可用项目:"];
    if (names.length === 0) {
      lines.push("（未配置 — 可用 /chat /绝对路径 <消息> 直接在目录创建会话）");
    } else {
      for (const name of names) {
        lines.push(`  ${name} → ${direct.projects[name]?.path ?? ""}`);
      }
      lines.push("用法: /chat <项目名> <消息>");
    }
    lines.push("或: /chat /绝对路径 <消息> 在任意目录创建会话");
    return lines.join("\n");
  }

  private resolveTarget(
    target: string,
    isPath: boolean,
    direct: DirectConfig,
  ): { path: string } | { error: string } {
    let candidate: string;
    if (isPath) {
      candidate = target;
    } else {
      const entry = direct.projects[target.toLowerCase()];
      if (!entry) {
        return { error: `⚠️ 未找到项目 "${target}"。\n${this.renderProjectList(direct)}` };
      }
      candidate = entry.path;
    }
    if (!existsSync(candidate)) {
      return { error: `⚠️ 路径不存在: ${candidate}` };
    }
    let real: string;
    try {
      real = realpathSync(candidate);
    } catch {
      return { error: `⚠️ 无法解析路径: ${candidate}` };
    }
    if (
      isPath &&
      direct.path_roots.length > 0 &&
      !direct.path_roots.some((root) => real === root || real.startsWith(`${root}/`))
    ) {
      return {
        error: `⚠️ ${target} 不在允许的路径范围内（path_roots）。\n${this.renderProjectList(direct)}`,
      };
    }
    if (!statSync(real).isDirectory()) {
      return { error: `⚠️ 不是目录: ${candidate}` };
    }
    return { path: real };
  }

  private turnAutoPosture(session: DirectSession, rt: SessionRuntime): "on" | "once" | "off" {
    const posture = this.autoPostureOf(session, rt);
    if (posture === "on") return "on";
    return rt.autoOnce || rt.turnUsedOnce ? "once" : "off";
  }

  private resolveTurnAutoApprove(session: DirectSession, rt: SessionRuntime): boolean {
    const once = rt.autoOnce;
    rt.autoOnce = false;
    rt.turnUsedOnce = once;
    if (once || session.auto_approve_override === "on") return true;
    return this.resolveAutoApprove(session.project ?? "", false, this.deps.config().feishu.direct);
  }

  private resolveAutoApprove(target: string, isPath: boolean, direct: DirectConfig): boolean {
    if (!isPath) {
      const entry = direct.projects[target.toLowerCase()];
      if (entry && entry.auto_approve !== null) return entry.auto_approve;
    }
    return direct.auto_approve;
  }

  private runtimeFor(rootId: string): SessionRuntime {
    let rt = this.runtime.get(rootId);
    if (!rt) {
      rt = {
        queue: [],
        turnInFlight: false,
        abort: null,
        stopRequested: false,
        cardId: null,
        cardsAvailable: true,
        turn: null,
        turnStartedAt: 0,
        flushedTools: 0,
        toolPanels: [],
        autoOnce: false,
        turnUsedOnce: false,
        postureOpen: false,
        appliedAgent: null,
        appliedModel: null,
        lastResolvedModel: undefined,
        lastResolvedModelSession: undefined,
        contextTokens: 0,
        waitingApproval: false,
        waitingSince: null,
        seenMessages: new Map<string, string>(),
        heartbeatTimer: null,
        collect: null,
        collectTimer: null,
        fullDetail: [],
        fullDetailBytes: 0,
        fullDetailDropped: 0,
        lastResult: null,
        flushTimer: null,
        flushInFlight: false,
        flushQueued: false,
        flushPromise: null,
        lastCardError: null,
        autoContinue: null,
        autoContinueBudget: null,
        compactWatch: null,
      };
      this.runtime.set(rootId, rt);
    }
    return rt;
  }

  private resumeAutoContinueForUserTurn(rt: SessionRuntime): void {
    if (rt.autoContinue === null) return;
    rt.autoContinue = resetAutoContinueRuns(rt.autoContinue);
  }

  private enqueueTurn(rootId: string, message: string): void {
    this.enqueueSubmission(rootId, { kind: "prompt", text: message });
  }

  private enqueueCommand(rootId: string, name: string, text: string): void {
    this.enqueueSubmission(rootId, { kind: "command", name, text });
  }

  private autoBudget(rt: SessionRuntime): number {
    return rt.autoContinueBudget ?? this.deps.config().feishu.direct.auto_continue.budget;
  }

  private beginAutoTurn(rt: SessionRuntime): AutoTurnMarker | null {
    if (rt.autoContinue === null) return null;
    const budget = this.autoBudget(rt);
    if (rt.autoContinue.used >= budget) return null;
    rt.autoContinue.used += 1;
    return { index: rt.autoContinue.used, max: budget };
  }

  private async sendAutoPause(
    rootId: string,
    reason: AutoContinuePauseReason,
    metrics: AutoTurnMetrics,
    rt: SessionRuntime,
  ): Promise<void> {
    const budget = this.autoBudget(rt);
    const streak = this.deps.config().feishu.direct.auto_continue.no_progress_streak;
    const used = rt.autoContinue?.used ?? 0;
    this.deps.logger.info("auto_continue_pause", {
      root_id: rootId,
      reason,
      budget,
      used,
      status: metrics.status,
      duration_ms: metrics.durationMs,
      tool_calls: metrics.toolCalls,
      file_mutations: metrics.fileMutations,
      output_tokens: metrics.outputTokens,
      text_chars: metrics.textChars,
    });
    const lines: string[] = [];
    if (reason === "question") {
      lines.push(translate("🔄 自动续跑已暂停：模型在提问"));
    } else if (reason === "repetition") {
      lines.push(translate(`🔄 自动续跑已暂停：连续 ${streak} 轮回复重复且没有文件改动`));
    } else {
      lines.push(translate(`🔄 自动续跑已暂停：连续 ${streak} 轮低产出`));
      lines.push(
        translate(
          `（工具 ${metrics.toolCalls} · 输出 ${metrics.outputTokens} tokens · 文本 ${metrics.textChars} 字）`,
        ),
      );
    }
    lines.push(translate(`预算：${used}/${budget} · 回复任意消息自动继续，或 /loop off 关闭。`));
    await this.replySafe(rootId, lines.join("\n"));
  }

  private async sendAutoStop(
    rootId: string,
    reason: AutoContinueStopReason,
    metrics: AutoTurnMetrics | null,
    rt: SessionRuntime,
    detail?: string,
  ): Promise<void> {
    const budget = this.autoBudget(rt);
    const used = rt.autoContinue?.used ?? 0;
    this.deps.logger.info("auto_continue_stop", {
      root_id: rootId,
      reason,
      detail: detail ?? null,
      budget,
      used,
      status: metrics?.status ?? null,
      error: metrics?.error ?? null,
      duration_ms: metrics?.durationMs ?? null,
      tool_calls: metrics?.toolCalls ?? null,
      file_mutations: metrics?.fileMutations ?? null,
      output_tokens: metrics?.outputTokens ?? null,
      text_chars: metrics?.textChars ?? null,
    });
    const lines: string[] = [];
    if (reason === "budget") {
      lines.push(
        translate(
          detail === "timeout"
            ? `🔄 自动续跑已停止：本轮超时且预算用完（${used}/${budget}）`
            : `🔄 自动续跑已停止：预算用完（${used}/${budget}）`,
        ),
      );
      lines.push(translate("/loop start 重新开干，或 /loop on N 设置新预算。"));
    } else if (reason === "permission_timeout") {
      lines.push(translate("🔄 自动续跑已停止：本轮审批超时"));
      lines.push(translate("/loop start 重新开干。"));
    } else if (reason === "failed") {
      const detailText = metrics?.error ? ` (${metrics.error})` : "";
      lines.push(translate("🔄 自动续跑已停止：本轮失败") + detailText);
      lines.push(translate("/loop start 重新开干。"));
    } else {
      lines.push(translate("🔄 自动续跑已停止：本轮已中断"));
    }
    await this.replySafe(rootId, lines.join("\n"));
  }

  private async runTurnLoop(
    rootId: string,
    firstItem: QueuedTurn,
    retryFromTurn?: number,
    startAuto = false,
  ): Promise<void> {
    const rt = this.runtimeFor(rootId);
    rt.turnInFlight = true;
    rt.stopRequested = false;
    try {
      let item = firstItem;
      let retriedFrom = retryFromTurn;
      let auto = startAuto;
      for (;;) {
        const session = this.deps.store.getDirectSession(rootId);
        if (!session || session.status === "done" || session.status === "expired") {
          rt.autoContinue = null;
          break;
        }
        if (this.halted || rt.stopRequested) break;
        if (auto && (rt.autoContinue === null || rt.autoContinue.pausedReason !== null)) break;

        let autoMeta: AutoTurnMarker | undefined;
        if (auto) {
          const meta = this.beginAutoTurn(rt);
          if (meta === null) {
            await this.sendAutoStop(rootId, "budget", null, rt);
            rt.autoContinue = null;
            break;
          }
          autoMeta = meta;
        }

        await this.sealTurnCard(rt);
        const max = this.deps.config().feishu.direct.max_concurrent;
        const busy =
          this.activeTurns >= max || this.dirActiveFor(session.path) >= this.dirConcurrencyLimit();
        const deferredCard = item.kind === "command";
        if (deferredCard) {
          await this.initTurnCard(session, rt, busy, retriedFrom, autoMeta);
        } else {
          await this.startTurnCard(session, rt, busy, retriedFrom, autoMeta);
        }
        if (busy && !this.cardsLive(rt)) {
          await this.replySafe(
            rootId,
            "⏳ 目标目录或并发额度正被占用，排队等待中，空闲后自动开始…",
          );
        }
        await this.acquireDir(session.path);
        let outcome: AutoTurnMetrics;
        try {
          await this.acquireSlot();
          try {
            if (this.halted || rt.stopRequested) break;
            outcome = await this.executeTurn(session, item, rt, auto, deferredCard);
          } finally {
            this.releaseSlot();
          }
        } finally {
          this.releaseDir(session.path);
        }
        if (this.halted || rt.stopRequested) break;
        if (auto && rt.autoContinue === null) break;

        const fresh = this.deps.store.getDirectSession(rootId);
        if (!fresh || fresh.status === "done" || fresh.status === "expired") {
          rt.autoContinue = null;
          break;
        }

        if (rt.queue.length > 0) {
          const next = takeNextQueued(rt.queue);
          if (next) {
            if (rt.autoContinue) rt.autoContinue = resetAutoContinueRuns(rt.autoContinue);
            item = next;
            retriedFrom = undefined;
            auto = false;
            continue;
          }
        }

        if (!auto) {
          if (rt.autoContinue) rt.autoContinue = resetAutoContinueRuns(rt.autoContinue);
          if (outcome.status !== "succeeded") {
            if (rt.autoContinue !== null) {
              const timeout =
                outcome.status === "timed_out" && !outcome.error?.includes("permission_timeout");
              if (timeout && rt.autoContinue.used < this.autoBudget(rt)) {
                rt.autoContinue = resetAutoContinueRuns(rt.autoContinue);
                item = { kind: "prompt", text: this.effectiveLoopPrompt(fresh) };
                retriedFrom = undefined;
                auto = true;
                continue;
              }
              const reason: AutoContinueStopReason =
                outcome.status === "interrupted"
                  ? "interrupted"
                  : outcome.error?.includes("permission_timeout")
                    ? "permission_timeout"
                    : outcome.status === "timed_out"
                      ? "budget"
                      : "failed";
              await this.sendAutoStop(
                rootId,
                reason,
                outcome,
                rt,
                outcome.status === "timed_out" ? "timeout" : undefined,
              );
              rt.autoContinue = null;
            }
            break;
          }
          if (rt.autoContinue === null) break;
          if (rt.autoContinue.used >= this.autoBudget(rt)) {
            await this.sendAutoStop(rootId, "budget", outcome, rt);
            rt.autoContinue = null;
            break;
          }
          item = { kind: "prompt", text: this.effectiveLoopPrompt(fresh) };
          retriedFrom = undefined;
          auto = true;
          continue;
        }

        const loopState = rt.autoContinue;
        if (loopState === null) break;
        const decision = classifyAutoTurn({
          metrics: outcome,
          state: loopState,
          budget: this.autoBudget(rt),
          streakThreshold: this.deps.config().feishu.direct.auto_continue.no_progress_streak,
        });
        rt.autoContinue = decision.state;
        this.deps.logger.info("auto_continue_turn", {
          root_id: rootId,
          auto_turn: loopState.used,
          budget: this.autoBudget(rt),
          status: outcome.status,
          duration_ms: outcome.durationMs,
          tool_calls: outcome.toolCalls,
          file_mutations: outcome.fileMutations,
          output_tokens: outcome.outputTokens,
          text_chars: outcome.textChars,
          last_text_chars: outcome.lastText.length,
          low_work_run: decision.state.lowWorkRun,
          repeat_run: decision.state.repeatRun,
          decision: decision.action,
          reason:
            decision.action === "continue" || decision.action === "retry" ? null : decision.reason,
        });
        if (decision.action === "continue" || decision.action === "retry") {
          item = { kind: "prompt", text: this.effectiveLoopPrompt(fresh) };
          retriedFrom = undefined;
          auto = true;
          continue;
        }
        if (decision.action === "pause") {
          await this.sendAutoPause(rootId, decision.reason, outcome, rt);
          break;
        }
        await this.sendAutoStop(rootId, decision.reason, outcome, rt, decision.detail);
        rt.autoContinue = null;
        break;
      }
    } finally {
      rt.turnInFlight = false;
      const pending = rt.queue;
      rt.queue = [];
      if (pending.length > 0 && !this.halted) {
        rt.queue = pending;
        const next = takeNextQueued(rt.queue);
        if (next) this.enqueueSubmission(rootId, next);
      }
    }
  }

  private cardsLive(rt: SessionRuntime): boolean {
    return rt.cardsAvailable && rt.cardId !== null && rt.turn !== null;
  }

  private async initTurnCard(
    session: DirectSession,
    rt: SessionRuntime,
    busy: boolean,
    retryFromTurn: number | undefined,
    autoMeta?: AutoTurnMarker,
  ): Promise<void> {
    const fresh = this.deps.store.getDirectSession(session.root_id) ?? session;
    await rt.flushPromise?.catch(() => {});
    const prev = rt.turn;
    if (prev !== null && rt.toolPanels.length > rt.flushedTools) {
      const pending = rt.toolPanels.slice(rt.flushedTools);
      rt.flushedTools = rt.toolPanels.length;
      await this.replySafe(prev.rootId, truncate(toolTextLines(pending), 2000));
    }
    const state: TurnCardState = {
      rootId: session.root_id,
      sessionName: fresh.name ?? sessionName(fresh.path),
      sessionStatus: busy ? "queued" : fresh.status,
      turns: fresh.turns,
      totalTokens: fresh.total_tokens,
      contextTokens: rt.contextTokens,
      queued: rt.queue.length,
      turn: fresh.turns + 1,
      phase: "running",
      toolCalls: 0,
      segmentToolCalls: 0,
      durationSec: 0,
      turnTokens: 0,
      events: [],
      segment: 1,
    };
    if (retryFromTurn !== undefined) state.retryFromTurn = retryFromTurn;
    if (autoMeta !== undefined) state.autoContinue = autoMeta;
    rt.turn = state;
    rt.cardId = null;
    rt.turnUsedOnce = false;
    rt.turnStartedAt = 0;
    rt.flushedTools = 0;
    rt.toolPanels = [];
    rt.waitingApproval = false;
    rt.waitingSince = null;
    rt.fullDetail = [];
    rt.fullDetailBytes = 0;
    rt.fullDetailDropped = 0;
    rt.lastResult = null;
  }

  private async postTurnCard(session: DirectSession, rt: SessionRuntime): Promise<void> {
    if (!rt.turn) return;
    const detailed = this.deps.config().feishu.direct.verbosity === "detailed";
    const replyCard = this.deps.feishu.replyCardInThread;
    rt.cardsAvailable = true;
    rt.lastCardError = null;
    if (!detailed || !replyCard) {
      rt.cardsAvailable = false;
      return;
    }
    try {
      const created = await replyCard.call(
        this.deps.feishu,
        session.root_id,
        buildTurnCard(rt.turn),
      );
      rt.cardId = created.message_id;
      this.deps.store.updateDirectSession(session.root_id, { card_message_id: created.message_id });
      if (created.thread_id) {
        this.deps.store.updateDirectSession(session.root_id, { thread_id: created.thread_id });
      }
    } catch (e) {
      rt.cardsAvailable = false;
      rt.cardId = null;
      this.deps.logger.warn("direct card create failed; falling back to text", {
        root_id: session.root_id,
        error: toTaskingError(e).message,
      });
    }
  }

  private async startTurnCard(
    session: DirectSession,
    rt: SessionRuntime,
    busy: boolean,
    retryFromTurn: number | undefined,
    autoMeta?: AutoTurnMarker,
  ): Promise<void> {
    await this.initTurnCard(session, rt, busy, retryFromTurn, autoMeta);
    await this.postTurnCard(session, rt);
  }

  private async sealTurnCard(rt: SessionRuntime): Promise<void> {
    if (!rt.turn || rt.cardId === null) return;
    const updateCard = this.deps.feishu.updateCard;
    const cardId = rt.cardId;
    const turn = rt.turn;
    const sealed: TurnCardState = { ...rt.turn, sealed: true };
    const renderedTools = rt.toolPanels.length;
    rt.cardId = null;
    if (!updateCard) return;
    try {
      await updateCard.call(this.deps.feishu, cardId, buildTurnCard(sealed));
      if (rt.turn === turn) rt.flushedTools = Math.max(rt.flushedTools, renderedTools);
    } catch (e) {
      this.deps.logger.warn("direct card seal failed", {
        root_id: rt.turn.rootId,
        error: toTaskingError(e).message,
      });
    }
  }

  private scheduleFlush(rootId: string): void {
    const rt = this.runtimeFor(rootId);
    if (!rt.turn) return;
    if (rt.flushTimer) return;
    rt.flushTimer = setTimeout(() => {
      rt.flushTimer = null;
      this.flushTurnCardSafe(rootId);
    }, CARD_UPDATE_INTERVAL_MS);
    rt.flushTimer.unref?.();
  }

  private flushSoon(rootId: string): void {
    const rt = this.runtimeFor(rootId);
    if (rt.flushTimer) {
      clearTimeout(rt.flushTimer);
      rt.flushTimer = null;
    }
    this.flushTurnCardSafe(rootId);
  }

  private flushTurnCardSafe(rootId: string): void {
    void this.flushTurnCard(rootId).catch((e) =>
      this.deps.logger.debug("direct card flush failed", {
        root_id: rootId,
        error: toTaskingError(e).message,
      }),
    );
  }

  private async flushTurnCard(rootId: string, wait = false): Promise<void> {
    const rt = this.runtimeFor(rootId);
    if (rt.turn === null) return;
    if (rt.flushInFlight) {
      rt.flushQueued = true;
      if (!wait) return;
      for (let i = 0; i < 5 && rt.flushInFlight; i++) {
        await rt.flushPromise?.catch(() => {});
      }
      if (rt.turn === null) return;
    }
    rt.flushInFlight = true;
    const flight = this.flushTurnCardInner(rootId);
    rt.flushPromise = flight;
    try {
      await flight;
    } finally {
      rt.flushPromise = null;
      rt.flushInFlight = false;
      if (rt.flushQueued) {
        rt.flushQueued = false;
        this.flushSoon(rootId);
      }
    }
  }

  private async flushTurnCardInner(rootId: string): Promise<void> {
    const rt = this.runtimeFor(rootId);
    const turn = rt.turn;
    if (!turn) return;
    if (rt.flushTimer) {
      clearTimeout(rt.flushTimer);
      rt.flushTimer = null;
    }
    const fresh = this.deps.store.getDirectSession(rootId);
    if (fresh) {
      turn.sessionName = fresh.name ?? sessionName(fresh.path);
      turn.autoPosture = this.turnAutoPosture(fresh, rt);
      turn.agentOverride = fresh.agent_override;
      turn.waitingRemainingMs = rt.waitingApproval
        ? rt.waitingSince !== null
          ? Math.max(
              0,
              this.deps.config().opencode.permission_timeout_ms - (Date.now() - rt.waitingSince),
            )
          : null
        : undefined;
      if (rt.turnStartedAt > 0) {
        turn.sessionStatus = fresh.status;
        turn.turns = fresh.turns;
        turn.totalTokens = fresh.total_tokens;
        turn.contextTokens = rt.contextTokens;
      }
    }
    turn.queued = rt.queue.length;
    if (turn.phase === "running" && rt.turnStartedAt > 0) {
      turn.durationSec = Math.max(1, Math.round((Date.now() - rt.turnStartedAt) / 1000));
    }
    const updateCard = this.deps.feishu.updateCard;
    if (rt.cardsAvailable && rt.cardId !== null && updateCard) {
      turn.segmentToolCalls = countToolEvents(turn.events);
      let plannedCard: unknown | null = null;
      if (!cardFits(turn) && turn.events.length > 1) {
        const denseCard = buildTurnCard(turn);
        if (renderedCardFits(denseCard, turn)) {
          plannedCard = denseCard;
        } else {
          const split = await this.splitTurnCard(rt);
          if (split) {
            if (rt.cardsAvailable) return;
            await this.sendToolFallback(rootId, rt);
            return;
          }
        }
      }
      const renderedTools = rt.toolPanels.length;
      const renderedCard = plannedCard ?? buildTurnCard(turn);
      const applySuccess = (): void => {
        if (rt.turn === turn) rt.flushedTools = Math.max(rt.flushedTools, renderedTools);
      };
      try {
        await updateCard.call(this.deps.feishu, rt.cardId, renderedCard);
        rt.lastCardError = null;
        applySuccess();
        return;
      } catch (e) {
        this.deps.logger.warn("direct card update failed", {
          root_id: rootId,
          error: toTaskingError(e).message,
        });
        if (!isRetryableCardError(e)) {
          rt.cardsAvailable = false;
          rt.lastCardError = "permanent";
        } else {
          const base = this.deps.cardRetryDelayMs ?? CARD_RETRY_DELAY_MS;
          const jitter = base <= 0 ? 0 : Math.floor(Math.random() * CARD_RETRY_JITTER_MS);
          await sleepUnrefed(base + jitter);
          if (rt.turn === turn && rt.cardId !== null) {
            try {
              await updateCard.call(this.deps.feishu, rt.cardId, renderedCard);
              rt.lastCardError = null;
              applySuccess();
              return;
            } catch (retryError) {
              this.deps.logger.warn("direct card update retry failed; will retry on next flush", {
                root_id: rootId,
                error: toTaskingError(retryError).message,
              });
              rt.lastCardError = "retryable";
              return;
            }
          }
        }
      }
    }
    if (rt.turn !== turn) return;
    await this.sendToolFallback(rootId, rt);
  }

  private async sendToolFallback(rootId: string, rt: SessionRuntime): Promise<void> {
    if (this.deps.config().feishu.direct.verbosity !== "detailed") return;
    const pending = rt.toolPanels.slice(rt.flushedTools);
    rt.flushedTools = rt.toolPanels.length;
    if (pending.length === 0) return;
    await this.replySafe(rootId, truncate(toolTextLines(pending), 2000));
  }

  private async splitTurnCard(rt: SessionRuntime): Promise<boolean> {
    const turn = rt.turn;
    const updateCard = this.deps.feishu.updateCard;
    if (!turn || rt.cardId === null || !updateCard) return false;
    const all = turn.events;
    const suffixStart = findFullSuffixStart(turn);
    if (suffixStart <= 0 || suffixStart >= all.length) return false;
    const prefix = all.slice(0, suffixStart);
    const suffix = all.slice(suffixStart);
    turn.segmented = true;

    let lo = 1;
    let hi = prefix.length;
    let capacity = 1;
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const candidateState: TurnCardState = { ...turn, events: prefix.slice(0, mid) };
      if (renderedCardFits(buildTurnCard(candidateState), candidateState)) {
        capacity = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    const chunkCount = Math.max(1, Math.ceil(prefix.length / capacity));
    const chunkSize = Math.ceil(prefix.length / chunkCount);
    const chunks: TurnCardEvent[][] = [];
    for (let i = 0; i < prefix.length; i += chunkSize) {
      chunks.push(prefix.slice(i, i + chunkSize));
    }
    if (chunks.length === 0) return false;

    const first = chunks[0] ?? [];
    const oldCardId = rt.cardId;
    const oldView: TurnCardState = {
      ...turn,
      events: first,
      segmentToolCalls: countToolEvents(first),
      sealed: true,
      continued: true,
    };
    let renderedTools = 0;
    try {
      await updateCard.call(this.deps.feishu, oldCardId, buildTurnCard(oldView));
    } catch (e) {
      this.deps.logger.warn("direct segment seal failed", {
        root_id: turn.rootId,
        error: toTaskingError(e).message,
      });
    }
    renderedTools += countToolEvents(first);
    rt.cardId = null;

    let lastSegment = turn.segment ?? 1;
    let active = first;
    for (let i = 1; i < chunks.length; i++) {
      const chunk = chunks[i] ?? [];
      const segment = lastSegment + 1;
      const messageId = await this.replySegmentCard(turn, chunk, segment, true);
      if (messageId === null) {
        rt.cardsAvailable = false;
        break;
      }
      rt.cardId = messageId;
      lastSegment = segment;
      active = chunk;
      renderedTools += countToolEvents(chunk);
    }
    if (rt.cardsAvailable) {
      const segment = lastSegment + 1;
      const messageId = await this.replySegmentCard(turn, suffix, segment, false);
      if (messageId === null) {
        rt.cardsAvailable = false;
      } else {
        rt.cardId = messageId;
        lastSegment = segment;
        active = suffix;
        renderedTools += countToolEvents(suffix);
      }
    }
    turn.events = active;
    turn.segment = lastSegment;
    turn.segmentToolCalls = countToolEvents(active);
    rt.flushedTools = Math.max(rt.flushedTools, renderedTools);
    return true;
  }

  private async replySegmentCard(
    turn: TurnCardState,
    events: TurnCardEvent[],
    segment: number,
    history: boolean,
  ): Promise<string | null> {
    const replyCard = this.deps.feishu.replyCardInThread;
    if (!replyCard) return null;
    try {
      const created = await replyCard.call(
        this.deps.feishu,
        turn.rootId,
        buildTurnCard({
          ...turn,
          events,
          segment,
          segmentToolCalls: countToolEvents(events),
          ...(history ? { sealed: true, continued: true } : {}),
        }),
      );
      this.deps.store.updateDirectSession(turn.rootId, { card_message_id: created.message_id });
      if (created.thread_id) {
        this.deps.store.updateDirectSession(turn.rootId, { thread_id: created.thread_id });
      }
      return created.message_id;
    } catch (e) {
      this.deps.logger.warn("direct segment card create failed; falling back to text", {
        root_id: turn.rootId,
        error: toTaskingError(e).message,
      });
      return null;
    }
  }

  private accumulateTool(rt: SessionRuntime, evt: TurnDriverEvent): void {
    const panel: TurnCardToolEvent = { tool: evt.tool ?? "tool" };
    if (evt.title !== undefined) panel.title = evt.title;
    if (evt.status !== undefined) panel.status = evt.status;
    if (evt.exit !== undefined) panel.exit = evt.exit;
    if (evt.durationMs !== undefined) panel.durationMs = evt.durationMs;
    if (evt.input !== undefined) panel.input = evt.input;
    if (evt.output !== undefined) panel.output = evt.output;
    if (evt.error !== undefined) panel.error = evt.error;
    if (evt.truncated !== undefined) panel.truncated = evt.truncated;
    rt.fullDetail.push(panel);
    rt.fullDetailBytes += fullDetailBytes(panel);
    while (rt.fullDetailBytes > FULL_DETAIL_MAX_BYTES && rt.fullDetail.length > 1) {
      const dropped = rt.fullDetail.shift();
      if (dropped) rt.fullDetailBytes -= fullDetailBytes(dropped);
      rt.fullDetailDropped++;
    }
    rt.toolPanels.push(panel);
    rt.turn?.events.push({ kind: "tool", tool: panel });
  }

  private async sendCompletion(
    session: DirectSession,
    delivery: { answer: string; body: string; statsLine: string; note: string },
  ): Promise<void> {
    const verbosity = this.deps.config().feishu.direct.verbosity;
    const replyCard = this.deps.feishu.replyCardInThread;
    if (verbosity !== "detailed" || !replyCard) {
      await this.replySafe(session.root_id, delivery.body);
      return;
    }
    const card = buildCompletionCard({
      answer: delivery.answer,
      statsLine: delivery.statsLine,
      note: delivery.note,
    });
    if (cardPayloadBytes(card) <= CARD_BUDGET_BYTES) {
      try {
        await replyCard.call(this.deps.feishu, session.root_id, card);
        return;
      } catch (e) {
        this.deps.logger.warn("direct completion card failed; falling back to text", {
          root_id: session.root_id,
          error: toTaskingError(e).message,
        });
      }
    }
    const markdown = `${delivery.answer}\n\n${[delivery.statsLine, delivery.note]
      .filter((part) => part !== "")
      .join("\n")}`.trim();
    if (markdown.length <= MAX_MESSAGE_CHARS) {
      await this.replySafe(session.root_id, markdown);
      return;
    }
    await this.deliverLongContent(
      session.root_id,
      markdown,
      `direct-answer-${session.turns}.md`,
      "回答过长，无法作为消息发送；请在 TUI 活动视图查看该会话的完整回答。",
      "（回答过长，文件上传不可用，已改为文本投递；完整内容亦可在 TUI 活动视图查看）",
    );
  }

  private async deliverLongContent(
    rootId: string,
    markdown: string,
    fileName: string,
    oversizeNote: string,
    unavailableNote: string,
  ): Promise<void> {
    const bytes = Buffer.from(markdown, "utf8");
    const upload = this.deps.feishu.uploadFile;
    const sendFile = this.deps.feishu.sendFileMessage;
    if (!upload || !sendFile) {
      this.deps.logger.warn("direct file upload unavailable; sending text", { root_id: rootId });
    }
    if (upload && sendFile) {
      try {
        const key = await upload.call(this.deps.feishu, bytes, fileName);
        if (key !== "") {
          await sendFile.call(this.deps.feishu, rootId, key);
          return;
        }
      } catch (e) {
        this.deps.logger.warn("direct file delivery failed; falling back to text", {
          root_id: rootId,
          error: toTaskingError(e).message,
        });
      }
    }
    if (bytes.length > FULL_TEXT_LIMIT_BYTES) {
      await this.replySafe(rootId, oversizeNote);
      return;
    }
    await this.replySafe(rootId, `${markdown}\n\n${unavailableNote}`);
  }

  private async sendFullDetail(session: DirectSession, rt: SessionRuntime): Promise<void> {
    if (rt.fullDetail.length === 0) {
      await this.replySafe(
        session.root_id,
        "该轮没有可导出的完整明细（可能因 daemon 重启，明细已不在内存中）。",
      );
      return;
    }
    const markdown = renderFullDetail(session, rt.turn, rt.fullDetail, rt.fullDetailDropped);
    await this.deliverLongContent(
      session.root_id,
      markdown,
      fullDetailFileName(rt.turn?.turn ?? 0),
      "完整输出过大，无法作为消息发送；请在 TUI 活动视图查看该会话的完整明细。",
      "（文件上传不可用，已改为文本投递；完整明细亦可在 TUI 活动视图查看）",
    );
  }

  private async sendResultFile(session: DirectSession, rt: SessionRuntime): Promise<void> {
    const result = rt.lastResult;
    if (result === null || result.answer.trim() === "") {
      await this.replySafe(
        session.root_id,
        "该轮没有可导出的结果文件（可能因 daemon 重启，结果已不在内存中）。",
      );
      return;
    }
    const markdown = renderResultFile(session, result);
    await this.deliverLongContent(
      session.root_id,
      markdown,
      resultFileName(result.turn),
      "结果文件过大，无法作为消息发送；请在 TUI 活动视图查看该会话的完整回答。",
      "（文件上传不可用，已改为文本投递；完整回答亦可在 TUI 活动视图查看）",
    );
  }

  private async sendExport(
    session: DirectSession,
    rt: SessionRuntime,
    kind: ExportKind,
  ): Promise<void> {
    if (kind === "result") {
      await this.sendResultFile(session, rt);
      return;
    }
    if (kind === "full") {
      await this.sendFullDetail(session, rt);
      return;
    }
    const result = rt.lastResult;
    const hasFull = rt.fullDetail.length > 0;
    if (result === null && !hasFull) {
      await this.replySafe(
        session.root_id,
        "该轮没有可导出的内容（可能因 daemon 重启，明细已不在内存中）。",
      );
      return;
    }
    const markdown = renderCombinedExport(
      session,
      result,
      rt.turn,
      rt.fullDetail,
      rt.fullDetailDropped,
    );
    await this.deliverLongContent(
      session.root_id,
      markdown,
      exportFileName(rt.turn?.turn ?? result?.turn ?? 0),
      "导出文件过大，无法作为消息发送；请在 TUI 活动视图查看该会话的完整内容。",
      "（文件上传不可用，已改为文本投递；完整内容亦可在 TUI 活动视图查看）",
    );
  }

  private exportCard(rootId: string, rt: SessionRuntime): unknown {
    const turn = rt.turn?.turn ?? rt.lastResult?.turn ?? 0;
    const hasResult = rt.lastResult !== null && rt.lastResult.answer.trim() !== "";
    const hasFull = rt.fullDetail.length > 0;
    const buttons: InfoCardButton[] = [];
    if (hasResult) {
      buttons.push({ label: "📄 结果", action: "export_result", value: { turn }, type: "primary" });
    }
    if (hasFull) {
      buttons.push({ label: "🔧 工具明细", action: "export_full", value: { turn } });
    }
    if (hasResult && hasFull) {
      buttons.push({ label: "📦 两者合并", action: "export_both", value: { turn } });
    }
    buttons.push({ label: "✖ 取消", action: "export_cancel", value: { turn } });
    return buildInfoCard({
      title: "📄 导出",
      rootId,
      lines: ["选择要导出的内容。"],
      buttons,
    });
  }

  private exportDoneCard(rootId: string, text: string): unknown {
    return buildInfoCard({ title: "📄 导出", rootId, lines: [text] });
  }

  private async stampExportCard(messageId: string, kind: ExportKind): Promise<void> {
    const updateCard = this.deps.feishu.updateCard;
    if (!updateCard || messageId === "") return;
    const text =
      kind === "result"
        ? "已发送结果文件"
        : kind === "full"
          ? "已发送工具明细文件"
          : "已发送结果与工具明细文件";
    try {
      await updateCard.call(this.deps.feishu, messageId, this.exportDoneCard("", text));
    } catch (e) {
      this.deps.logger.debug("direct export card stamp failed", {
        error: toTaskingError(e).message,
      });
    }
  }

  private async finalizeTurnCard(
    rootId: string,
    phase: TurnCardPhase,
    stats: TurnStats,
    durationSec: number,
    dropFinalText = false,
  ): Promise<void> {
    const rt = this.runtimeFor(rootId);
    if (!rt.turn) return;
    rt.turn.toolCalls = stats.toolCalls;
    rt.turn.turnTokens = stats.totalTokens;
    if (dropFinalText) {
      const lastText = rt.turn.events.findLastIndex((event) => event.kind === "text");
      if (lastText >= 0) rt.turn.events.splice(lastText, 1);
    }
    await this.finalizeCardPhase(rootId, phase, durationSec);
  }

  private beginInterrupt(session: DirectSession, rt: SessionRuntime): number {
    const queued = rt.queue.length;
    rt.queue = [];
    rt.stopRequested = true;
    rt.abort?.abort();
    this.deps.store.markDirectSessionStatus(session.root_id, "idle");
    return queued;
  }

  private async announceInterrupt(
    rootId: string,
    queued: number,
    operator?: string,
  ): Promise<void> {
    const who = operator ? translate(`（操作人：${operator}）`) : "";
    await this.replySafe(
      rootId,
      queued > 0
        ? `🛑 已中断当前任务${who}，并清空 ${queued} 条排队消息。可直接回复重新继续。`
        : `🛑 已中断当前任务${who}。可直接回复重新继续。`,
    );
  }

  private async sealCurrentCard(rootId: string): Promise<void> {
    const rt = this.runtimeFor(rootId);
    if (!rt.turn) return;
    rt.turn.sealed = true;
    await this.flushTurnCard(rootId);
  }

  private stopHeartbeat(rt: SessionRuntime): void {
    if (rt.heartbeatTimer) {
      clearInterval(rt.heartbeatTimer);
      rt.heartbeatTimer = null;
    }
  }

  private async finalizeCardPhase(
    rootId: string,
    phase: TurnCardPhase,
    durationSec?: number,
  ): Promise<void> {
    const rt = this.runtimeFor(rootId);
    if (!rt.turn) return;
    rt.turn.phase = phase;
    if (durationSec !== undefined) rt.turn.durationSec = durationSec;
    await this.flushTurnCard(rootId, true);
    if (phase === "running" || rt.cardId === null) return;
    const base = this.deps.cardRetryDelayMs ?? CARD_RETRY_DELAY_MS;
    for (let attempt = 0; attempt < 2 && rt.lastCardError === "retryable"; attempt++) {
      await sleepUnrefed(base * (attempt + 1));
      rt.cardsAvailable = true;
      rt.lastCardError = null;
      await this.flushTurnCard(rootId, true);
    }
    if (rt.lastCardError !== null) {
      await this.replySafe(rootId, translate("本轮已结束（卡片更新失败）"));
    }
  }

  private async acquireSlot(): Promise<void> {
    const max = this.deps.config().feishu.direct.max_concurrent;
    if (this.activeTurns < max) {
      this.activeTurns++;
      return;
    }
    await new Promise<void>((resolve) => this.waiters.push(resolve));
  }

  private releaseSlot(): void {
    const next = this.waiters.shift();
    if (next) {
      next();
      return;
    }
    this.activeTurns = Math.max(0, this.activeTurns - 1);
  }

  private async executeTurn(
    session: DirectSession,
    submission: QueuedTurn,
    rt: SessionRuntime,
    auto = false,
    deferredCard = false,
  ): Promise<AutoTurnMetrics> {
    const prompt = submission.kind === "prompt" ? submission.text : "";
    const config = this.deps.config();
    const sessionId = session.session_id;
    const isFirstTurn = sessionId === null;
    const autoApprove = this.resolveTurnAutoApprove(session, rt);
    const effectiveAgent = session.agent_override ?? config.opencode.agent;
    const effectiveModel = session.model_override ?? config.opencode.model;
    const switchAgent = effectiveAgent !== rt.appliedAgent;
    const switchModel = effectiveModel !== rt.appliedModel;
    this.deps.logger.info("direct turn starting", {
      root_id: session.root_id,
      dir: session.path,
      agent: effectiveAgent,
      model: effectiveModel ?? null,
      auto_approve: autoApprove,
      continuation: !isFirstTurn,
      session_id: sessionId ?? undefined,
      switch_agent: switchAgent,
      switch_model: switchModel,
      poll_interval_ms: config.opencode.poll_interval_ms,
      max_concurrent_turns_per_dir: this.dirConcurrencyLimit(),
      tasking_version: readTaskingVersion(),
      command: describeApiCommand({
        command: config.opencode.command,
        operation: submission.kind === "command" ? "session.command" : "session.prompt",
        serverUrl: config.opencode.server_url,
      }),
      submission_kind: submission.kind,
      command_name: submission.kind === "command" ? submission.name : undefined,
      message:
        submission.kind === "command"
          ? truncate(`/${submission.name} ${submission.text}`.trim(), 60)
          : truncate(prompt, 60),
    });
    this.deps.store.updateDirectSession(session.root_id, { status: "running" });
    if (!auto) {
      if (submission.kind === "command") {
        this.deps.store.updateDirectSession(session.root_id, {
          last_command: { name: submission.name, text: submission.text },
          last_prompt: null,
        });
      } else {
        this.deps.store.updateDirectSession(session.root_id, {
          last_prompt: submission.text,
          last_command: null,
        });
      }
    }
    rt.stopRequested = false;

    rt.turnStartedAt = Date.now();
    const startedAt = rt.turnStartedAt;
    this.stopHeartbeat(rt);
    rt.heartbeatTimer = setInterval(() => {
      this.flushTurnCardSafe(session.root_id);
    }, CARD_HEARTBEAT_MS);
    rt.heartbeatTimer.unref?.();
    const turnNo = session.turns + 1;
    this.deps.store.addDirectSessionUsage(
      session.root_id,
      { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
      1,
    );
    const stats: TurnStats = {
      toolCalls: 0,
      fileMutations: 0,
      permissionRejections: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      textChars: 0,
      lastText: "",
    };
    const buildOutcome = (
      status: AutoTurnMetrics["status"],
      error: string | null,
    ): AutoTurnMetrics => ({
      status,
      error,
      toolCalls: stats.toolCalls,
      fileMutations: stats.fileMutations,
      outputTokens: stats.outputTokens,
      textChars: stats.textChars,
      lastText: stats.lastText,
      durationMs: Date.now() - startedAt,
    });
    const abort = new AbortController();
    rt.abort = abort;

    const onEvent = (evt: TurnDriverEvent): void => {
      if (evt.type === "tool_use") {
        stats.toolCalls++;
        if (isFileMutationTool(evt.tool)) stats.fileMutations++;
        if (
          evt.status === "error" &&
          typeof evt.error === "string" &&
          /permission/i.test(evt.error)
        ) {
          stats.permissionRejections++;
        }
        this.accumulateTool(rt, evt);
        if (rt.turn) rt.turn.toolCalls = stats.toolCalls;
        const panel = rt.fullDetail[rt.fullDetail.length - 1];
        if (panel !== undefined && isFailed(panel)) this.flushSoon(session.root_id);
        else this.scheduleFlush(session.root_id);
      }
      if (evt.type === "text" && typeof evt.text === "string" && evt.text.trim() !== "") {
        stats.lastText = evt.text;
        stats.textChars += evt.text.length;
        rt.turn?.events.push({ kind: "text", text: evt.text });
        this.scheduleFlush(session.root_id);
      }
      if (this.deps.activity) {
        const activity: ActivityEvent = { ts: Date.now(), turn: turnNo, type: evt.type };
        if (evt.text !== undefined) activity.text = evt.text;
        if (evt.tool !== undefined) activity.tool = evt.tool;
        if (evt.usage !== undefined) {
          activity.tokens = {
            input: evt.usage.input_tokens,
            output: evt.usage.output_tokens,
            total: evt.usage.total_tokens,
          };
        }
        if (evt.title !== undefined) activity.title = evt.title;
        if (evt.input !== undefined) activity.input = evt.input;
        if (evt.output !== undefined) activity.output = evt.output;
        if (evt.error !== undefined) activity.error = evt.error;
        if (evt.exit !== undefined) activity.exit = evt.exit;
        if (evt.status !== undefined) activity.status = evt.status;
        if (evt.durationMs !== undefined) activity.durationMs = evt.durationMs;
        if (evt.truncated !== undefined) activity.truncated = evt.truncated;
        this.deps.activity(`direct:${session.root_id}`, activity);
      }
    };

    const turnDriver =
      this.deps.turnDriver ?? defaultDriverFor(this.deps.apiExec ?? defaultApiExec());
    let result: Awaited<ReturnType<DirectTurnDriver>>;
    try {
      result = await turnDriver({
        command: config.opencode.command,
        serverUrl: config.opencode.server_url,
        directory: session.path,
        prompt,
        ...(submission.kind === "command"
          ? { commandRequest: { name: submission.name, text: submission.text } }
          : {}),
        ...(deferredCard
          ? {
              onSubmitted: async () => {
                await this.postTurnCard(session, rt);
              },
            }
          : {}),
        sessionId,
        autoApprove,
        postureOpen: rt.postureOpen,
        agent: effectiveAgent,
        model: effectiveModel,
        variant: config.opencode.variant,
        switchAgent,
        switchModel,
        pollIntervalMs: config.opencode.poll_interval_ms,
        permissionTimeoutMs: config.opencode.permission_timeout_ms,
        turnTimeoutMs: config.opencode.turn_timeout_ms,
        inactivityTimeoutMs: config.opencode.inactivity_timeout_ms,
        sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
        onEvent,
        seenMessages: rt.seenMessages,
        onPendingPermissions: (pending) => this.handlePendingPermissions(session.root_id, pending),
        onPermissionReply: (requestID) => this.approvals.markExpired(requestID),
        onWaitingForApproval: (waiting) => {
          rt.waitingApproval = waiting;
          rt.waitingSince = waiting ? Date.now() : null;
        },
        onContextTokens: (tokens) => {
          if (tokens > 0 && tokens !== rt.contextTokens) {
            rt.contextTokens = tokens;
            this.scheduleFlush(session.root_id);
          }
        },
        onAnchorLost: () => {
          this.deps.logger.warn(
            "direct turn anchor lost; settling by session idle / baseline output",
            {
              root_id: session.root_id,
              session_id: sessionId ?? undefined,
            },
          );
        },
        signal: abort.signal,
      });
    } catch (e) {
      const message = toTaskingError(e).message;
      rt.abort = null;
      this.deps.store.markDirectSessionStatus(session.root_id, "idle");
      if (submission.kind === "command") {
        this.deps.logger.error("direct command submit failed", {
          root_id: session.root_id,
          command: submission.name,
          error: message,
        });
        await this.replySafe(session.root_id, commandSubmitFailureText(submission.name, e));
        return buildOutcome("failed", message);
      }
      rt.queue = [];
      this.deps.logger.error("direct turn spawn failed", {
        root_id: session.root_id,
        error: message,
      });
      await this.finalizeTurnCard(session.root_id, "failed", stats, 0);
      await this.replySafe(session.root_id, `⚠️ 本轮未能启动（${message}）。请重发消息重试。`);
      return buildOutcome("failed", message);
    } finally {
      rt.abort = null;
      this.stopHeartbeat(rt);
      rt.waitingApproval = false;
      rt.waitingSince = null;
    }

    const durationSec = Math.max(1, Math.round((Date.now() - startedAt) / 1000));
    const fresh = this.deps.store.getDirectSession(session.root_id);
    if (!fresh || fresh.status === "done" || fresh.status === "expired") {
      return buildOutcome("interrupted", "session ended");
    }
    rt.postureOpen = result.postureOpened;
    if (result.contextTokens !== undefined && result.contextTokens > 0) {
      rt.contextTokens = result.contextTokens;
    }
    if (isFirstTurn || result.agentSwitched !== false) {
      rt.appliedAgent = effectiveAgent;
    }
    if (isFirstTurn || result.modelSwitched !== false) {
      rt.appliedModel = effectiveModel;
    }
    if (submission.kind === "command") {
      if (result.agent !== undefined) rt.appliedAgent = result.agent;
      if (result.model !== undefined) rt.appliedModel = formatResolvedModel(result.model);
    }
    const resolvedModelKey = result.model ? formatResolvedModel(result.model) : null;
    if (resolvedModelKey !== null) {
      if (
        rt.lastResolvedModelSession === result.sessionId &&
        rt.lastResolvedModel !== undefined &&
        rt.lastResolvedModel !== resolvedModelKey
      ) {
        this.deps.logger.warn(modelDriftMessage(rt.lastResolvedModel, resolvedModelKey), {
          root_id: session.root_id,
          session_id: result.sessionId,
        });
      }
      rt.lastResolvedModel = resolvedModelKey;
      rt.lastResolvedModelSession = result.sessionId;
    }
    this.deps.logger.info("direct turn finished", {
      root_id: session.root_id,
      status: result.status,
      resolved_model: resolvedModelKey,
      error: result.error,
      duration_ms: Date.now() - startedAt,
      tools: stats.toolCalls,
      auto_continue: auto,
      settled_by: result.settledBy ?? null,
      anchor_seen: result.anchorSeen ?? null,
      prompt_message_id: result.promptMessageId ?? null,
    });

    const usage = result.usage;
    if (usage) {
      stats.inputTokens = usage.input_tokens;
      stats.outputTokens = usage.output_tokens;
      stats.totalTokens = usage.total_tokens;
      this.aggregate.inputTokens += usage.input_tokens;
      this.aggregate.outputTokens += usage.output_tokens;
      this.aggregate.totalTokens += usage.total_tokens;
      this.deps.store.addDirectSessionUsage(session.root_id, usage, 0);
    }
    if (result.sessionId) {
      this.deps.store.updateDirectSession(session.root_id, { session_id: result.sessionId });
    }
    this.approvals.cancelAll(result.sessionId);

    if (result.status === "interrupted" || rt.stopRequested) {
      this.deps.store.markDirectSessionStatus(session.root_id, "idle");
      await this.finalizeTurnCard(session.root_id, "interrupted", stats, durationSec);
      return buildOutcome("interrupted", result.error ?? "interrupted");
    }
    if (result.status === "timed_out") {
      const reason = result.error?.includes("inactivity_timeout")
        ? translate("无输出超时")
        : result.error?.includes("permission_timeout")
          ? translate("审批超时")
          : translate("整体超时");
      this.deps.store.markDirectSessionStatus(session.root_id, "idle");
      await this.finalizeTurnCard(session.root_id, "failed", stats, durationSec);
      await this.replySafe(
        session.root_id,
        `⚠️ 本轮${reason}被中止（${durationSec}s）。可用更小的任务描述重试。`,
      );
      return buildOutcome("timed_out", result.error ?? "turn_timeout");
    }
    if (result.status === "failed" || result.status === "error") {
      this.deps.store.markDirectSessionStatus(session.root_id, "idle");
      await this.finalizeTurnCard(session.root_id, "failed", stats, durationSec, true);
      await this.replySafe(
        session.root_id,
        `⚠️ 本轮未完成（${result.error ?? result.status}，${durationSec}s）。${stats.lastText ? `\n\n${truncate(stats.lastText)}` : ""}`.trim(),
      );
      return buildOutcome("failed", result.error ?? result.status);
    }

    this.deps.store.markDirectSessionStatus(session.root_id, "idle");
    const verbosity = config.feishu.direct.verbosity;
    const statsLine =
      verbosity === "quiet"
        ? ""
        : `\n\n⏱ ${durationSec}s · 🔧 ${stats.toolCalls} · ≈${formatTokens(stats.totalTokens)} tokens`;
    const rejectionNote =
      stats.permissionRejections > 0
        ? translate(
            `\n⚠️ ${stats.permissionRejections} 个操作被权限拒绝（可在项目 .opencode 配置放行，或对该项目开 auto_approve）`,
          )
        : "";
    const answer = stats.lastText ? stats.lastText : translate("（本轮无文本回复）");
    const body = stats.lastText
      ? `${truncate(stats.lastText)}${statsLine}${rejectionNote}`
      : `（本轮无文本回复）${statsLine}${rejectionNote}`;
    rt.lastResult = {
      turn: rt.turn?.turn ?? session.turns,
      answer,
      statsLine: statsLine.trim(),
      note: rejectionNote.trim(),
      durationSec,
    };
    await this.finalizeTurnCard(session.root_id, "completed", stats, durationSec, true);
    await this.sendCompletion(session, {
      answer,
      body,
      statsLine: statsLine.trim(),
      note: rejectionNote.trim(),
    });
    return buildOutcome("succeeded", null);
  }

  private dirConcurrencyLimit(): number {
    return Math.max(1, Math.floor(this.deps.config().feishu.direct.max_concurrent_turns_per_dir));
  }

  private dirActiveFor(dir: string): number {
    return this.dirSlots.get(dir)?.active ?? 0;
  }

  private ensureDirSlot(dir: string): DirSlot {
    let s = this.dirSlots.get(dir);
    if (!s) {
      s = { active: 0, waiters: [] };
      this.dirSlots.set(dir, s);
    }
    return s;
  }

  private async acquireDir(dir: string): Promise<void> {
    const s = this.ensureDirSlot(dir);
    if (s.active < this.dirConcurrencyLimit()) {
      s.active++;
      return;
    }
    await new Promise<void>((resolve) => s.waiters.push(resolve));
  }

  private releaseDir(dir: string): void {
    const s = this.ensureDirSlot(dir);
    const limit = this.dirConcurrencyLimit();
    if (s.waiters.length > 0 && s.active > 0 && s.active <= limit) {
      s.waiters.shift()?.();
      return;
    }
    s.active = Math.max(0, s.active - 1);
    if (s.active === 0 && s.waiters.length === 0) this.dirSlots.delete(dir);
  }

  private async composePromptWithAttachments(
    session: DirectSession,
    m: FeishuPolledMessage,
    text: string,
  ): Promise<string | null> {
    const attachments = m.attachments ?? [];
    if (attachments.length === 0) return text;
    const download = this.deps.feishu.downloadMessageResource;
    const lines: string[] = [];
    for (const [index, attachment] of attachments.entries()) {
      if (!download) {
        lines.push(`[附件不可用] ${attachment.name}（当前未接下载能力）`);
        continue;
      }
      try {
        const resource = await download.call(
          this.deps.feishu,
          m.message_id,
          attachment.key,
          attachment.kind,
        );
        if (resource.data.byteLength > MAX_ATTACHMENT_BYTES) {
          await this.replySafe(
            session.root_id,
            `⚠️ 附件 ${attachment.name} 超过 20MB，已跳过；可放到工作目录后把路径发给我。`,
          );
          continue;
        }
        lines.push(
          `[附件] ${this.writeInboxFile(session.root_id, m.message_id, index, attachment, resource.data, resource.contentType)}`,
        );
      } catch (e) {
        await this.replySafe(
          session.root_id,
          `⚠️ 附件 ${attachment.name} 下载失败：${toTaskingError(e).message}`,
        );
      }
    }
    if (lines.length === 0) return text === "" ? null : text;
    const head = text === "" ? "（用户发来附件，请读取下列文件后回答）" : text;
    return `${head}\n${lines.join("\n")}`;
  }

  private writeInboxFile(
    rootId: string,
    messageId: string,
    index: number,
    attachment: FeishuAttachment,
    data: Uint8Array,
    contentType: string | null,
  ): string {
    const dir = join(this.deps.config().workspace.root, "direct-inbox", rootId);
    mkdirSync(dir, { recursive: true });
    const named = extname(attachment.name) !== "" ? attachment.name : "";
    const ext = named === "" ? extensionFor(contentType, attachment.kind) : extname(named);
    const safe = named === "" ? "" : `-${basename(named).replace(/[^A-Za-z0-9._-]/g, "_")}`;
    const file = join(dir, `${messageId}-${index}${safe === "" ? ext : safe}`);
    writeFileSync(file, Buffer.from(data));
    return file;
  }

  private async executeCollect(session: DirectSession): Promise<void> {
    const rt = this.runtimeFor(session.root_id);
    if (rt.collect === null) {
      rt.collect = [];
      this.armCollectTimer(session.root_id);
    }
    await this.replyInfoCard(
      session,
      this.collectCard(rt, session.root_id),
      "📥 已进入多消息收集模式：接下来的消息（含图片/文件）都会先收集，不立即执行。发完用 /send 合并提交为一轮；/cancel 丢弃；10 分钟无新消息会自动提交。",
    );
  }

  private async executeSend(session: DirectSession): Promise<void> {
    const rt = this.runtimeFor(session.root_id);
    const buffered = rt.collect;
    if (buffered === null) {
      await this.replyInfoCard(
        session,
        this.collectCard(rt, session.root_id),
        "当前不在收集模式。用 /collect 开始收集多条消息。",
      );
      return;
    }
    this.clearCollect(session.root_id);
    if (buffered.length === 0) {
      await this.replySafe(session.root_id, "收集模式已关闭：没有待提交内容。");
      return;
    }
    await this.replySafe(session.root_id, `🚀 已提交 ${buffered.length} 条，合并为一轮执行。`);
    this.enqueueTurn(session.root_id, buffered.join("\n---\n"));
  }

  private async executeCancel(session: DirectSession): Promise<void> {
    const rt = this.runtimeFor(session.root_id);
    const dropped = rt.collect;
    if (dropped === null) {
      await this.replyInfoCard(
        session,
        this.collectCard(rt, session.root_id),
        "当前不在收集模式。",
      );
      return;
    }
    this.clearCollect(session.root_id);
    await this.replySafe(
      session.root_id,
      dropped.length === 0
        ? "已退出收集模式。"
        : `🗑 已退出收集模式，丢弃 ${dropped.length} 条未提交消息。`,
    );
  }

  private armCollectTimer(rootId: string): void {
    const rt = this.runtimeFor(rootId);
    if (rt.collectTimer) clearTimeout(rt.collectTimer);
    rt.collectTimer = setTimeout(() => {
      rt.collectTimer = null;
      void this.flushCollectOnTimeout(rootId);
    }, COLLECT_IDLE_TIMEOUT_MS);
    rt.collectTimer.unref?.();
  }

  private clearCollect(rootId: string): void {
    const rt = this.runtimeFor(rootId);
    rt.collect = null;
    if (rt.collectTimer) {
      clearTimeout(rt.collectTimer);
      rt.collectTimer = null;
    }
  }

  private async flushCollectOnTimeout(rootId: string): Promise<void> {
    const rt = this.runtimeFor(rootId);
    if (rt.collect === null) return;
    const buffered = rt.collect;
    this.clearCollect(rootId);
    if (buffered.length === 0) return;
    await this.replySafe(rootId, `⏰ 收集超时，已自动提交 ${buffered.length} 条为一轮。`);
    this.enqueueTurn(rootId, buffered.join("\n---\n"));
  }

  private async executeName(session: DirectSession, text: string): Promise<void> {
    const name = text.slice("/name".length).trim().replace(/\s+/g, " ");
    if (name === "") {
      await this.replySafe(
        session.root_id,
        `当前会话名：${session.name ?? translate("（未设置）")}\n用法：/name <文本>（同时用于卡片头部与 TUI 区块）`,
      );
      return;
    }
    const trimmed = name.slice(0, 80);
    this.deps.store.updateDirectSession(session.root_id, { name: trimmed });
    await this.replySafe(session.root_id, `已将会话名改为「${trimmed}」。`);
  }

  private lastSubmissionOf(session: DirectSession): QueuedTurn | null {
    const command: DirectLastCommand | null = session.last_command;
    if (command !== null) return { kind: "command", name: command.name, text: command.text };
    if (session.last_prompt !== null) return { kind: "prompt", text: session.last_prompt };
    return null;
  }

  private apiBase(): SessionOpBase {
    const config = this.deps.config();
    return {
      command: config.opencode.command,
      serverUrl: config.opencode.server_url,
    };
  }

  private execFn(): ApiExecFn {
    return this.deps.apiExec ?? defaultApiExec();
  }

  private async requireExistingSession(session: DirectSession): Promise<boolean> {
    if (session.session_id !== null) return true;
    await this.replySafe(
      session.root_id,
      "⚠️ 当前还没有 opencode 会话，请先发送一条消息创建会话后再使用命令。",
    );
    return false;
  }

  private async executeCmd(
    session: DirectSession,
    parsed: ParsedCmd,
    messageId: string,
  ): Promise<void> {
    if (parsed.kind === "list") {
      await this.replyCmdList(session);
      return;
    }
    if (parsed.name === "compact") {
      await this.executeCompact(session, parsed.args, messageId);
      return;
    }
    if (!(await this.requireExistingSession(session))) return;
    this.enqueueCommand(session.root_id, parsed.name, parsed.args);
  }

  private async replyCmdList(session: DirectSession): Promise<void> {
    let commands: Array<{ name: string; description?: string }>;
    try {
      commands = await listCommands(this.execFn(), this.apiBase(), session.path);
      if (commands.length === 0) {
        this.deps.logger.warn("direct command list empty; retrying once", {
          root_id: session.root_id,
          dir: session.path,
        });
        await new Promise<void>((resolve) => setTimeout(resolve, 200));
        commands = await listCommands(this.execFn(), this.apiBase(), session.path);
      }
    } catch (e) {
      const info = apiFailureInfo(e);
      const detail = info?.apiMessage ?? toTaskingError(e).message;
      this.deps.logger.warn("direct command list failed", {
        root_id: session.root_id,
        error: detail,
      });
      await this.replySafe(session.root_id, `⚠️ 无法获取 opencode 命令列表：${detail}`);
      return;
    }
    const lines = [`目录：\`${session.path}\``, ""];
    if (commands.length === 0) {
      lines.push("当前目录未发现 opencode 命令");
    } else {
      for (const command of commands) {
        lines.push(
          command.description !== undefined && command.description !== ""
            ? `- \`${command.name}\` — ${command.description}`
            : `- \`${command.name}\``,
        );
      }
    }
    lines.push(
      "- 🧹 `compact` — 压缩当前会话上下文（/compact）",
      "\n用法：直接发 `/<name> [参数]`；与 tasking 命令重名时用 `/cmd <name> [参数]`",
    );
    await this.replyInfoCard(
      session,
      buildInfoCard({ title: "🧩 opencode 命令", lines }),
      lines.join("\n"),
    );
  }

  private stopCompactionWatch(rootId: string): void {
    const rt = this.runtime.get(rootId);
    if (!rt?.compactWatch) return;
    rt.compactWatch.stopped = true;
    if (rt.compactWatch.timer) clearTimeout(rt.compactWatch.timer);
    rt.compactWatch = null;
  }

  private async executeCompact(
    session: DirectSession,
    rawArgs: string,
    messageId: string,
  ): Promise<void> {
    const arg = rawArgs.trim();
    if (arg !== "" && arg !== "steer" && arg !== "queue") {
      await this.replySafe(session.root_id, "用法：/compact [steer|queue]");
      return;
    }
    if (!(await this.requireExistingSession(session))) return;
    const sessionId = session.session_id;
    if (sessionId === null) return;
    const rt = this.runtimeFor(session.root_id);
    if (rt.compactWatch !== null) {
      await this.replySafe(session.root_id, "⏳ 已有压缩在进行中，完成后会通知。");
      return;
    }
    const delivery: "steer" | "queue" =
      arg === "steer" || arg === "queue" ? arg : rt.turnInFlight ? "queue" : "steer";
    const requestId = compactRequestId(messageId);
    const requestedAt = Date.now();
    const ctx = `，当前上下文 ≈${formatTokens(rt.contextTokens)}`;
    if (delivery === "queue" && rt.turnInFlight) {
      await this.replySafe(
        session.root_id,
        `⏳ 当前有回合在运行，已请求本轮结束后压缩${ctx}。想立即压缩：/compact steer`,
      );
    } else {
      await this.replySafe(session.root_id, `🧹 已请求压缩${ctx}。完成后会通知并展示摘要。`);
    }
    try {
      await compactSession(this.execFn(), this.apiBase(), sessionId, { id: requestId, delivery });
    } catch (e) {
      const info = apiFailureInfo(e);
      if (info?.status === 409 || info?.tag === "ConflictError") {
        this.startCompactionWatch(session, rt, requestId, requestedAt);
        return;
      }
      if (info?.tag === "SessionNotFoundError") {
        await this.replySafe(
          session.root_id,
          "⚠️ opencode 会话不存在，可能已被清理。发送 /new 可开启新会话。",
        );
        return;
      }
      const detail = info?.apiMessage ?? toTaskingError(e).message;
      this.deps.logger.warn("direct compact request failed", {
        root_id: session.root_id,
        error: detail,
      });
      await this.replySafe(session.root_id, `⚠️ 压缩请求失败：${detail}`);
      return;
    }
    this.startCompactionWatch(session, rt, requestId, requestedAt);
  }

  private startCompactionWatch(
    session: DirectSession,
    rt: SessionRuntime,
    requestId: string,
    startedAt: number,
  ): void {
    const watch: CompactionWatch = {
      requestId,
      sessionId: session.session_id ?? "",
      startedAt,
      timer: null,
      stopped: false,
    };
    rt.compactWatch = watch;
    this.scheduleCompactionPoll(session.root_id, watch);
  }

  private scheduleCompactionPoll(rootId: string, watch: CompactionWatch): void {
    if (watch.stopped) return;
    const delay = Math.max(1, this.deps.config().opencode.poll_interval_ms);
    watch.timer = setTimeout(() => {
      watch.timer = null;
      void this.pollCompaction(rootId, watch).catch((e) =>
        this.deps.logger.debug("direct compaction poll failed", {
          root_id: rootId,
          error: toTaskingError(e).message,
        }),
      );
    }, delay);
    watch.timer.unref?.();
  }

  private findCompactionMessage(
    messages: SessionMessage[],
    watch: CompactionWatch,
  ): SessionMessage | null {
    let fallback: SessionMessage | null = null;
    let bestCreated = Number.NEGATIVE_INFINITY;
    for (const message of messages) {
      if (message.type !== "compaction") continue;
      if (message.id === watch.requestId) return message;
      if (typeof message.inputID === "string" && message.inputID === watch.requestId) {
        return message;
      }
      const created = (message.time as { created?: unknown } | undefined)?.created;
      if (
        message.reason === "manual" &&
        typeof created === "number" &&
        created >= watch.startedAt - 1000 &&
        created >= bestCreated
      ) {
        fallback = message;
        bestCreated = created;
      }
    }
    return fallback;
  }

  private accountCompactionUsage(
    rootId: string,
    rt: SessionRuntime,
    message: SessionMessage,
  ): void {
    const diff = diffMessagesToEvents([message], rt.seenMessages);
    const usage = diff.usage;
    if (usage.input_tokens === 0 && usage.output_tokens === 0 && usage.total_tokens === 0) return;
    this.aggregate.inputTokens += usage.input_tokens;
    this.aggregate.outputTokens += usage.output_tokens;
    this.aggregate.totalTokens += usage.total_tokens;
    this.deps.store.addDirectSessionUsage(rootId, usage, 0);
  }

  private async pollCompaction(rootId: string, watch: CompactionWatch): Promise<void> {
    const rt = this.runtime.get(rootId);
    if (!rt || rt.compactWatch !== watch || watch.stopped) return;
    const config = this.deps.config();
    if (Date.now() - watch.startedAt >= config.opencode.turn_timeout_ms) {
      this.stopCompactionWatch(rootId);
      await this.replySafe(rootId, "⚠️ 尚未收到压缩结果，可稍后查看 /status 或下一轮卡片。");
      return;
    }
    let messages: SessionMessage[];
    try {
      messages = await listSessionMessages(this.execFn(), this.apiBase(), watch.sessionId);
    } catch {
      this.scheduleCompactionPoll(rootId, watch);
      return;
    }
    if (!rt || rt.compactWatch !== watch || watch.stopped) return;
    const compaction = this.findCompactionMessage(messages, watch);
    if (compaction === null) {
      this.scheduleCompactionPoll(rootId, watch);
      return;
    }
    this.accountCompactionUsage(rootId, rt, compaction);
    if (compaction.status === "completed") {
      this.stopCompactionWatch(rootId);
      const summary = typeof compaction.summary === "string" ? compaction.summary : "";
      const session = this.deps.store.getDirectSession(rootId);
      if (!session) return;
      await this.replyInfoCard(
        session,
        buildCompactionSummaryCard(summary),
        `🧹 压缩完成\n\n${truncate(summary, 2000)}`,
      );
      return;
    }
    if (compaction.status === "failed") {
      this.stopCompactionWatch(rootId);
      const error = compaction.error as Record<string, unknown> | undefined;
      const reason =
        typeof error?.message === "string" && error.message !== "" ? error.message : "未知错误";
      await this.replySafe(rootId, `🧹 压缩失败：${reason}`);
      return;
    }
    this.scheduleCompactionPoll(rootId, watch);
  }

  private async executeResult(session: DirectSession): Promise<void> {
    await this.sendResultFile(session, this.runtimeFor(session.root_id));
  }

  private async executeNew(session: DirectSession): Promise<void> {
    const rt = this.runtimeFor(session.root_id);
    rt.autoContinue = null;
    rt.lastResult = null;
    this.deps.store.updateDirectSession(session.root_id, {
      session_id: null,
      last_prompt: null,
      last_command: null,
    });
    await this.cleanupSession(session);
    await this.replySafe(
      session.root_id,
      "🆕 已开启新会话：上下文已清空（话题、目录与名称不变），旧 opencode 会话已删除。",
    );
  }

  private effectiveLoopPrompt(session: DirectSession): string {
    return session.loop_prompt ?? this.deps.config().feishu.direct.auto_continue.prompt;
  }

  private loopPauseLabel(reason: AutoContinuePauseReason | null): string {
    if (reason === "question") return translate("模型在提问");
    if (reason === "repetition") return translate("回复重复且无文件改动");
    if (reason === "low_work") return translate("连续低产出");
    return "";
  }

  private loopStatusCard(session: DirectSession, rt: SessionRuntime): unknown {
    const config = this.deps.config();
    const state = rt.autoContinue;
    const streak = config.feishu.direct.auto_continue.no_progress_streak;
    const budget = this.autoBudget(rt);
    const used = state?.used ?? 0;
    const prompt = this.effectiveLoopPrompt(session);
    const budgetSource =
      rt.autoContinueBudget === null ? translate("配置默认") : translate("会话设置");
    const promptSource =
      session.loop_prompt === null ? translate("配置来源") : translate("会话来源");
    const paused =
      state?.pausedReason === null || state?.pausedReason === undefined
        ? ""
        : ` (${this.loopPauseLabel(state.pausedReason)})`;
    const mode =
      state === null
        ? translate("关闭状态")
        : state.pausedReason !== null
          ? `${translate("暂停状态")}${paused}`
          : translate("开启状态");
    const lines = [
      `${translate("自动续跑状态")}: ${mode}`,
      `${translate("自动续跑预算")}: ${used}/${budget} (${translate("剩余轮次")} ${Math.max(0, budget - used)}, ${budgetSource})`,
      `${translate("下一次自动轮")}: ${Math.min(budget, used + 1)}/${budget}`,
      `${translate("低产出计数")}: ${state?.lowWorkRun ?? 0}/${streak} · ${translate("重复计数")}: ${state?.repeatRun ?? 0}/${streak}`,
      `${translate("续跑提示词")} (${promptSource}): ${truncate(prompt, 200)}`,
      `${translate("停止规则")}: ${translate("连续")} ${streak} ${translate("轮低产出 / 重复；提问暂停；预算/失败/审批超时硬停")}`,
      ...(state?.pausedReason === null || state?.pausedReason === undefined
        ? []
        : [`${translate("上次暂停")}: ${this.loopPauseLabel(state.pausedReason)}`]),
      "",
      translate("用法：/loop on [N]｜/loop start [N]｜/loop off｜/loop prompt [文本|reset]"),
    ];
    return buildInfoCard({ title: "🔄 自动续跑", lines });
  }

  private async executeLoop(session: DirectSession, text: string): Promise<void> {
    const parsed = parseLoop(text);
    if (parsed === null) return;
    const rt = this.runtimeFor(session.root_id);

    if (parsed.kind === "invalid") {
      await this.replyInfoCard(
        session,
        buildInfoCard({
          title: "⚠️ /loop 用法",
          lines: [parsed.reason],
        }),
        parsed.reason,
      );
      return;
    }

    if (parsed.kind === "status") {
      const fallback = [
        translate("自动续跑状态见下"),
        translate("用法：/loop on [N]｜/loop start [N]｜/loop off｜/loop prompt [文本|reset]"),
      ].join("\n");
      await this.replyInfoCard(session, this.loopStatusCard(session, rt), fallback);
      return;
    }

    if (parsed.kind === "off") {
      rt.autoContinue = null;
      const textOut = translate(
        "🔄 自动续跑已关闭。当前轮会跑完；预算偏好保留，重新开启用 /loop on。",
      );
      await this.replyInfoCard(
        session,
        buildInfoCard({ title: "🔄 自动续跑已关闭", lines: [textOut] }),
        textOut,
      );
      return;
    }

    if (parsed.kind === "on") {
      if (parsed.budget !== null) rt.autoContinueBudget = parsed.budget;
      if (rt.autoContinue === null) {
        rt.autoContinue = freshAutoContinueState();
      } else {
        const keepUsed = parsed.budget === null ? rt.autoContinue.used : 0;
        rt.autoContinue = { ...resetAutoContinueRuns(rt.autoContinue), used: keepUsed };
      }
      const budget = this.autoBudget(rt);
      const lines = [
        `${translate("已开启，最多 ")}${budget}${translate(" 轮 Auto-continue。")}`,
        translate("下一条任务开始后生效；/loop start 可立即开干。"),
        `${translate("续跑提示词")}: ${truncate(this.effectiveLoopPrompt(session), 200)}`,
        translate("关闭：/loop off｜中断：/stop"),
      ];
      await this.replyInfoCard(
        session,
        buildInfoCard({ title: "🔄 自动续跑已开启", lines }),
        lines.join("\n"),
      );
      return;
    }

    if (parsed.kind === "start") {
      const hasTask =
        session.turns > 0 || session.last_prompt !== null || rt.turnInFlight || rt.queue.length > 0;
      if (!hasTask) {
        const msg = translate("还没有任务。请先发送任务消息，再 /loop start。");
        await this.replyInfoCard(
          session,
          buildInfoCard({ title: "⚠️ 无法开始", lines: [msg] }),
          msg,
        );
        return;
      }
      if (parsed.budget !== null) rt.autoContinueBudget = parsed.budget;
      if (rt.autoContinue === null) {
        rt.autoContinue = freshAutoContinueState();
      } else {
        rt.autoContinue = {
          ...resetAutoContinueRuns(rt.autoContinue),
          used: parsed.budget === null ? rt.autoContinue.used : 0,
        };
      }
      const budget = this.autoBudget(rt);
      const lines = [
        `${translate("已开始，最多 ")}${budget}${translate(" 轮 Auto-continue。")}`,
        `${translate("续跑提示词")}: ${truncate(this.effectiveLoopPrompt(session), 200)}`,
        translate("中断：/stop｜关闭：/loop off"),
      ];
      await this.replyInfoCard(
        session,
        buildInfoCard({ title: "🔄 自动续跑已开始", lines }),
        lines.join("\n"),
      );
      if (rt.turnInFlight) {
        const queued = translate("当前轮结束后立即开始。");
        await this.replySafe(session.root_id, queued);
        return;
      }
      void this.runTurnLoop(
        session.root_id,
        { kind: "prompt", text: this.effectiveLoopPrompt(session) },
        undefined,
        true,
      ).catch((e) =>
        this.deps.logger.error("direct auto-continue start failed", {
          root_id: session.root_id,
          error: toTaskingError(e).message,
        }),
      );
      return;
    }

    if (parsed.kind === "prompt") {
      if (parsed.reset) {
        this.deps.store.updateDirectSession(session.root_id, { loop_prompt: null });
        const lines = [
          translate("已恢复配置默认提示词。"),
          `${translate("当前提示词")}: ${truncate(this.deps.config().feishu.direct.auto_continue.prompt, 200)}`,
        ];
        await this.replyInfoCard(
          session,
          buildInfoCard({ title: "✍️ 续跑提示词已恢复默认", lines }),
          lines.join("\n"),
        );
        return;
      }
      if (parsed.text === null) {
        const prompt = this.effectiveLoopPrompt(session);
        const source = session.loop_prompt === null ? translate("配置来源") : translate("会话来源");
        const lines = [
          `${translate("当前提示词")} (${source}): ${truncate(prompt, 200)}`,
          translate("设置：/loop prompt <文本>｜恢复默认：/loop prompt reset"),
        ];
        await this.replyInfoCard(
          session,
          buildInfoCard({ title: "✍️ 续跑提示词", lines }),
          lines.join("\n"),
        );
        return;
      }
      const prompt = parsed.text.trim();
      if (prompt.length > AUTO_CONTINUE_PROMPT_MAX_CHARS) {
        const msg = translate("续跑提示词必须是 1–2000 字。");
        await this.replyInfoCard(
          session,
          buildInfoCard({ title: "⚠️ 无法设置", lines: [msg] }),
          msg,
        );
        return;
      }
      this.deps.store.updateDirectSession(session.root_id, { loop_prompt: prompt });
      const lines = [
        translate("已更新，下一轮生效。"),
        `${translate("当前提示词")} (${translate("会话来源")}): ${truncate(prompt, 200)}`,
      ];
      await this.replyInfoCard(
        session,
        buildInfoCard({ title: "✍️ 续跑提示词已更新", lines }),
        lines.join("\n"),
      );
    }
  }

  private async executeAuto(session: DirectSession, text: string): Promise<void> {
    const rt = this.runtimeFor(session.root_id);
    const arg = text.slice("/auto".length).trim().toLowerCase();
    if (arg === "") {
      await this.replyInfoCard(
        session,
        this.autoCard(session, rt),
        this.renderAutoStatus(session, rt),
      );
      return;
    }
    const result = this.applyAutoArg(session, rt, arg);
    await this.replySafe(session.root_id, result.text);
  }

  private renderAutoStatus(session: DirectSession, rt: SessionRuntime): string {
    const postureNow = this.autoPostureOf(session, rt);
    const current =
      postureNow === "on"
        ? "🔓 本会话放开"
        : postureNow === "once"
          ? "⚡ 仅下一轮放开"
          : "🔒 默认（跟随项目配置）";
    return [
      `当前权限姿态：${current}`,
      this.autoSourceLabel(session),
      "用法：/auto on｜/auto once｜/auto off｜/auto reset",
    ].join("\n");
  }

  private autoSourceLabel(session: DirectSession): string {
    const direct = this.deps.config().feishu.direct;
    const entry = session.project === null ? null : direct.projects[session.project];
    const projectValue = entry?.auto_approve ?? null;
    const source =
      projectValue !== null ? translate(`项目条目「${session.project}」`) : translate("全局配置");
    const effective = this.resolveAutoApprove(session.project ?? "", false, direct);
    return `（会话未覆盖时按${source}：${effective ? translate("放开") : translate("默认")}）`;
  }

  private async executeAgent(session: DirectSession, text: string): Promise<void> {
    const config = this.deps.config();
    const arg = text.slice("/agent".length).trim();
    if (arg === "") {
      const catalog = config.opencode.agents ?? [];
      const lines = [
        `当前 agent：${session.agent_override ?? config.opencode.agent}${
          session.agent_override === null ? translate("（配置默认）") : translate("（会话覆盖）")
        }`,
      ];
      if (catalog.length > 0) lines.push(`可用：${catalog.join(", ")}`);
      lines.push("用法：/agent <name>｜/agent reset");
      await this.replyInfoCard(
        session,
        buildInfoCard({ title: "🧠 Agent", lines }),
        lines.join("\n"),
      );
      return;
    }
    if (arg === "reset") {
      this.deps.store.updateDirectSession(session.root_id, { agent_override: null });
      await this.replySafe(
        session.root_id,
        `已恢复配置默认 agent：${config.opencode.agent}（下一轮生效）。`,
      );
      return;
    }
    const name = arg.split(/\s+/)[0] ?? "";
    const catalog = config.opencode.agents ?? [];
    if (catalog.length > 0 && !catalog.includes(name)) {
      await this.replySafe(session.root_id, `⚠️ 未知 agent "${name}"。可用：${catalog.join(", ")}`);
      return;
    }
    this.deps.store.updateDirectSession(session.root_id, { agent_override: name });
    await this.replySafe(
      session.root_id,
      `已切换 agent 为 ${name}（下一轮生效）。/agent reset 恢复默认。`,
    );
  }

  private async executeModel(session: DirectSession, text: string): Promise<void> {
    const config = this.deps.config();
    const arg = text.slice("/model".length).trim();
    if (arg === "") {
      const lines = [
        `当前 model：${session.model_override ?? config.opencode.model ?? translate("（未设置）")}${
          session.model_override === null ? translate("（配置默认）") : translate("（会话覆盖）")
        }`,
        "用法：/model <name>｜/model reset",
      ];
      await this.replyInfoCard(
        session,
        buildInfoCard({ title: "🤖 Model", lines }),
        lines.join("\n"),
      );
      return;
    }
    if (arg === "reset") {
      this.deps.store.updateDirectSession(session.root_id, { model_override: null });
      await this.replySafe(
        session.root_id,
        `已恢复配置默认 model：${config.opencode.model ?? translate("（未设置）")}（下一轮生效）。`,
      );
      return;
    }
    this.deps.store.updateDirectSession(session.root_id, { model_override: arg });
    await this.replySafe(
      session.root_id,
      `已切换 model 为 ${arg}（下一轮生效）。/model reset 恢复默认。`,
    );
  }

  private async replyStatus(session: DirectSession): Promise<void> {
    const config = this.deps.config();
    const rt = this.runtimeFor(session.root_id);
    const postureNow = this.autoPostureOf(session, rt);
    const posture =
      postureNow === "on"
        ? translate("🔓 本会话放开")
        : postureNow === "once"
          ? translate("⚡ 仅下一轮放开")
          : translate("🔒 默认");
    const idleSec = Math.max(0, Math.round((Date.now() - session.updated_at) / 1000));
    const answer = [
      "**会话状态**",
      `- 目录：\`${session.path}\``,
      `- session：${session.session_id ?? translate("（未开始）")}`,
      `- agent：${session.agent_override ?? config.opencode.agent}${
        session.agent_override === null ? "" : translate("（会话覆盖）")
      }`,
      `- model：${session.model_override ?? config.opencode.model ?? translate("（未设置）")}${
        session.agent_override === null ? "" : translate("（会话覆盖）")
      }`,
      `- 权限姿态：${posture}`,
      `- turns：${session.turns} · tokens：≈${formatTokens(session.total_tokens)}`,
      `- 排队：${rt.queue.length}${rt.turnInFlight ? translate(" · 运行中") : ""} · 距上次活动：${idleSec}s`,
      ...(rt.collect === null ? [] : [`- 收集模式：📥 ${rt.collect.length} 条待提交`]),
    ].join("\n");
    const replyCard = this.deps.feishu.replyCardInThread;
    if (replyCard) {
      try {
        await replyCard.call(
          this.deps.feishu,
          session.root_id,
          buildCompletionCard({ answer, statsLine: "", note: "" }),
        );
        return;
      } catch (e) {
        this.deps.logger.warn("direct status card failed; falling back to text", {
          root_id: session.root_id,
          error: toTaskingError(e).message,
        });
      }
    }
    await this.replySafe(session.root_id, answer);
  }

  private async executeDone(session: DirectSession, operator?: string): Promise<void> {
    const rt = this.runtimeFor(session.root_id);
    const queued = rt.queue.length;
    rt.queue = [];
    if (rt.abort) {
      rt.stopRequested = true;
      rt.abort.abort();
    }
    this.deps.store.markDirectSessionStatus(session.root_id, "done");
    await this.sealCurrentCard(session.root_id);
    const statsLine =
      session.turns > 0
        ? translate(
            `（本次运行统计：${session.turns} turn${session.turns === 1 ? "" : "s"} · ≈${formatTokens(session.total_tokens)} tokens）`,
          )
        : "";
    const who = operator ? translate(`（操作人：${operator}）`) : "";
    const discardNote = queued > 0 ? translate(`（已丢弃 ${queued} 条排队消息）`) : "";
    await this.replySafe(
      session.root_id,
      `✅ 会话已结束。${statsLine}${who}${discardNote}重新发起请 /chat <项目|路径> <消息>`,
    );
    await this.cleanupSession(session);
  }

  private async executeStop(session: DirectSession, operator?: string): Promise<void> {
    const rt = this.runtimeFor(session.root_id);
    rt.autoContinue = null;
    const queued = rt.queue.length;
    rt.queue = [];
    if (rt.turnInFlight && rt.abort) {
      this.beginInterrupt(session, rt);
      await this.finalizeCardPhase(session.root_id, "interrupted");
      await this.announceInterrupt(session.root_id, queued, operator);
      return;
    }
    if (queued > 0) {
      this.deps.store.markDirectSessionStatus(session.root_id, "idle");
      await this.replySafe(session.root_id, `🛑 已清空 ${queued} 条排队消息（当前无运行中任务）。`);
      return;
    }
    await this.replySafe(session.root_id, "ℹ️ 当前没有运行中的任务。");
  }

  async sweepThreads(): Promise<void> {
    if (!this.running) return;
    const listFn = this.deps.feishu.listThreadReplies;
    if (!listFn) return;
    const active = this.deps.store.listActiveDirectSessions();
    for (const s of active) {
      if (!this.running) return;
      if (!s.thread_id) continue;
      let messages: FeishuPolledMessage[];
      try {
        messages = await listFn.call(this.deps.feishu, s.thread_id, s.last_msg_id);
      } catch (e) {
        this.deps.logger.debug("direct sweep thread fetch failed", {
          root_id: s.root_id,
          error: toTaskingError(e).message,
        });
        continue;
      }
      for (const m of messages) {
        if (!this.running) return;
        if (m.root_id !== s.root_id) continue;
        if (m.message_id === s.root_id) continue;
        await this.handleThreadMessage(m);
      }
    }
  }

  private async replySafe(rootId: string, text: string): Promise<void> {
    try {
      const r = await this.deps.feishu.replyInThread(rootId, text);
      if (r.thread_id) {
        this.deps.store.updateDirectSession(rootId, { thread_id: r.thread_id });
      }
    } catch (e) {
      this.deps.logger.warn("direct reply failed", {
        root_id: rootId,
        error: toTaskingError(e).message,
      });
    }
  }
}

function isRetryableCardError(e: unknown): boolean {
  if (!(e instanceof TaskingError)) return true;
  if (e.category === "feishu_api_request") return true;
  if (e.category !== "feishu_api_status") return false;
  const details = e.details as { status?: unknown; body?: unknown } | undefined;
  const status = details?.status;
  if (status === 429 || (typeof status === "number" && status >= 500)) return true;
  const body = typeof details?.body === "string" ? details.body : "";
  try {
    const parsed = JSON.parse(body) as { code?: unknown };
    return parsed.code === 230020 || parsed.code === 200810;
  } catch {
    const code = /"code"\s*:\s*(\d+)/.exec(body)?.[1];
    return code === "230020" || code === "200810";
  }
}

function countToolEvents(events: TurnCardEvent[]): number {
  return events.filter((event) => event.kind === "tool").length;
}

function findFullSuffixStart(state: TurnCardState): number {
  const total = state.events.length;
  if (total === 0) return 0;
  if (!cardFits({ ...state, events: state.events.slice(total - 1) })) return total - 1;
  let lo = 0;
  let hi = total - 1;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (cardFits({ ...state, events: state.events.slice(mid) })) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

function toolTextLines(tools: TurnCardToolEvent[]): string {
  return tools
    .map((t) => {
      const summary = toolSummary(t);
      const exit = t.exit !== undefined && t.exit !== 0 ? ` (exit ${t.exit})` : "";
      return `🔧 ${t.tool}${summary === "" ? "" : ` · ${summary}`}${exit}`;
    })
    .join("\n");
}

function sleepUnrefed(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function fullDetailBytes(detail: TurnCardToolEvent): number {
  return (
    Buffer.byteLength(detail.output ?? "", "utf8") +
    Buffer.byteLength(detail.title ?? "", "utf8") +
    Buffer.byteLength(detail.input === undefined ? "" : JSON.stringify(detail.input), "utf8")
  );
}

function fullDetailFileName(turn: number): string {
  return `direct-turn-${turn}.md`;
}

function resultFileName(turn: number): string {
  return `direct-result-${turn}.md`;
}

function exportFileName(turn: number): string {
  return `direct-export-${turn}.md`;
}

function renderResultFile(session: DirectSession, result: TurnResult): string {
  const footer = [result.statsLine, result.note].filter((part) => part.trim() !== "").join("\n");
  const lines = [
    `# ${session.name ?? session.path} · Turn ${result.turn}`,
    "",
    `- directory: \`${session.path}\``,
    `- duration: ${result.durationSec}s`,
    "",
    footer === "" ? result.answer : `${result.answer}\n\n${footer}`,
  ];
  return `${lines.join("\n")}\n`;
}

function renderCombinedExport(
  session: DirectSession,
  result: TurnResult | null,
  turn: TurnCardState | null,
  details: TurnCardToolEvent[],
  dropped: number,
): string {
  const turnNumber = turn?.turn ?? result?.turn ?? "?";
  const lines: string[] = [
    `# ${session.name ?? session.path} · Turn ${turnNumber}`,
    "",
    `- directory: \`${session.path}\``,
  ];
  if (result !== null) {
    lines.push("", "## 结果", "", result.answer);
    const footer = [result.statsLine, result.note].filter((part) => part.trim() !== "").join("\n");
    if (footer !== "") lines.push("", footer);
  }
  if (details.length > 0) {
    lines.push("", "## 工具明细");
    if (dropped > 0) lines.push("", `- ${dropped} 个更早的工具调用明细因体积过大未包含`);
    lines.push(...renderToolSections(details));
  }
  return `${lines.join("\n")}\n`;
}

function renderToolSections(details: TurnCardToolEvent[]): string[] {
  const lines: string[] = [];
  for (const [index, detail] of details.entries()) {
    const failed = detail.exit !== undefined && detail.exit !== 0;
    const heading = `## ${index + 1}. ${failed ? "✗" : "🔧"} ${detail.tool}${
      detail.title === undefined ? "" : ` · ${detail.title}`
    }`;
    lines.push("", heading);
    const status = detail.status ?? "completed";
    const exit = detail.exit !== undefined ? ` (exit ${detail.exit})` : "";
    const duration = detail.durationMs !== undefined ? ` · ${detail.durationMs}ms` : "";
    lines.push(`Status: ${status}${exit}${duration}`);
    if (typeof detail.input?.command === "string") {
      lines.push("", "```bash", detail.input.command, "```");
    } else if (detail.input !== undefined) {
      lines.push("", "```json", JSON.stringify(detail.input, null, 2), "```");
    }
    if (detail.output !== undefined) {
      lines.push("", "```", detail.output.trim() === "" ? "(no output)" : detail.output, "```");
    }
  }
  return lines;
}

function renderFullDetail(
  session: DirectSession,
  turn: TurnCardState | null,
  details: TurnCardToolEvent[],
  dropped: number,
): string {
  const lines: string[] = [
    `# ${session.name ?? session.path} · Turn ${turn?.turn ?? "?"}`,
    "",
    `- directory: \`${session.path}\``,
    `- tools: ${turn?.toolCalls ?? details.length}`,
  ];
  if (dropped > 0) lines.push(`- ${dropped} 个更早的工具调用明细因体积过大未包含`);
  lines.push(...renderToolSections(details));
  return lines.join("\n");
}

function extensionFor(contentType: string | null, kind: "image" | "file"): string {
  const type = (contentType ?? "").split(";")[0]?.trim() ?? "";
  const map: Record<string, string> = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/gif": ".gif",
    "image/webp": ".webp",
    "application/pdf": ".pdf",
    "text/plain": ".txt",
    "application/zip": ".zip",
  };
  return map[type] ?? (kind === "image" ? ".png" : ".bin");
}

function sessionName(message: string): string {
  return message.replace(/\s+/g, " ").trim().slice(0, 80);
}

function truncate(text: string, max = MAX_MESSAGE_CHARS): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n…（已截断）`;
}

function renderChatHelp(scope: "intake" | "thread"): string {
  if (scope === "intake") {
    return [
      "直连会话用法:",
      "/chat <项目名|绝对路径> <消息>  在指定目录创建 opencode 会话",
      "/chat                             列出可用项目",
      "会话创建后：在本话题内直接回复即续聊；/loop 自动续跑；/stop 中断当前任务；/done 结束会话",
    ].join("\n");
  }
  return [
    "直连会话用法:",
    "直接回复本话题 → 继续与 agent 对话（排队串行执行）",
    "直接发图片/文件 → 下载到工作区并把路径交给 agent",
    ...directCommandHelpLines(),
    "新建其他会话 → 在群里 /chat <项目|路径> <消息>",
  ].join("\n");
}
