import { describe, expect, it } from "vitest";
import {
  DIRECT_COMMAND_HELP_ENTRIES,
  DIRECT_RESERVED_COMMANDS,
  HELP_TEXT,
  buildBridgedCommentBody,
  directCommandHelpLines,
  directUnknownCommandText,
  hasSentinel,
  isCommand,
  isDirectReservedCommand,
  isHelp,
  parseAgent,
  parseChat,
  parseCmd,
  parseCompact,
  parseIssue,
  parseLoop,
  parseSlashCommand,
  parseState,
  renderForwardedComment,
} from "../src/bridge/commands.js";

describe("command parsing", () => {
  it("isCommand detects slash prefix", () => {
    expect(isCommand("/issue x")).toBe(true);
    expect(isCommand("hello")).toBe(false);
    expect(isCommand("  /state")).toBe(true);
  });

  it("isHelp", () => {
    expect(isHelp("/help")).toBe(true);
    expect(isHelp("/?")).toBe(true);
    expect(isHelp("/issue")).toBe(false);
  });

  it("HELP_TEXT lists all three commands", () => {
    expect(HELP_TEXT).toContain("/issue");
    expect(HELP_TEXT).toContain("/state");
    expect(HELP_TEXT).toContain("/help");
  });

  it("HELP_TEXT documents /agent usage", () => {
    expect(HELP_TEXT).toContain("/agent");
    expect(HELP_TEXT).toContain("--agent");
  });
});

describe("parseLoop", () => {
  it("parses status/off/on/start", () => {
    expect(parseLoop("/loop")).toEqual({ kind: "status" });
    expect(parseLoop("/loop   ")).toEqual({ kind: "status" });
    expect(parseLoop("/loop off")).toEqual({ kind: "off" });
    expect(parseLoop("/loop on")).toEqual({ kind: "on", budget: null });
    expect(parseLoop("/loop on 8")).toEqual({ kind: "on", budget: 8 });
    expect(parseLoop("/loop start")).toEqual({ kind: "start", budget: null });
    expect(parseLoop("/loop start 3")).toEqual({ kind: "start", budget: 3 });
  });

  it("rejects invalid budget values", () => {
    for (const text of ["/loop on 0", "/loop on 21", "/loop on 1.5", "/loop on 5 6"]) {
      expect(parseLoop(text)).toMatchObject({ kind: "invalid" });
    }
  });

  it("parses prompt view/set/reset", () => {
    expect(parseLoop("/loop prompt")).toEqual({ kind: "prompt", text: null, reset: false });
    expect(parseLoop("/loop prompt reset")).toEqual({
      kind: "prompt",
      text: null,
      reset: true,
    });
    expect(parseLoop("/loop prompt 继续实现\n并跑测试")).toEqual({
      kind: "prompt",
      text: "继续实现\n并跑测试",
      reset: false,
    });
  });

  it("ignores non-loop text and reports unknown verbs", () => {
    expect(parseLoop("hello")).toBeNull();
    expect(parseLoop("/state 1")).toBeNull();
    expect(parseLoop("/loop wat")).toMatchObject({ kind: "invalid" });
  });
});

describe("parseIssue", () => {
  it("rejects glued variants like /issues", () => {
    expect(parseIssue("/issues")).toBeNull();
    expect(parseIssue("/issuefoo 标题")).toBeNull();
    expect(parseIssue("  /issues ")).toBeNull();
  });

  it("still accepts /issue with newline-separated title", () => {
    const r = parseIssue("/issue\n标题");
    expect(r?.kind).toBe("create");
    expect(r?.title).toBe("标题");
  });

  it("discovers when no args", () => {
    expect(parseIssue("/issue")).toEqual({
      kind: "discover",
      title: null,
      description: "",
      typeOverride: null,
      agentOverride: null,
    });
  });

  it("parses title + description positionally", () => {
    const r = parseIssue("/issue 给登录加暗色模式\n用户希望暗色主题切换");
    expect(r).toEqual({
      kind: "create",
      title: "给登录加暗色模式",
      description: "用户希望暗色主题切换",
      typeOverride: null,
      agentOverride: null,
    });
  });

  it("parses multi-line description", () => {
    const r = parseIssue("/issue T\nline1\nline2");
    expect(r?.description).toBe("line1\nline2");
  });

  it("parses --type override before title", () => {
    const r = parseIssue("/issue --type Bug my title\nthe desc");
    expect(r?.kind).toBe("create");
    expect(r?.typeOverride).toBe("Bug");
    expect(r?.title).toBe("my title");
    expect(r?.description).toBe("the desc");
  });

  it("parses --agent override before title", () => {
    const r = parseIssue("/issue --agent review my title\nthe desc");
    expect(r?.kind).toBe("create");
    expect(r?.agentOverride).toBe("review");
    expect(r?.title).toBe("my title");
    expect(r?.description).toBe("the desc");
  });

  it("parses --type and --agent together in any order", () => {
    const r = parseIssue("/issue --type Bug --agent review my title\nthe desc");
    expect(r?.typeOverride).toBe("Bug");
    expect(r?.agentOverride).toBe("review");
    expect(r?.title).toBe("my title");
    const r2 = parseIssue("/issue --agent review --type Bug my title\nthe desc");
    expect(r2?.typeOverride).toBe("Bug");
    expect(r2?.agentOverride).toBe("review");
  });

  it("creates with empty description when title but no description", () => {
    const r = parseIssue("/issue only a title");
    expect(r?.kind).toBe("create");
    expect(r?.title).toBe("only a title");
    expect(r?.description).toBe("");
  });

  it("returns null for non-issue text", () => {
    expect(parseIssue("hello world")).toBeNull();
    expect(parseIssue("/state 1")).toBeNull();
  });
});

