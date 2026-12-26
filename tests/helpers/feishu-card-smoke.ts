import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FeishuSource } from "../../src/adapters/feishu/source.js";
import { BindingStore } from "../../src/bridge/binding-store.js";
import { CommentBridge } from "../../src/bridge/comment-bridge.js";
import { startEventChannel } from "../../src/cli/event-channel.js";
import { resolveConfig } from "../../src/config/resolver.js";
import type { DirectTurnDriver } from "../../src/direct/driver.js";
import { type DirectFeishuPort, DirectSessionManager } from "../../src/direct/manager.js";
import { ConsoleLogger } from "../../src/observability/logger.js";
import { assertE2ECredsComplete, loadE2ECredsEnvFile, resolveE2ECreds } from "./e2e-creds.js";

const LOCK_PATH = join(tmpdir(), "tasking-card-smoke.lock");
const DEFAULT_STEP_TIMEOUT_MS = 5 * 60 * 1000;

export interface CardSmokeExpect {
  uploads?: string[];
  fileMessages?: number;
  cardUpdatesContaining?: string[];
  toastsContaining?: string[];
  notToasts?: string[];
}

export interface CardSmokeStep {
  id: string;
  instruct: string[];
  expect: CardSmokeExpect;
}

export interface CardSmokeContext {
  store: BindingStore;
  manager: DirectSessionManager;
  rootId: string;
  postCard(card: unknown): Promise<string>;
  runTurn(text?: string): Promise<void>;
  say(lines: string[]): void;
}

export interface CardSmokeScenario {
  name: string;
  title: string;
  card?: unknown;
  prepare?: (ctx: CardSmokeContext) => Promise<void> | void;
  instruct?: string[];
  expect?: CardSmokeExpect;
  steps?: CardSmokeStep[];
  timeoutMs?: number;
}