describe("parseAgent", () => {
  it("list when no arg", () => {
    expect(parseAgent("/agent")).toEqual({ kind: "list", name: null });
    expect(parseAgent("/agent   ")).toEqual({ kind: "list", name: null });
  });

  it("switch with a name", () => {
    expect(parseAgent("/agent review")).toEqual({ kind: "switch", name: "review" });
    expect(parseAgent("/agent Build")).toEqual({ kind: "switch", name: "Build" });
  });

  it("reset on default or dash", () => {
    expect(parseAgent("/agent default")).toEqual({ kind: "reset", name: null });
    expect(parseAgent("/agent -")).toEqual({ kind: "reset", name: null });
  });

  it("returns null for non-agent text", () => {
    expect(parseAgent("/issue x")).toBeNull();
    expect(parseAgent("hello")).toBeNull();
    expect(parseAgent("/state 1")).toBeNull();
  });
});

describe("parseState", () => {
  it("list when no arg", () => {
    expect(parseState("/state")).toEqual({ kind: "list", target: null });
    expect(parseState("/state   ")).toEqual({ kind: "list", target: null });
  });

  it("transition with name or number", () => {
    expect(parseState("/state Done")).toEqual({ kind: "transition", target: "Done" });
    expect(parseState("/state 2")).toEqual({ kind: "transition", target: "2" });
  });

  it("returns null for non-state", () => {
    expect(parseState("/issue x")).toBeNull();
    expect(parseState("hi")).toBeNull();
  });
});

describe("sentinel helpers", () => {
  it("buildBridgedCommentBody carries attribution + sentinel via Feishu", () => {
    const body = buildBridgedCommentBody("张三", "hi");
    expect(body).toContain("💬 张三 via Feishu:");
    expect(body).toContain("\nhi");
    expect(hasSentinel(body)).toBe(true);
  });

  it("hasSentinel still recognizes legacy 'via 飞书' comments", () => {
    expect(hasSentinel("💬 张三 via 飞书:\nhi")).toBe(true);
    expect(hasSentinel("💬 Bob via Feishu:\nhello")).toBe(true);
  });

  it("hasSentinel false for plain comment", () => {
    expect(hasSentinel("just a plain comment")).toBe(false);
  });

  it("hasSentinel false for prose that merely mentions 'via 飞书'", () => {
    const prose = "完成：TAS-4 优化集合\n2. sentinel comment 写入（`via 飞书` 防回投）";
    expect(hasSentinel(prose)).toBe(false);
    expect(hasSentinel("随手提到 via 飞书 几个字")).toBe(false);
    expect(hasSentinel("随手提到 via Feishu 几个字")).toBe(false);
  });

  it("renderForwardedComment prefixes agent vs human", () => {
    expect(renderForwardedComment(null, "txt", true)).toBe("🤖 agent:\ntxt");
    expect(renderForwardedComment("Bob", "txt", false)).toBe("💬 Bob (Jira):\ntxt");
  });
});

describe("parseChat", () => {
  it("returns null for non-/chat text", () => {
    expect(parseChat("/issue fix bug")).toBeNull();
    expect(parseChat("chat with me")).toBeNull();
  });

  it("parses bare /chat as list", () => {
    const list = { kind: "list", target: null, isPath: false, message: "" };
    expect(parseChat("/chat")).toEqual(list);
    expect(parseChat("/chat  ")).toEqual(list);
  });

  it("parses /chat list as list", () => {
    expect(parseChat("/chat list")).toEqual({
      kind: "list",
      target: null,
      isPath: false,
      message: "",
    });
  });

  it("parses /chat help as help", () => {
    expect(parseChat("/chat help")).toEqual({
      kind: "help",
      target: null,
      isPath: false,
      message: "",
    });
  });

  it("parses project form with message", () => {
    expect(parseChat("/chat tasking 帮我跑一下测试")).toEqual({
      kind: "start",
      target: "tasking",
      isPath: false,
      message: "帮我跑一下测试",
    });
  });

  it("parses project form without message", () => {
    expect(parseChat("/chat tasking")).toEqual({
      kind: "start",
      target: "tasking",
      isPath: false,
      message: "",
    });
  });

  it("parses absolute path form with message", () => {
    expect(parseChat("/chat /home/me/notes 整理目录")).toEqual({
      kind: "start",
      target: "/home/me/notes",
      isPath: true,
      message: "整理目录",
    });
  });

  it("keeps multi-line message content", () => {
    expect(parseChat("/chat app line1\nline2")).toEqual({
      kind: "start",
      target: "app",
      isPath: false,
      message: "line1\nline2",
    });
  });
});

describe("direct opencode command parsing", () => {
  it("splits slash command name and raw args at the first whitespace", () => {
    expect(parseSlashCommand('/review "src/a b.ts" HEAD~1')).toEqual({
      token: "/review",
      name: "review",
      args: '"src/a b.ts" HEAD~1',
    });
    expect(parseSlashCommand("/team/review HEAD~1")).toEqual({
      token: "/team/review",
      name: "team/review",
      args: "HEAD~1",
    });
    expect(parseSlashCommand("/review")).toEqual({ token: "/review", name: "review", args: "" });
    expect(parseSlashCommand("/reviewer x")).toMatchObject({ name: "reviewer" });
    expect(parseSlashCommand("hello")).toBeNull();
    expect(parseSlashCommand("/")).toBeNull();
  });

  it("parses /cmd into list or run and strips extra leading slashes from the name", () => {
    expect(parseCmd("/cmd")).toEqual({ kind: "list" });
    expect(parseCmd("/cmd   ")).toEqual({ kind: "list" });
    expect(parseCmd("/cmd review HEAD~1")).toEqual({
      kind: "run",
      name: "review",
      args: "HEAD~1",
    });
    expect(parseCmd("/cmd /review HEAD~1")).toEqual({
      kind: "run",
      name: "review",
      args: "HEAD~1",
    });
    expect(parseCmd("/command review")).toBeNull();
  });

  it("parses /compact delivery overrides and rejects unknown args", () => {
    expect(parseCompact("/compact")).toEqual({ kind: "request", delivery: null });
    expect(parseCompact("/compact steer")).toEqual({ kind: "request", delivery: "steer" });
    expect(parseCompact("/compact queue")).toEqual({ kind: "request", delivery: "queue" });
    expect(parseCompact("/compact foo")).toMatchObject({ kind: "invalid" });
    expect(parseCompact("/compactx")).toBeNull();
  });

  it("keeps a single reserved command list that derives help and unknown-command text", () => {
    expect(DIRECT_RESERVED_COMMANDS).toContain("/cmd");
    expect(DIRECT_RESERVED_COMMANDS).toContain("/compact");
    expect(DIRECT_RESERVED_COMMANDS).toContain("/agent");
    expect(isDirectReservedCommand("/cmd")).toBe(true);
    expect(isDirectReservedCommand("/review")).toBe(false);
    const fromEntries = DIRECT_COMMAND_HELP_ENTRIES.flatMap((entry) =>
      entry.names.map((name) => `/${name}`),
    );
    expect(
      [...DIRECT_RESERVED_COMMANDS].sort(),
      "help entries and reserved dispatch list drifted",
    ).toEqual([...fromEntries].sort());
    const lines = directCommandHelpLines();
    expect(lines.join("\n")).toContain("/cmd");
    expect(lines.join("\n")).toContain("/compact");
    const unknown = directUnknownCommandText();
    expect(unknown).toContain("/help");
    expect(unknown).toContain("/cmd");
    for (const name of DIRECT_RESERVED_COMMANDS.filter((n) => n !== "/?")) {
      expect(unknown).toContain(name);
    }
  });
});