export interface SmokeEvidence {
  rootId: string;
  workdir: string;
  uploads: Array<{ name: string; bytes: number }>;
  fileMessages: Array<{ rootId: string; fileKey: string }>;
  cardUpdates: Array<{ messageId: string; cardJson: string }>;
  cards: Array<{ messageId: string; cardJson: string }>;
  toasts: string[];
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function acquireLock(): () => void {
  if (existsSync(LOCK_PATH)) {
    const pid = Number(readFileSync(LOCK_PATH, "utf8").trim());
    if (Number.isFinite(pid) && pid > 0 && isAlive(pid)) {
      throw new Error(
        `another card smoke is running (pid ${pid}); stop it first (rm ${LOCK_PATH} if stale)`,
      );
    }
  }
  writeFileSync(LOCK_PATH, String(process.pid));
  return () => {
    try {
      if (readFileSync(LOCK_PATH, "utf8").trim() === String(process.pid)) rmSync(LOCK_PATH);
    } catch {
      // lock already gone
    }
  };
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function selectedSteps(scenario: CardSmokeScenario): CardSmokeStep[] {
  const steps = scenario.steps ?? [
    {
      id: scenario.name,
      instruct: scenario.instruct ?? [],
      expect: scenario.expect ?? {},
    },
  ];
  const only = process.env.SMOKE_ONLY?.trim();
  if (only === undefined || only === "") return steps;
  const picked = steps.filter((step) => step.id === only);
  if (picked.length === 0) {
    throw new Error(
      `unknown step "${only}" for scenario "${scenario.name}" (steps: ${steps.map((s) => s.id).join(", ")})`,
    );
  }
  return picked;
}

function positiveSatisfied(expect: CardSmokeExpect, evidence: SmokeEvidence): boolean {
  if (expect.uploads !== undefined) {
    const missing = expect.uploads.filter(
      (name) => !evidence.uploads.some((upload) => upload.name === name),
    );
    if (missing.length > 0) return false;
  }
  if (expect.fileMessages !== undefined && evidence.fileMessages.length < expect.fileMessages) {
    return false;
  }
  if (expect.cardUpdatesContaining !== undefined) {
    const missing = expect.cardUpdatesContaining.filter(
      (text) => !evidence.cardUpdates.some((update) => update.cardJson.includes(text)),
    );
    if (missing.length > 0) return false;
  }
  if (expect.toastsContaining !== undefined) {
    const missing = expect.toastsContaining.filter(
      (text) => !evidence.toasts.some((toast) => toast.includes(text)),
    );
    if (missing.length > 0) return false;
  }
  return true;
}

function assertExpect(expect: CardSmokeExpect, evidence: SmokeEvidence, stepId: string): void {
  for (const text of expect.notToasts ?? []) {
    if (evidence.toasts.some((toast) => toast.includes(text))) {
      throw new Error(`step "${stepId}" saw unexpected toast "${text}"`);
    }
  }
  if (expect.uploads !== undefined) {
    const missing = expect.uploads.filter(
      (name) => !evidence.uploads.some((upload) => upload.name === name),
    );
    if (missing.length > 0) {
      throw new Error(`step "${stepId}" missing uploads: ${missing.join(", ")}`);
    }
  }
  if (expect.fileMessages !== undefined && evidence.fileMessages.length < expect.fileMessages) {
    throw new Error(
      `step "${stepId}" expected ${expect.fileMessages} file messages, got ${evidence.fileMessages.length}`,
    );
  }
  if (expect.cardUpdatesContaining !== undefined) {
    const missing = expect.cardUpdatesContaining.filter(
      (text) => !evidence.cardUpdates.some((update) => update.cardJson.includes(text)),
    );
    if (missing.length > 0) {
      throw new Error(`step "${stepId}" missing card update text: ${missing.join(", ")}`);
    }
  }
  if (expect.toastsContaining !== undefined) {
    const missing = expect.toastsContaining.filter(
      (text) => !evidence.toasts.some((toast) => toast.includes(text)),
    );
    if (missing.length > 0) {
      throw new Error(`step "${stepId}" missing toast: ${missing.join(", ")}`);
    }
  }
}

async function waitForStep(
  step: CardSmokeStep,
  evidence: SmokeEvidence,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (positiveSatisfied(step.expect, evidence)) return;
    await sleep(1000);
  }
  throw new Error(
    `timed out waiting for step "${step.id}"; expected=${JSON.stringify(step.expect)}; uploads=${JSON.stringify(evidence.uploads)}; toasts=${JSON.stringify(evidence.toasts)}`,
  );
}

function fakeTurnDriver(): DirectTurnDriver {
  return async (request) => {
    request.onEvent?.({
      type: "tool_use",
      tool: "bash",
      title: "echo card-smoke",
      status: "completed",
      exit: 0,
      durationMs: 12,
      input: { command: "echo card-smoke" },
      output: "card-smoke 工具输出",
    });
    const sessionId = request.sessionId ?? "ses_card_smoke";
    request.onEvent?.({
      type: "text",
      text: "这是真机冒烟的结果回答（card smoke）。",
      sessionId,
    });
    return {
      status: "succeeded",
      sessionId,
      usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      error: null,
      postureOpened: false,
    };
  };
}

export async function runCardSmoke(scenario: CardSmokeScenario): Promise<SmokeEvidence> {
  loadE2ECredsEnvFile();
  const creds = resolveE2ECreds(process.env);
  assertE2ECredsComplete(creds);

  const steps = selectedSteps(scenario);
  const timeoutMs = scenario.timeoutMs ?? DEFAULT_STEP_TIMEOUT_MS;
  const releaseLock = acquireLock();
  const workdir = mkdtempSync(join(tmpdir(), "tasking-card-smoke-"));
  const logger = new ConsoleLogger({});
  const store = new BindingStore(join(workdir, "bindings.db"));
  const config = resolveConfig(
    {
      tracker: { kind: "none" },
      feishu: {
        enabled: true,
        app_id: creds.feishuAppId,
        app_secret: creds.feishuAppSecret,
        intake_chat_id: creds.feishuIntakeChatId,
        direct: { enabled: true, verbosity: "detailed" },
      },
    },
    "/tmp",
    "prompt",
  );

  const feishu = new FeishuSource(config.feishu, logger);
  const evidence: SmokeEvidence = {
    rootId: "",
    workdir,
    uploads: [],
    fileMessages: [],
    cardUpdates: [],
    cards: [],
    toasts: [],
  };
  const port: DirectFeishuPort = {
    replyInThread: (rootId, text) => feishu.replyInThread(rootId, text),
    replyFlat: (rootId, text) => feishu.replyFlat(rootId, text),
    replyCardInThread: async (rootId, card) => {
      const created = await feishu.replyCardInThread(rootId, card);
      evidence.cards.push({ messageId: created.message_id, cardJson: JSON.stringify(card) });
      return created;
    },
    updateCard: async (messageId, card) => {
      evidence.cardUpdates.push({ messageId, cardJson: JSON.stringify(card) });
      return feishu.updateCard(messageId, card);
    },
    listChatMembers: (chatId) => feishu.listChatMembers(chatId),
    downloadMessageResource: (messageId, fileKey, kind) =>
      feishu.downloadMessageResource(messageId, fileKey, kind),
    listThreadReplies: (threadId, since) => feishu.listThreadReplies(threadId, since),
    uploadFile: async (content, fileName) => {
      const key = await feishu.uploadFile(content, fileName);
      evidence.uploads.push({ name: fileName, bytes: content.byteLength });
      console.log(`[smoke upload] ${fileName} (${content.byteLength} bytes) -> ${key}`);
      return key;
    },
    sendFileMessage: async (rootId, fileKey) => {
      const res = await feishu.sendFileMessage(rootId, fileKey);
      evidence.fileMessages.push({ rootId, fileKey });
      console.log(`[smoke file] root=${rootId} key=${fileKey}`);
      return res;
    },
  };

  const manager = new DirectSessionManager({
    feishu: port,
    store,
    config: () => config,
    logger,
    turnDriver: fakeTurnDriver(),
  });

  const bridge = new CommentBridge({
    tracker: null,
    feishu,
    bindings: store,
    config: () => config,
    logger,
  });
  const listener = startEventChannel({
    config,
    bridge,
    direct: {
      handleCardAction: async (action) => {
        const reply = await manager.handleCardAction(action);
        const toast = reply?.toast?.content;
        if (typeof toast === "string" && toast !== "") evidence.toasts.push(toast);
        return reply;
      },
    },
    logger,
  });

  const say = (lines: string[]): void => {
    for (const line of lines) console.log(`>>> ${line}`);
  };

  try {
    if (listener === null) throw new Error("event channel unavailable (feishu disabled)");
    const suffix = Date.now().toString(36);
    const anchorId = await feishu.postMessage(
      creds.feishuIntakeChatId,
      `🧪 卡片动作冒烟 · ${scenario.title} · ${suffix}（请勿回复本消息）`,
    );
    if (anchorId === "") throw new Error("failed to post anchor message");
    evidence.rootId = anchorId;
    store.upsertDirectSession({
      root_id: anchorId,
      chat_id: creds.feishuIntakeChatId,
      project: "smoke",
      name: `${scenario.title} ${suffix}`,
      path: workdir,
      session_id: "ses_card_smoke",
      status: "idle",
    });

    const ctx: CardSmokeContext = {
      store,
      manager,
      rootId: anchorId,
      postCard: async (card) => {
        const created = await feishu.replyCardInThread(anchorId, card);
        evidence.cards.push({ messageId: created.message_id, cardJson: JSON.stringify(card) });
        return created.message_id;
      },
      runTurn: async (text = "冒烟：请生成一条结果") => {
        await manager.handleThreadMessage({
          message_id: `om_${suffix}_turn`,
          root_id: anchorId,
          parent_id: anchorId,
          msg_type: "text",
          text,
          sender_open_id: "ou_smoke",
          sender_name: "smoke",
          sender_type: "user",
          create_time: String(Math.floor(Date.now() / 1000)),
          chat_id: creds.feishuIntakeChatId,
          attachments: [],
        });
        await manager.whenIdle();
      },
      say,
    };

    if (scenario.prepare !== undefined) {
      await scenario.prepare(ctx);
    } else if (scenario.card !== undefined) {
      await ctx.postCard(scenario.card);
    } else {
      throw new Error(`scenario "${scenario.name}" needs prepare() or card`);
    }

    say([`scenario: ${scenario.name} (${scenario.title})`, `anchor: ${anchorId}`]);
    for (const step of steps) {
      say([`step ${step.id}:`, ...step.instruct]);
      await waitForStep(step, evidence, timeoutMs);
      assertExpect(step.expect, evidence, step.id);
      console.log(`[smoke step] ${step.id} ok`);
    }
    return evidence;
  } finally {
    listener?.stop();
    manager.stop();
    bridge.stop();
    store.close();
    rmSync(workdir, { recursive: true, force: true });
    releaseLock();
  }
}
