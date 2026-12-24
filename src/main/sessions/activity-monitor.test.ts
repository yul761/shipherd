import { appendFileSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ActivityEvent } from "../../shared/activity";
import type { Feature, Session, Ticket } from "../../shared/types";
import { setLang } from "../i18n";
import { tempDir } from "../test-utils";
import { ACTIVITY_TICK_MS, ActivityMonitor, activityChange, activityIntervals, type ActivityDeps, deriveActivity, describeActivity } from "./activity-monitor";
import type { WatchFn } from "./transcript-watch";
import { TranscriptHub } from "./transcript-hub";
import { applyEntry, newTranscriptState } from "./activity-parse";
import { stripAnsi } from "./pty-manager";
import { dialogOnScreen, permissionOnScreen } from "./screen";
import type { StuckInput } from "./stuck-judge";
import { STUCK_CHECK_MS, type StuckVerdict } from "./stuck-tracker";

const AT = "2026-10-31T10:00:00.000Z";
const AT_MS = Date.parse(AT);

const toolUse = (id: string, name: string, input: Record<string, unknown> = {}) => ({
  type: "assistant",
  timestamp: AT,
  message: { stop_reason: "tool_use", content: [{ type: "tool_use", id, name, input }] },
});
const toolResult = (id: string) => ({ type: "user", timestamp: AT, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] } });
const endTurn = () => ({ type: "assistant", timestamp: AT, message: { stop_reason: "end_turn", content: [{ type: "text", text: "done" }] } });
const interrupted = (text = "[Request interrupted by user]") => ({ type: "user", timestamp: AT, message: { role: "user", content: [{ type: "text", text }] } });
const thinking = () => ({ type: "assistant", timestamp: AT, message: { stop_reason: null, content: [{ type: "text", text: "hmm" }] } });
const backgroundStarted = (toolId: string, taskId: string, file: string) => ({
  type: "user",
  timestamp: AT,
  toolUseResult: { backgroundTaskId: taskId },
  message: { role: "user", content: [{ type: "tool_result", tool_use_id: toolId, content: `Command running in background with ID: b1. Output is being written to: ${file}. You will be notified when it completes \u2014 do not poll that file or sleep while waiting.` }] },
});
const backgroundDone = (taskId: string) => ({
  type: "queue-operation",
  operation: "enqueue",
  content: `<task-notification><task-id>${taskId}</task-id><status>completed</status></task-notification>`,
});

const flush = () => new Promise((r) => setImmediate(r));
const row = (id: string, over: Partial<Session> = {}): Session => ({
  id, ticketKey: "DMS-1", cwd: "/work", origin: "shipherd", gitBranch: null, firstPrompt: null, lastActivityAt: null, waitingForInput: false,
  replacedBy: null, dismissed: false, createdAt: 1, repoId: 1, coordinator: false, spawnedBy: null, featureId: null, fixesSession: null, model: null, shipherd: false, lessonRunId: null, ...over,
});

/** 假的依赖：session、ticket、feature 是内存表，transcript 和输出文件是真的临时文件。 */
function harness(over: Partial<ActivityDeps> = {}) {
  const dir = tempDir("shipherd-activity-");
  const heads = new Map<string, Session>();
  const open = new Set<string>();
  const screens = new Map<string, string>();
  const tickets = new Map<string, Pick<Ticket, "featureId" | "archivedAt">>([
    ["DMS-1", { featureId: 7, archivedAt: null }],
    ["DMS-2", { featureId: 7, archivedAt: null }],
    ["DMS-3", { featureId: 7, archivedAt: null }],
    ["SOLO-1", { featureId: null, archivedAt: null }],
  ]);
  const features = new Map<number, Pick<Feature, "archivedAt">>([[7, { archivedAt: null }]]);
  const judgeCalls: StuckInput[] = [];
  const judgeResults: ((v: StuckVerdict | null) => void)[] = [];
  const stuckInfos: unknown[] = [];
  const cpuPids: number[] = [];
  /** 每次读进程树时问的后台命令。 */
  const procCommands: string[][] = [];
  const logs: string[] = [];
  let notifications = 0;
  let cpu: number | null = 100;
  /** 进程树里还有没有后台命令的 shell；默认读不到（照旧算在跑）。 */
  let shell: boolean | null = null;
  let openedAt = 0;
  let clock = 1_000_000;

  const deps: ActivityDeps = {
    sessions: { head: (id) => heads.get(id) ?? null },
    tickets: { get: (key) => (tickets.get(key) as Ticket | undefined) ?? null },
    features: { get: (id) => (features.get(id) as Feature | undefined) ?? null },
    pty: {
      openIds: () => [...open],
      snapshot: (id) => Promise.resolve({ data: screens.get(id) ?? "", exitCode: null }),
      pid: (id) => (open.has(id) ? 4000 : null),
      openedAt: () => openedAt,
      permissionShowing: (id) => permissionOnScreen(stripAnsi(screens.get(id) ?? "").split("\n")),
      startupDialogShowing: (id) => dialogOnScreen(stripAnsi(screens.get(id) ?? "").split("\n")),
    },
    transcriptFile: (id) => join(dir, `${id}.jsonl`),
    tasksDir: () => join(dir, "tasks"),
    judge: (input) => {
      judgeCalls.push(input);
      return new Promise((resolve) => judgeResults.push(resolve));
    },
    notify: () => notifications++,
    onStuck: (info) => stuckInfos.push(info),
    now: () => clock,
    procTree: async (pid, commands) => {
      cpuPids.push(pid);
      procCommands.push(commands);
      return { cpuMs: cpu, liveShell: commands.length ? shell : null };
    },
    log: (m, e) => logs.push(`${m} ${e instanceof Error ? e.message : ""}`),
    // 默认不挂真的 fs.watch：只靠测试自己调 tick（实况窗口的测试注入假的 watch）。
    watch: null,
    ...over,
  };
  const monitor = new ActivityMonitor(deps);

  const transcript = (id: string, ...entries: unknown[]) => {
    appendFileSync(join(dir, `${id}.jsonl`), entries.map((e) => `${JSON.stringify(e)}\n`).join(""));
  };
  const openSession = (id: string, over: Partial<Session> = {}) => {
    heads.set(id, row(id, over));
    open.add(id);
  };
  /** 跑 n 次检查（每次隔一个检查间隔）：第一次是基线，之后两次没变化才算可疑。 */
  const checks = async (n: number) => {
    for (let i = 0; i < n; i++) {
      clock += STUCK_CHECK_MS;
      await monitor.tick(clock);
    }
  };
  /** 电脑睡了一觉：隔这么久才有下一次 tick。 */
  const sleep = async (ms: number) => {
    clock += ms;
    await monitor.tick(clock);
  };
  /** 再过一个活动刷新周期（不到检查间隔）。 */
  const beat = async () => {
    clock += ACTIVITY_TICK_MS;
    await monitor.tick(clock);
  };

  return {
    dir, deps, monitor, heads, open, screens, tickets, features, judgeCalls, judgeResults, stuckInfos, cpuPids, procCommands, logs, transcript, openSession, checks, beat, sleep,
    notifications: () => notifications,
    setClock: (v: number) => (clock = v),
    setCpu: (v: number | null) => (cpu = v),
    setShell: (v: boolean | null) => (shell = v),
    setOpenedAt: (v: number) => (openedAt = v),
    /** 一个在跑的前台命令：这一轮没结束，满足检测条件。 */
    busy: (id: string) => transcript(id, toolUse(`${id}-t`, "Bash", { command: "pnpm lint" })),
  };
}

/** 真实布局：子 agent 的 transcript 在别处，tasks 目录里只有指向它的符号链接。返回链接的目标。 */
function subagentFile(h: ReturnType<typeof harness>, name: string): string {
  const tasks = join(h.dir, "tasks");
  const real = join(h.dir, "subagents");
  mkdirSync(tasks, { recursive: true });
  mkdirSync(real, { recursive: true });
  const target = join(real, `agent-${name}.jsonl`);
  writeFileSync(target, "{}\n");
  symlinkSync(target, join(tasks, `${name}.output`));
  return target;
}

/** 一个在跑的 Agent 工具；开始时间用现在，这样链接目标算在它开始之后写的。 */
function agentRunning(h: ReturnType<typeof harness>, id: string, tool = "Agent"): void {
  h.openSession(id);
  h.transcript(id, { ...toolUse(`${id}-a`, tool, { prompt: "read the code" }), timestamp: new Date().toISOString() });
}

const stateOf = (...entries: unknown[]) => {
  const s = newTranscriptState();
  for (const e of entries) applyEntry(s, e);
  return s;
};

afterEach(() => {
  setLang("zh");
  vi.useRealTimers();
});

describe("deriveActivity", () => {
  it.each([
    ["Edit", { file_path: "/a/b/foo.ts" }, "edit", "foo.ts"],
    ["Write", { file_path: "/a/new.ts" }, "edit", "new.ts"],
    ["NotebookEdit", { notebook_path: "/a/n.ipynb" }, "edit", "n.ipynb"],
    ["Read", { file_path: "/a/foo.ts" }, "read", null],
    ["Grep", { pattern: "x" }, "read", null],
    ["Glob", { pattern: "*" }, "read", null],
    ["Bash", { command: "git push origin main" }, "push", "git push origin main"],
    ["Bash", { command: "gh run watch 123" }, "ci", "gh run watch 123"],
    ["Bash", { command: "pnpm test" }, "test", "pnpm test"],
    ["Bash", { command: "ls -la" }, "command", "ls -la"],
    ["Agent", { prompt: "x" }, "agent", null],
    ["Task", { prompt: "x" }, "agent", null],
    ["WebFetch", { url: "https://x" }, "command", "WebFetch"],
  ])("classifies %s %j", (name, input, kind, detail) => {
    const a = deriveActivity(stateOf(toolUse("t", name, input)), false);
    expect(a).toMatchObject({ kind, detail, background: false, startedAt: AT_MS, eligible: true });
  });

  it("cuts the name of an unknown tool to 40 characters", () => {
    expect(deriveActivity(stateOf(toolUse("t", "x".repeat(60))), false).detail).toHaveLength(40);
  });

  it("is thinking while the turn is open with nothing running", () => {
    expect(deriveActivity(stateOf(thinking()), false)).toMatchObject({ kind: "thinking", detail: null, startedAt: null, eligible: true });
  });

  it("is waiting when the turn ended", () => {
    expect(deriveActivity(stateOf(thinking(), endTurn()), false)).toMatchObject({ kind: "waiting", background: false, eligible: false });
  });

  it("is waiting with an empty transcript", () => {
    expect(deriveActivity(newTranscriptState(), false)).toMatchObject({ kind: "waiting", eligible: false });
  });

  it("reports approval over a running tool, and an approval is not eligible", () => {
    expect(deriveActivity(stateOf(toolUse("t", "Bash", { command: "rm x" })), true)).toMatchObject({ kind: "approval", detail: null, startedAt: null, eligible: false });
  });

  it.each(["AskUserQuestion", "ExitPlanMode"])("treats %s as waiting on you, keeping when it started", (name) => {
    expect(deriveActivity(stateOf(toolUse("t", name, { question: "x" })), false)).toMatchObject({ kind: "approval", detail: null, background: false, startedAt: AT_MS, eligible: false });
  });

  it("keeps a question ineligible while a background command runs", () => {
    const s = stateOf(toolUse("t1", "Bash", { command: "pnpm test", run_in_background: true }), backgroundStarted("t1", "a", "/x/a.output"), toolUse("t2", "AskUserQuestion"));
    expect(deriveActivity(s, false)).toMatchObject({ kind: "approval", background: false, eligible: false });
  });

  it("shows the newest background command once the turn ended, and counts it as eligible", () => {
    const s = stateOf(
      toolUse("t1", "Bash", { command: "pnpm test", run_in_background: true }),
      backgroundStarted("t1", "a", "/x/a.output"),
      { ...toolUse("t2", "Bash", { command: "git push", run_in_background: true }), timestamp: "2026-10-31T10:05:00.000Z" },
      backgroundStarted("t2", "b", "/x/b.output"),
      endTurn(),
    );
    expect(deriveActivity(s, false)).toMatchObject({ kind: "push", detail: "git push", background: true, startedAt: Date.parse("2026-10-31T10:05:00.000Z"), eligible: true });
  });

  it("prefers a running tool over a background command", () => {
    const s = stateOf(toolUse("t1", "Bash", { command: "git push" }), backgroundStarted("t1", "a", "/x/a.output"), toolUse("t2", "Edit", { file_path: "/a/b.ts" }));
    expect(deriveActivity(s, false)).toMatchObject({ kind: "edit", detail: "b.ts", background: false });
  });

  it("goes back to waiting when the background command finished", () => {
    const s = stateOf(toolUse("t1", "Bash", { command: "git push" }), backgroundStarted("t1", "a", "/x/a.output"), endTurn(), backgroundDone("a"));
    expect(deriveActivity(s, false)).toMatchObject({ kind: "waiting", background: false, eligible: false });
  });
});

describe("ActivityMonitor activity", () => {
  it("reads the terminal's session, and nothing for a session without a terminal", async () => {
    const h = harness();
    h.openSession("s1");
    h.heads.set("closed", row("closed"));
    h.transcript("s1", toolUse("t1", "Edit", { file_path: "/a/foo.ts" }));
    h.transcript("closed", toolUse("t2", "Edit", { file_path: "/a/bar.ts" }));
    await h.checks(1);
    expect(h.monitor.get("s1")).toMatchObject({ sessionId: "s1", kind: "edit", detail: "foo.ts", background: false, startedAt: AT_MS, stuck: false, reason: null, action: null, lastOutput: [] });
    expect(h.monitor.get("closed")).toBeNull();
  });

  it("a startup dialog shows as approval (startup) before any turn or transcript exists (BTL-262 review)", async () => {
    const h = harness();
    h.openSession("s1");
    h.screens.set("s1", "New MCP server found in .mcp.json: jira\n❯ 1. Use this and all future MCP servers in this project");
    await h.beat();
    expect(h.monitor.get("s1")).toMatchObject({ kind: "approval", prompt: "startup" });
    expect(describeActivity(h.monitor.get("s1")!)).toContain("MCP");
    h.screens.set("s1", "> ");
    await h.beat();
    expect(h.monitor.get("s1")?.kind).toBe("waiting");
    expect(h.monitor.get("s1")?.prompt).toBeUndefined();
  });

  it("shows approval from the terminal text, and the transcript state again afterwards", async () => {
    const h = harness();
    h.openSession("s1");
    h.busy("s1");
    h.screens.set("s1", "Bash command\n\x1b[1mDo you want to proceed?\x1b[0m\n1. Yes");
    await h.beat();
    expect(h.monitor.get("s1")?.kind).toBe("approval");
    h.screens.set("s1", "running");
    await h.beat();
    expect(h.monitor.get("s1")?.kind).toBe("command");
  });

  it("shows the background command after the turn ends, then waiting when it finishes", async () => {
    const h = harness();
    const out = join(h.dir, "bg.output");
    writeFileSync(out, "step 1\nstep 2\n");
    h.openSession("s1");
    h.transcript("s1", toolUse("t1", "Bash", { command: "git push origin x", run_in_background: true }), backgroundStarted("t1", "b1", out), endTurn());
    await h.beat();
    expect(h.monitor.get("s1")).toMatchObject({ kind: "push", detail: "git push origin x", background: true, lastOutput: ["step 1", "step 2"] });

    h.transcript("s1", backgroundDone("b1"));
    await h.beat();
    expect(h.monitor.get("s1")).toMatchObject({ kind: "waiting", background: false, lastOutput: [] });
  });

  it("falls back to <tasksDir>/<taskId>.output when the tool result has no path", async () => {
    const h = harness();
    mkdirSync(join(h.dir, "tasks"));
    writeFileSync(join(h.dir, "tasks", "b1.output"), "from tasks dir\n");
    h.openSession("s1");
    const noPath = { type: "user", timestamp: AT, toolUseResult: { backgroundTaskId: "b1" }, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "Command running in background with ID: b1." }] } };
    h.transcript("s1", toolUse("t1", "Bash", { command: "git push origin x", run_in_background: true }), noPath, endTurn());
    await h.beat();
    expect(h.monitor.get("s1")).toMatchObject({ background: true, lastOutput: ["from tasks dir"] });
  });

  it("keeps the last 6 lines of a foreground command's output file", async () => {
    const h = harness();
    mkdirSync(join(h.dir, "tasks"));
    writeFileSync(join(h.dir, "tasks", "x.output"), Array.from({ length: 9 }, (_, i) => `line ${i}`).join("\n"));
    h.openSession("s1");
    // tool_use 的时间用现在，这样文件算在它开始之后写的
    h.transcript("s1", { ...toolUse("t1", "Bash", { command: "pnpm build" }), timestamp: new Date().toISOString() });
    await h.beat();
    expect(h.monitor.get("s1")?.lastOutput).toEqual(["line 3", "line 4", "line 5", "line 6", "line 7", "line 8"]);
  });

  it("returns the end of the output as text, at most 4096 bytes without cutting a character, and \"\" when unseen", async () => {
    const h = harness();
    mkdirSync(join(h.dir, "tasks"));
    writeFileSync(join(h.dir, "tasks", "x.output"), `${"界".repeat(3000)}\nlast line`);
    h.openSession("s1");
    h.transcript("s1", { ...toolUse("t1", "Bash", { command: "pnpm build" }), timestamp: new Date().toISOString() });
    expect(await h.monitor.output("s1")).toBe("");
    await h.beat();
    const out = await h.monitor.output("s1");
    expect(Buffer.byteLength(out)).toBeLessThanOrEqual(4096);
    expect(out.endsWith("last line")).toBe(true);
    expect(out).not.toContain("\ufffd");
    expect(await h.monitor.output("nope")).toBe("");
  });

  describe("a turn cut off with its claude process (BTL-329)", () => {
    const user = (text: string, timestamp = AT) => ({ type: "user", timestamp, message: { role: "user", content: text } });
    const LATER = new Date(AT_MS + 60_000).toISOString();

    it.each([
      ["a prompt with no reply", [user("go")]],
      ["a half-finished reply", [user("go"), thinking()]],
      ["a running tool", [user("go"), toolUse("t1", "Bash", { command: "pnpm test" })]],
      ["a question to the user", [user("go"), toolUse("t1", "AskUserQuestion")]],
    ])("is over once the session is reopened: %s", async (_name, entries) => {
      const h = harness();
      h.setOpenedAt(AT_MS + 1000);
      h.openSession("s1");
      h.transcript("s1", ...entries);
      await h.monitor.tick(AT_MS + 2000);
      expect(h.monitor.get("s1")).toMatchObject({ kind: "waiting", detail: null, startedAt: null });
      // 那一轮没说完：最后一条回复不能当作说完了的话。
      expect(h.monitor.turnClosed("s1")).toBe(false);
    });

    // 真的 claude --resume 时补写的两条（2.1.332–2.1.339 的 transcript）：时间比终端打开晚，但没有新的一轮。
    const filler = { type: "assistant", timestamp: LATER, isApiErrorMessage: false, message: { model: "<synthetic>", stop_reason: "stop_sequence", content: [{ type: "text", text: "No response requested." }] } };
    const leftover = {
      ...user("<task-notification>\n<task-id>b1</task-id>\n<status>stopped</status>\n<summary>Background shell command didn't finish before the previous session ended</summary>\n</task-notification>", LATER),
      origin: { kind: "task-notification" }, queueTranscriptOnly: true,
    };
    const reply = (stop_reason: string) => ({ type: "assistant", timestamp: AT, message: { id: "msg_1", model: "claude-opus-5-5", stop_reason, content: [{ type: "text", text: "A or B?" }] } });

    it.each([
      ["a cut-off turn", [user("go"), thinking(), filler, leftover], true],
      ["a finished turn", [user("go"), reply("end_turn"), leftover], false],
    ])("what claude writes by itself on resume does not start a turn: after %s", async (_name, entries, cutOff) => {
      const h = harness();
      h.setOpenedAt(AT_MS + 1000);
      h.openSession("s1");
      h.transcript("s1", ...entries);
      await h.monitor.tick(AT_MS + 61_000);
      expect(h.monitor.get("s1")).toMatchObject({ kind: "waiting", limit: null });
      expect(h.monitor.turnCutOff("s1")).toBe(cutOff);
      h.transcript("s1", user("again", LATER));
      await h.monitor.tick(AT_MS + 62_000);
      expect(h.monitor.get("s1")).toMatchObject({ kind: "thinking" });
      expect(h.monitor.turnCutOff("s1")).toBe(false);
    });

    it("a notification that does go to the model still starts a turn", async () => {
      const h = harness();
      h.setOpenedAt(AT_MS + 1000);
      h.openSession("s1");
      h.transcript("s1", user("go"), reply("end_turn"), { ...leftover, queueTranscriptOnly: undefined });
      await h.monitor.tick(AT_MS + 61_000);
      expect(h.monitor.get("s1")).toMatchObject({ kind: "thinking" });
    });

    it("is still running when it began in the terminal that is open now", async () => {
      const h = harness();
      h.setOpenedAt(AT_MS - 1000);
      h.openSession("s1");
      h.transcript("s1", user("go"));
      await h.monitor.tick(AT_MS + 2000);
      expect(h.monitor.get("s1")).toMatchObject({ kind: "thinking" });
      h.transcript("s1", toolUse("t1", "Bash", { command: "pnpm test" }));
      await h.monitor.tick(AT_MS + 3000);
      expect(h.monitor.get("s1")).toMatchObject({ kind: "test" });
    });

    it("does not hide the next turn, whether the user or claude starts it", async () => {
      for (const [entry, kind] of [[user("again", LATER), "thinking"], [{ ...toolUse("t2", "Bash", { command: "git push" }), timestamp: LATER }, "push"]] as const) {
        const h = harness();
        h.setOpenedAt(AT_MS + 1000);
        h.openSession("s1");
        h.transcript("s1", user("go"), thinking());
        await h.monitor.tick(AT_MS + 2000);
        expect(h.monitor.get("s1")).toMatchObject({ kind: "waiting" });
        h.transcript("s1", entry);
        await h.monitor.tick(AT_MS + 61_000);
        expect(h.monitor.get("s1")).toMatchObject({ kind });
      }
    });
  });

  it("does not take a background task's file for the foreground command's output", async () => {
    const h = harness();
    mkdirSync(join(h.dir, "tasks"));
    const bg = join(h.dir, "tasks", "b1.output");
    writeFileSync(bg, "background line\n");
    const now = new Date().toISOString();
    h.openSession("s1");
    h.transcript("s1", toolUse("t1", "Bash", { command: "git push", run_in_background: true }), backgroundStarted("t1", "b1", bg), { ...toolUse("t2", "Bash", { command: "sleep 9" }), timestamp: now });
    await h.beat();
    expect(h.monitor.get("s1")).toMatchObject({ detail: "sleep 9", lastOutput: [] });
  });

  it("falls back to the command alone when the output file and the transcript are missing", async () => {
    const h = harness();
    h.openSession("s1");
    h.openSession("s2");
    h.transcript("s1", toolUse("t1", "Bash", { command: "git push", run_in_background: true }), backgroundStarted("t1", "b1", join(h.dir, "gone.output")), endTurn());
    await h.beat();
    expect(h.monitor.get("s1")).toMatchObject({ kind: "push", background: true, lastOutput: [] });
    expect(h.monitor.get("s2")).toMatchObject({ kind: "waiting", lastOutputAt: null });
    expect(h.logs).toEqual([]);
  });

  it("gives the end of a running session's last reply, at most 500 characters, and null when unseen", async () => {
    const h = harness();
    h.openSession("s1");
    await h.beat();
    expect(h.monitor.lastReply("s1")).toBeNull();
    const long = `${"前".repeat(600)}要我关掉吗？`;
    h.transcript("s1", { type: "assistant", timestamp: AT, message: { stop_reason: "end_turn", content: [{ type: "text", text: long }] } });
    await h.beat();
    expect(h.monitor.lastReply("s1")).toBe(long.slice(-500));
    expect(h.monitor.lastReply("nope")).toBeNull();
    h.open.delete("s1");
    await h.beat();
    expect(h.monitor.lastReply("s1")).toBeNull();
  });

  it("gives the whole last reply with its message id and time", async () => {
    const h = harness();
    h.openSession("s1");
    await h.beat();
    expect(h.monitor.lastReplyOf("s1")).toBeNull();
    const long = `${"前".repeat(600)}要我关掉吗？`;
    h.transcript("s1", { type: "assistant", timestamp: AT, message: { id: "msg_1", stop_reason: "end_turn", content: [{ type: "text", text: long }] } });
    await h.beat();
    expect(h.monitor.lastReplyOf("s1")).toEqual({ id: "msg_1", text: long, at: Date.parse(AT) });
    expect(h.monitor.lastReplyOf("nope")).toBeNull();
    h.open.delete("s1");
    await h.beat();
    expect(h.monitor.lastReplyOf("s1")).toBeNull();
  });

  it("has no last reply to judge when the reply has no message id", async () => {
    const h = harness();
    h.openSession("s1");
    h.transcript("s1", { type: "assistant", timestamp: AT, message: { stop_reason: "end_turn", content: [{ type: "text", text: "要我关掉吗？" }] } });
    await h.beat();
    expect(h.monitor.lastReply("s1")).toBe("要我关掉吗？");
    expect(h.monitor.lastReplyOf("s1")).toBeNull();
  });

  it("turnClosed: true once the transcript shows the turn ended, false again on a new user prompt, and false before any transcript was read (BTL-279 fourth review)", async () => {
    const h = harness();
    h.openSession("s1");
    h.transcript("s1", endTurn());
    // 还没读过（没 tick）：不算结束。
    expect(h.monitor.turnClosed("s1")).toBe(false);
    expect(h.monitor.turnClosed("nope")).toBe(false);
    await h.beat();
    expect(h.monitor.turnClosed("s1")).toBe(true);
    // 用户又说了一句：新的一轮开着。
    h.transcript("s1", { type: "user", timestamp: AT, message: { role: "user", content: "再看一下" } });
    await h.beat();
    expect(h.monitor.turnClosed("s1")).toBe(false);
    h.transcript("s1", thinking());
    await h.beat();
    expect(h.monitor.turnClosed("s1")).toBe(false);
    h.transcript("s1", endTurn());
    await h.beat();
    expect(h.monitor.turnClosed("s1")).toBe(true);
    // 终端关了、不再跟着：不算结束。
    h.open.delete("s1");
    await h.beat();
    expect(h.monitor.turnClosed("s1")).toBe(false);
  });

  it("copes with no transcript file being found", async () => {
    const h = harness();
    h.deps.transcriptFile = () => null;
    h.openSession("s1");
    await h.beat();
    expect(h.monitor.get("s1")).toMatchObject({ kind: "waiting", lastOutput: [] });
  });

  it("moves lastOutputAt only when the transcript or the output grew", async () => {
    const h = harness();
    h.openSession("s1");
    h.busy("s1");
    await h.beat();
    const first = h.monitor.get("s1")!.lastOutputAt;
    expect(first).not.toBeNull();
    await h.beat();
    expect(h.monitor.get("s1")?.lastOutputAt).toBe(first);
    h.transcript("s1", toolResult("s1-t"));
    await h.beat();
    expect(h.monitor.get("s1")!.lastOutputAt).toBeGreaterThan(first!);
  });

  it("turnOutputAt moves with the transcript and the foreground command, not with a background task's output (BTL-279)", async () => {
    const h = harness();
    const out = join(h.dir, "bg.output");
    writeFileSync(out, "dev server up\n");
    h.openSession("s1");
    expect(h.monitor.turnOutputAt("s1")).toBeNull();
    h.transcript("s1", toolUse("t1", "Bash", { command: "pnpm dev", run_in_background: true }), backgroundStarted("t1", "b1", out), endTurn());
    await h.beat();
    const first = h.monitor.turnOutputAt("s1");
    expect(first).not.toBeNull();
    // 这一轮结束了，后台的 dev server 还在不停地写：活动的 lastOutputAt 跟着动（卡住检测要看），turnOutputAt 不动。
    // 不然空闲证据永远等不到「transcript 安静」，消息一直送不进去。
    await new Promise((r) => setTimeout(r, 5));
    appendFileSync(out, "GET / 200\n");
    await h.beat();
    expect(h.monitor.get("s1")!.lastOutputAt).toBeGreaterThan(first!);
    expect(h.monitor.turnOutputAt("s1")).toBe(first);
    await new Promise((r) => setTimeout(r, 5));
    h.transcript("s1", toolResult("s1-t"));
    await h.beat();
    expect(h.monitor.turnOutputAt("s1")).toBeGreaterThan(first!);
  });

  it("notifies only when the content changed", async () => {
    const h = harness();
    h.openSession("s1");
    h.busy("s1");
    await h.beat();
    expect(h.notifications()).toBe(1);
    await h.beat();
    await h.beat();
    expect(h.notifications()).toBe(1);
    h.transcript("s1", toolResult("s1-t"), toolUse("t2", "Edit", { file_path: "/a/b.ts" }));
    await h.beat();
    expect(h.notifications()).toBe(2);
  });

  it("notifies once per tick however many sessions changed", async () => {
    const h = harness();
    h.openSession("s1");
    h.openSession("s2");
    await h.beat();
    expect(h.notifications()).toBe(1);
  });

  it("refreshSession re-reads one session now and notifies when its activity changed", async () => {
    const h = harness();
    h.openSession("s1");
    h.openSession("s2");
    h.busy("s1");
    h.busy("s2");
    await h.beat();
    expect(h.notifications()).toBe(1);
    h.transcript("s1", toolResult("s1-t"), endTurn());
    h.transcript("s2", toolResult("s2-t"), endTurn());
    await h.monitor.refreshSession("s1");
    expect(h.monitor.get("s1")?.kind).toBe("waiting");
    // 只读了 s1。
    expect(h.monitor.get("s2")?.kind).toBe("command");
    expect(h.notifications()).toBe(2);
    await h.monitor.refreshSession("s1");
    expect(h.notifications()).toBe(2);
  });

  it("refreshSession does nothing for a session it does not track", async () => {
    const h = harness();
    h.openSession("s1");
    await h.monitor.refreshSession("s1");
    expect(h.monitor.get("s1")).toBeNull();
    expect(h.notifications()).toBe(0);
  });

  it("refreshSession and a tick at the same time read the new part of the transcript once", async () => {
    const h = harness();
    h.openSession("s1");
    h.transcript("s1", toolUse("t1", "Edit", { file_path: "/a/foo.ts" }));
    await h.beat();
    h.transcript("s1", toolResult("t1"));
    await Promise.all([h.monitor.refreshSession("s1"), h.beat()]);
    // 同一段读了两遍的话读到的位置会多走一段，接下来这条长的就从半中间读起、整条丢掉。
    h.transcript("s1", toolUse("t2", "Edit", { file_path: `/a/${"x".repeat(2000)}.ts` }));
    await h.beat();
    expect(h.monitor.get("s1")).toMatchObject({ kind: "edit", detail: `${"x".repeat(2000)}.ts` });
  });

  it("forgets a session whose terminal exited", async () => {
    const h = harness();
    h.openSession("s1");
    h.busy("s1");
    await h.beat();
    h.open.delete("s1");
    const before = h.notifications();
    await h.beat();
    expect(h.monitor.get("s1")).toBeNull();
    expect(h.notifications()).toBe(before + 1);
  });

  it("follows /clear: the new head takes over and the old id is gone", async () => {
    const h = harness();
    h.openSession("s1");
    h.busy("s1");
    await h.beat();
    // 终端还是 s1 那个，head 换成了 s2
    h.heads.set("s1", row("s2"));
    h.transcript("s2", toolUse("t9", "Edit", { file_path: "/a/after.ts" }));
    await h.beat();
    expect(h.monitor.get("s1")).toBeNull();
    expect(h.monitor.get("s2")).toMatchObject({ sessionId: "s2", kind: "edit", detail: "after.ts" });
  });

  it("does not let one bad session stop the others", async () => {
    const h = harness();
    const original = h.deps.transcriptFile;
    h.deps.transcriptFile = (id) => {
      if (id === "bad") throw new Error("boom");
      return original(id);
    };
    h.openSession("bad");
    h.openSession("s1");
    h.busy("s1");
    await h.beat();
    expect(h.monitor.get("s1")?.kind).toBe("command");
    expect(h.logs.join()).toContain("bad");
  });
});

describe("ActivityMonitor stuck detection scope", () => {
  const judgedNever = async (h: ReturnType<typeof harness>, id: string) => {
    h.busy(id);
    await h.checks(6);
    expect(h.judgeCalls).toEqual([]);
    // 活动照常读取，只是没检查
    expect(h.monitor.get(id)).toMatchObject({ kind: "command", stuck: null, reason: null, action: null });
  };

  const judgedOnce = async (h: ReturnType<typeof harness>, id: string) => {
    h.busy(id);
    await h.checks(3);
    expect(h.judgeCalls.length).toBeGreaterThan(0);
    expect(h.monitor.get(id)?.stuck).not.toBeNull();
  };

  it("checks a standalone ticket's session", async () => {
    const h = harness();
    h.openSession("s1", { ticketKey: "SOLO-1" });
    await judgedOnce(h, "s1");
  });

  it("checks a session without a ticket", async () => {
    const h = harness();
    h.openSession("s1", { ticketKey: null });
    await judgedOnce(h, "s1");
  });

  it("checks the feature coordinator and reports its feature", async () => {
    const h = harness();
    h.openSession("s1", { ticketKey: null, coordinator: true, featureId: 7 });
    await judgedOnce(h, "s1");
    h.judgeResults[0]({ stuck: true, reason: "the hook hangs", action: "kill it" });
    await flush();
    expect(h.stuckInfos).toEqual([{ sessionId: "s1", ticketKey: null, featureId: 7, reason: "the hook hangs" }]);
  });

  it("checks a ticket coordinator", async () => {
    const h = harness();
    h.openSession("s1", { coordinator: true, repoId: null });
    await judgedOnce(h, "s1");
  });

  it("does not check a session that Shipherd did not start", async () => {
    const h = harness();
    h.openSession("s1", { origin: "discovered" });
    await judgedNever(h, "s1");
  });

  it("does not check a fix session", async () => {
    const h = harness();
    h.openSession("s1", { fixesSession: "stuck-one" });
    await judgedNever(h, "s1");
  });

  it("lesson sessions are not judged", async () => {
    const h = harness();
    h.openSession("s1", { ticketKey: null, repoId: null, lessonRunId: 4 });
    await judgedNever(h, "s1");
  });

  it("does not check a ticket of an archived feature", async () => {
    const h = harness();
    h.features.set(7, { archivedAt: 5 });
    h.openSession("s1");
    await judgedNever(h, "s1");
  });

  it("does not check an archived ticket, which has no row to mark", async () => {
    const h = harness();
    h.tickets.set("DMS-1", { featureId: 7, archivedAt: 5 });
    h.openSession("s1");
    await judgedNever(h, "s1");
  });

  it("does not check a coordinator of an archived feature", async () => {
    const h = harness();
    h.features.set(7, { archivedAt: 5 });
    h.openSession("s1", { ticketKey: null, coordinator: true, featureId: 7 });
    await judgedNever(h, "s1");
  });

  it("does not spend a ps on a session outside the scope", async () => {
    const h = harness();
    h.openSession("s1", { fixesSession: "stuck-one" });
    h.busy("s1");
    await h.checks(3);
    expect(h.cpuPids).toEqual([]);
  });

  it("reports false, not null, for a ticket session in scope", async () => {
    const h = harness();
    h.openSession("s1");
    await h.beat();
    expect(h.monitor.get("s1")?.stuck).toBe(false);
  });
});

describe("ActivityMonitor stuck detection", () => {
  it("asks the judge after a baseline and two unchanged checks", async () => {
    const h = harness();
    h.openSession("s1");
    h.busy("s1");
    await h.checks(2);
    expect(h.judgeCalls).toEqual([]);
    await h.checks(1);
    expect(h.judgeCalls).toHaveLength(1);
  });

  it("samples every 3 minutes, not every tick", async () => {
    const h = harness();
    h.openSession("s1");
    h.busy("s1");
    await h.checks(1);
    for (let i = 0; i < 17; i++) await h.beat();
    expect(h.cpuPids).toEqual([4000]);
    await h.beat();
    expect(h.cpuPids).toEqual([4000, 4000]);
    for (let i = 0; i < 17; i++) await h.beat();
    expect(h.judgeCalls).toEqual([]);
    await h.beat();
    expect(h.judgeCalls).toHaveLength(1);
  });

  it("does not check a session that waits for a reply", async () => {
    const h = harness();
    h.openSession("s1");
    h.transcript("s1", thinking(), endTurn());
    await h.checks(5);
    expect(h.judgeCalls).toEqual([]);
  });

  it("does not check a session at a permission prompt", async () => {
    const h = harness();
    h.openSession("s1");
    h.busy("s1");
    h.screens.set("s1", "Do you want to proceed?\n ❯ 1. Yes");
    await h.checks(5);
    expect(h.judgeCalls).toEqual([]);
    expect(h.monitor.get("s1")?.kind).toBe("approval");
  });

  it.each(["AskUserQuestion", "ExitPlanMode"])("does not check a session waiting in %s, nor spend a ps on it", async (name) => {
    const h = harness();
    h.openSession("s1");
    h.transcript("s1", toolUse("t1", name));
    await h.checks(5);
    expect(h.judgeCalls).toEqual([]);
    expect(h.cpuPids).toEqual([]);
    expect(h.monitor.get("s1")).toMatchObject({ kind: "approval", stuck: false });
  });

  it("starts from a new baseline once the question is answered", async () => {
    const h = harness();
    h.openSession("s1");
    h.transcript("s1", toolUse("t1", "AskUserQuestion"));
    await h.checks(5);
    h.transcript("s1", toolResult("t1"), toolUse("t2", "Bash", { command: "pnpm lint" }));
    await h.checks(2);
    expect(h.judgeCalls).toEqual([]);
    await h.checks(1);
    expect(h.judgeCalls).toHaveLength(1);
  });

  it("does not check a session showing the plan prompt", async () => {
    const h = harness();
    h.openSession("s1");
    h.busy("s1");
    h.screens.set("s1", "Ready to code?\n\x1b[1mWould you like to proceed?\x1b[0m\n❯ 1. Yes, and auto-accept edits");
    await h.checks(5);
    expect(h.judgeCalls).toEqual([]);
    expect(h.monitor.get("s1")?.kind).toBe("approval");
  });

  describe("a running subagent", () => {
    it.each(["Agent", "Task"])("does not turn suspicious while %s writes its transcript, and does once it stops", async (tool) => {
      const h = harness();
      const target = subagentFile(h, "a");
      agentRunning(h, "s1", tool);
      for (let i = 0; i < 6; i++) {
        appendFileSync(target, "more\n");
        await h.checks(1);
      }
      expect(h.judgeCalls).toEqual([]);
      await h.checks(1);
      expect(h.judgeCalls).toEqual([]);
      await h.checks(1);
      expect(h.judgeCalls).toHaveLength(1);
    });

    it("counts its growth as output", async () => {
      const h = harness();
      const target = subagentFile(h, "a");
      agentRunning(h, "s1");
      await h.beat();
      const first = h.monitor.get("s1")!.lastOutputAt;
      await h.beat();
      expect(h.monitor.get("s1")?.lastOutputAt).toBe(first);
      appendFileSync(target, "more\n");
      await h.beat();
      expect(h.monitor.get("s1")!.lastOutputAt).toBeGreaterThan(first!);
    });

    it("clears the mark as soon as a stalled subagent writes again", async () => {
      const h = harness();
      const target = subagentFile(h, "a");
      agentRunning(h, "s1");
      await h.checks(3);
      h.judgeResults[0]({ stuck: true, reason: "r", action: "a" });
      await flush();
      appendFileSync(target, "more\n");
      await h.beat();
      expect(h.monitor.get("s1")).toMatchObject({ stuck: false, reason: null, action: null });
    });

    it("counts each of several subagents, and skips a dangling link", async () => {
      const h = harness();
      const a = subagentFile(h, "a");
      const b = subagentFile(h, "b");
      symlinkSync(join(h.dir, "subagents", "agent-gone.jsonl"), join(h.dir, "tasks", "gone.output"));
      agentRunning(h, "s1");
      appendFileSync(a, "a is done\n");
      for (let i = 0; i < 6; i++) {
        appendFileSync(b, "more\n");
        await h.checks(1);
      }
      expect(h.judgeCalls).toEqual([]);
      await h.checks(2);
      expect(h.judgeCalls).toHaveLength(1);
      expect(h.logs).toEqual([]);
    });

    it("does not change what the activity shows", async () => {
      const h = harness();
      const target = subagentFile(h, "a");
      appendFileSync(target, "secret transcript line\n");
      agentRunning(h, "s1");
      await h.checks(3);
      expect(h.monitor.get("s1")).toMatchObject({ kind: "agent", detail: null, background: false, lastOutput: [] });
      expect(await h.monitor.output("s1")).toBe("");
      expect(h.judgeCalls[0].lastOutput).toBe("");
    });

    it("keeps showing a background command's output next to it", async () => {
      const h = harness();
      const target = subagentFile(h, "a");
      const out = join(h.dir, "bg.output");
      writeFileSync(out, "from the command\n");
      h.openSession("s1");
      h.transcript("s1", toolUse("t1", "Bash", { command: "git push", run_in_background: true }), backgroundStarted("t1", "b1", out));
      h.transcript("s1", { ...toolUse("t2", "Agent"), timestamp: new Date().toISOString() });
      for (let i = 0; i < 4; i++) {
        appendFileSync(target, "more\n");
        await h.checks(1);
      }
      expect(h.monitor.get("s1")).toMatchObject({ kind: "agent", lastOutput: ["from the command"] });
      expect(h.judgeCalls).toEqual([]);
    });

    it("does not count the links while another tool runs", async () => {
      const h = harness();
      const target = subagentFile(h, "a");
      h.openSession("s1");
      h.transcript("s1", { ...toolUse("t1", "Bash", { command: "pnpm lint" }), timestamp: new Date().toISOString() });
      for (let i = 0; i < 3; i++) {
        appendFileSync(target, "more\n");
        await h.checks(1);
      }
      expect(h.judgeCalls).toHaveLength(1);
      expect(h.monitor.get("s1")?.lastOutput).toEqual([]);
    });
  });

  it("checks a session whose turn ended while a background command runs, until the command finishes", async () => {
    const h = harness();
    const out = join(h.dir, "bg.output");
    writeFileSync(out, "start\n");
    h.openSession("s1");
    h.transcript("s1", toolUse("t1", "Bash", { command: "git push", run_in_background: true }), backgroundStarted("t1", "b1", out), endTurn());
    await h.checks(3);
    expect(h.judgeCalls).toHaveLength(1);
    expect(h.judgeCalls[0]).toMatchObject({ activity: expect.stringContaining("git push"), lastOutput: "start" });
  });

  it("stops checking a session once its background command finished", async () => {
    const h = harness();
    h.openSession("s1");
    h.transcript("s1", toolUse("t1", "Bash", { command: "git push", run_in_background: true }), backgroundStarted("t1", "b1", join(h.dir, "bg.output")), endTurn());
    await h.checks(2);
    h.transcript("s1", backgroundDone("b1"));
    await h.checks(5);
    expect(h.judgeCalls).toEqual([]);
  });

  describe("a background task that must have ended (BTL-190)", () => {
    const pushInBackground = (h: ReturnType<typeof harness>, startedAt = AT) =>
      h.transcript("s1", { ...toolUse("t1", "Bash", { command: "git push", run_in_background: true }), timestamp: startedAt }, backgroundStarted("t1", "b1", join(h.dir, "bg.output")), endTurn());

    it("is dropped when it started before this terminal opened (replayed by --resume)", async () => {
      const h = harness();
      h.setOpenedAt(AT_MS + 60_000);
      h.openSession("s1");
      pushInBackground(h);
      await h.beat();
      expect(h.monitor.get("s1")).toMatchObject({ kind: "waiting", background: false, startedAt: null });
      await h.checks(5);
      expect(h.judgeCalls).toEqual([]);
      // 打开之后才开始的照常算
      h.transcript("s1", { ...toolUse("t2", "Bash", { command: "gh run watch 1", run_in_background: true }), timestamp: new Date(AT_MS + 120_000).toISOString() }, backgroundStarted("t2", "b2", join(h.dir, "b2.output")), endTurn());
      await h.beat();
      expect(h.monitor.get("s1")).toMatchObject({ kind: "ci", background: true });
    });

    it("is not shown and not stuck-eligible once the process tree has no shell for it", async () => {
      const h = harness();
      h.setShell(false);
      h.openSession("s1");
      pushInBackground(h);
      await h.beat();
      expect(h.procCommands[0]).toEqual(["git push"]);
      expect(h.monitor.get("s1")).toMatchObject({ kind: "waiting", background: false });
      await h.checks(5);
      expect(h.judgeCalls).toEqual([]);
      // 死掉的任务不再每次检查都去读进程树
      expect(h.procCommands).toHaveLength(1);
    });

    it("still counts while its shell is alive, and when the process tree can't be read", async () => {
      for (const alive of [true, null]) {
        const h = harness();
        h.setShell(alive);
        h.openSession("s1");
        pushInBackground(h);
        await h.beat();
        expect(h.monitor.get("s1")).toMatchObject({ kind: "push", background: true });
        await h.checks(3);
        expect(h.judgeCalls).toHaveLength(1);
      }
    });

    it("is checked again at the next stuck check, sharing one process-tree read with it", async () => {
      const h = harness();
      h.setShell(true);
      h.openSession("s1");
      pushInBackground(h);
      await h.checks(1);
      const reads = h.cpuPids.length;
      expect(reads).toBe(1);
      h.setShell(false);
      await h.beat();
      expect(h.cpuPids).toHaveLength(reads);
      expect(h.monitor.get("s1")).toMatchObject({ background: true });
      await h.checks(1);
      expect(h.cpuPids).toHaveLength(reads + 1);
      expect(h.monitor.get("s1")).toMatchObject({ kind: "waiting", background: false });
    });

    it("a new background task after a dead one is shown again until the tree says otherwise", async () => {
      const h = harness();
      h.setShell(false);
      h.openSession("s1");
      pushInBackground(h);
      await h.beat();
      expect(h.monitor.get("s1")).toMatchObject({ background: false });
      h.transcript("s1", toolUse("t2", "Bash", { command: "pnpm test", run_in_background: true }), backgroundStarted("t2", "b2", join(h.dir, "b2.output")), endTurn());
      await h.beat();
      expect(h.monitor.get("s1")).toMatchObject({ kind: "test", background: true });
    });
  });

  it("counts a growing output file, on any background task, as a change", async () => {
    const h = harness();
    const a = join(h.dir, "a.output");
    const b = join(h.dir, "b.output");
    writeFileSync(a, "a\n");
    writeFileSync(b, "b\n");
    h.openSession("s1");
    h.transcript("s1", toolUse("t1", "Bash", { command: "x", run_in_background: true }), backgroundStarted("t1", "a", a), toolUse("t2", "Bash", { command: "y", run_in_background: true }), backgroundStarted("t2", "b", b), endTurn());
    for (let i = 0; i < 5; i++) {
      appendFileSync(a, "more\n");
      await h.checks(1);
    }
    expect(h.judgeCalls).toEqual([]);
  });

  it("counts child CPU as a change", async () => {
    const h = harness();
    h.openSession("s1");
    h.busy("s1");
    for (let i = 0; i < 5; i++) {
      h.setCpu(i * 10_000);
      await h.checks(1);
    }
    expect(h.judgeCalls).toEqual([]);
  });

  it("gives the judge the session's facts, bounded from the end", async () => {
    setLang("en");
    const h = harness();
    const out = join(h.dir, "bg.output");
    writeFileSync(out, `first line\n${"中".repeat(3000)}\nlast line\n`);
    h.openSession("s1", { cwd: "/repo/x" });
    h.transcript("s1", toolUse("t1", "Bash", { command: "pnpm test", run_in_background: true }), backgroundStarted("t1", "b1", out), endTurn());
    h.screens.set("s1", `${"a".repeat(5000)}\x1b[31mtail end\x1b[0m`);
    await h.checks(3);
    const input = h.judgeCalls[0];
    expect(input.cwd).toBe("/repo/x");
    expect(input.activity).toBe("running tests pnpm test (background)");
    expect(input.childCpuQuiet).toBe(true);
    expect(input.minutes).toBe(6);
    expect(Buffer.byteLength(input.lastOutput, "utf8")).toBeLessThanOrEqual(4096);
    expect(input.lastOutput.endsWith("last line")).toBe(true);
    expect(input.lastOutput).not.toContain("first line");
    expect(input.lastOutput).not.toContain("�");
    expect(Buffer.byteLength(input.terminalTail, "utf8")).toBeLessThanOrEqual(2048);
    expect(input.terminalTail.endsWith("tail end")).toBe(true);
    expect(input.terminalTail).not.toContain("\x1b");
  });

  it("does not judge on an empty terminal when the terminal host is gone (BTL-300)", async () => {
    const h = harness({
      pty: {
        openIds: () => ["s1"],
        snapshot: () => Promise.reject(new Error("the terminal host is gone")),
        pid: () => 4000,
        openedAt: () => 0,
        permissionShowing: () => false,
        startupDialogShowing: () => false,
      },
    });
    h.openSession("s1");
    h.transcript("s1", toolUse("t1", "Bash", { command: "pnpm lint" }));
    await h.checks(3);
    await new Promise((r) => setImmediate(r));
    expect(h.judgeCalls).toEqual([]);
    expect(h.logs.some((l) => l.includes("the terminal host is gone"))).toBe(true);
  });

  it("describes the activity in the current language", async () => {
    const h = harness();
    h.openSession("s1");
    h.transcript("s1", toolUse("t1", "Bash", { command: "pnpm lint" }));
    await h.checks(3);
    expect(h.judgeCalls[0].activity).toBe("运行命令 pnpm lint");
  });

  it("tells the judge the child CPU was quiet since the last check, whatever the total is", async () => {
    for (const total of [0, 5_000_000]) {
      const h = harness();
      h.openSession("s1");
      h.busy("s1");
      h.setCpu(total);
      await h.checks(3);
      expect(h.judgeCalls[0].childCpuQuiet).toBe(true);
    }
  });

  it("measures the child CPU from the last check, not from the baseline", async () => {
    const h = harness();
    h.openSession("s1");
    h.busy("s1");
    // 每次都低于 2 秒：累计超过 2 秒也算安静
    for (const cpu of [1000, 2500, 4000]) {
      h.setCpu(cpu);
      await h.checks(1);
    }
    expect(h.judgeCalls[0].childCpuQuiet).toBe(true);
  });

  it("tells the judge the child CPU is unknown when ps fails now or failed at the last check", async () => {
    const now = harness();
    now.openSession("s1");
    now.busy("s1");
    now.setCpu(null);
    await now.checks(3);
    expect(now.judgeCalls[0].childCpuQuiet).toBeNull();

    const before = harness();
    before.openSession("s1");
    before.busy("s1");
    await before.checks(1);
    before.setCpu(null);
    await before.checks(1);
    before.setCpu(100);
    await before.checks(1);
    expect(before.judgeCalls[0].childCpuQuiet).toBeNull();
  });

  it("runs at most 2 judges at once, and the next one when a slot frees", async () => {
    const h = harness();
    for (const id of ["a", "b", "c"]) {
      h.openSession(id);
      h.busy(id);
    }
    await h.checks(3);
    expect(h.judgeCalls).toHaveLength(2);
    await h.beat();
    expect(h.judgeCalls).toHaveLength(2);

    h.judgeResults[0](null);
    await flush();
    await h.beat();
    expect(h.judgeCalls).toHaveLength(3);
  });

  it("does not let a judge hold up the activity refresh", async () => {
    const h = harness();
    h.openSession("s1");
    h.busy("s1");
    await h.checks(3);
    expect(h.judgeResults).toHaveLength(1);
    h.transcript("s1", toolUse("t2", "Edit", { file_path: "/a/b.ts" }));
    await h.beat();
    expect(h.monitor.get("s1")?.detail).toBe("b.ts");
  });

  it("does not start a second judge for a session already being judged", async () => {
    const h = harness();
    h.openSession("s1");
    h.busy("s1");
    await h.checks(5);
    expect(h.judgeCalls).toHaveLength(1);
  });

  it("drops a queued session that moved on before a slot freed", async () => {
    const h = harness();
    for (const id of ["a", "b", "c"]) {
      h.openSession(id);
      h.busy(id);
    }
    await h.checks(3);
    h.transcript("c", toolResult("c-t"));
    await h.beat();
    h.judgeResults[0](null);
    await flush();
    await h.beat();
    expect(h.judgeCalls).toHaveLength(2);
  });

  it("drops a queued session when a later check is no longer suspicious", async () => {
    const h = harness();
    for (const id of ["a", "b", "c"]) {
      h.openSession(id);
      h.busy(id);
    }
    await h.checks(3);
    expect(h.judgeCalls).toHaveLength(2);
    // 只有 CPU 动了：transcript 和输出都没长，c 还排着队
    h.setCpu(100_000);
    await h.checks(1);
    h.judgeResults[0](null);
    await flush();
    await h.beat();
    expect(h.judgeCalls).toHaveLength(2);
  });

  it("marks a session stuck and fires onStuck once", async () => {
    const h = harness();
    h.openSession("s1");
    h.busy("s1");
    await h.checks(3);
    const before = h.notifications();
    h.judgeResults[0]({ stuck: true, reason: "the hook hangs", action: "kill it" });
    await flush();
    expect(h.monitor.get("s1")).toMatchObject({ kind: "command", stuck: true, reason: "the hook hangs", action: "kill it" });
    expect(h.stuckInfos).toEqual([{ sessionId: "s1", ticketKey: "DMS-1", featureId: 7, reason: "the hook hangs" }]);
    expect(h.notifications()).toBe(before + 1);

    await h.checks(4);
    expect(h.judgeCalls).toHaveLength(1);
    expect(h.stuckInfos).toHaveLength(1);
  });

  it("does nothing on stuck: false and stays quiet for 10 minutes", async () => {
    const h = harness();
    h.openSession("s1");
    h.busy("s1");
    await h.checks(3);
    h.judgeResults[0]({ stuck: false, reason: "", action: "" });
    await flush();
    expect(h.monitor.get("s1")?.stuck).toBe(false);
    expect(h.stuckInfos).toEqual([]);
    await h.checks(3);
    expect(h.judgeCalls).toHaveLength(1);
    await h.checks(1);
    expect(h.judgeCalls).toHaveLength(2);
  });

  it("records stuck: false that arrives during a permission prompt", async () => {
    const h = harness();
    h.openSession("s1");
    h.busy("s1");
    await h.checks(3);
    h.screens.set("s1", "Do you want to proceed?\n ❯ 1. Yes");
    await h.beat();
    h.judgeResults[0]({ stuck: false, reason: "", action: "" });
    await flush();
    h.screens.set("s1", "running");
    // 结论在 10 秒后到，静默期到那之后的 10 分钟：后面三次检查都在里面
    await h.checks(3);
    expect(h.judgeCalls).toHaveLength(1);
    await h.checks(1);
    expect(h.judgeCalls).toHaveLength(2);
  });

  it("records stuck: false that arrives after the output grew", async () => {
    const h = harness();
    h.openSession("s1");
    h.busy("s1");
    await h.checks(3);
    h.transcript("s1", thinking());
    await h.beat();
    h.judgeResults[0]({ stuck: false, reason: "", action: "" });
    await flush();
    await h.checks(3);
    expect(h.judgeCalls).toHaveLength(1);
    await h.checks(1);
    expect(h.judgeCalls).toHaveLength(2);
  });

  it("keeps the 10 quiet minutes when a permission prompt came and went", async () => {
    const h = harness();
    h.openSession("s1");
    h.busy("s1");
    await h.checks(4);
    // 判断慢：结论到的时候已经快到下一次检查了，静默期才盖得住之后的三次采样
    for (let i = 0; i < 17; i++) await h.beat();
    h.judgeResults[0]({ stuck: false, reason: "", action: "" });
    await flush();
    h.screens.set("s1", "Do you want to proceed?\n ❯ 1. Yes");
    await h.beat();
    h.screens.set("s1", "running");
    await h.checks(3);
    expect(h.judgeCalls).toHaveLength(1);
    await h.checks(1);
    expect(h.judgeCalls).toHaveLength(2);
  });

  it("does not notify twice for a stuck session that survives sleep", async () => {
    const h = harness();
    h.openSession("s1");
    h.busy("s1");
    await h.checks(3);
    h.judgeResults[0]({ stuck: true, reason: "the hook hangs", action: "kill it" });
    await flush();

    await h.sleep(STUCK_CHECK_MS * 4);
    expect(h.monitor.get("s1")).toMatchObject({ stuck: true, reason: "the hook hangs", action: "kill it" });
    await h.checks(4);
    expect(h.judgeCalls).toHaveLength(1);
    expect(h.stuckInfos).toHaveLength(1);
  });

  it("stays dismissed across sleep", async () => {
    const h = harness();
    h.openSession("s1");
    h.busy("s1");
    await h.checks(3);
    h.judgeResults[0]({ stuck: true, reason: "r", action: "a" });
    await flush();
    h.monitor.dismiss("s1");

    await h.sleep(STUCK_CHECK_MS * 4);
    await h.checks(4);
    expect(h.judgeCalls).toHaveLength(1);
    expect(h.monitor.get("s1")?.stuck).toBe(false);
  });

  it("clears the mark when the session moved during sleep", async () => {
    const h = harness();
    h.openSession("s1");
    h.busy("s1");
    await h.checks(3);
    h.judgeResults[0]({ stuck: true, reason: "r", action: "a" });
    await flush();
    h.transcript("s1", toolResult("s1-t"));
    await h.sleep(STUCK_CHECK_MS * 4);
    expect(h.monitor.get("s1")).toMatchObject({ stuck: false, reason: null, action: null });
  });

  it("retries at the next check when the judge fails or throws", async () => {
    const h = harness();
    h.openSession("s1");
    h.busy("s1");
    await h.checks(3);
    h.judgeResults[0](null);
    await flush();
    expect(h.monitor.get("s1")?.stuck).toBe(false);
    await h.checks(1);
    expect(h.judgeCalls).toHaveLength(2);

    h.deps.judge = async () => {
      throw new Error("no");
    };
    h.judgeResults[1](null);
    await flush();
    await h.checks(1);
    await flush();
    expect(h.logs.join()).toContain("no");
  });

  it("clears the mark on the next tick when the session moves again", async () => {
    const h = harness();
    h.openSession("s1");
    h.busy("s1");
    await h.checks(3);
    h.judgeResults[0]({ stuck: true, reason: "r", action: "a" });
    await flush();
    h.transcript("s1", toolResult("s1-t"));
    await h.beat();
    expect(h.monitor.get("s1")).toMatchObject({ stuck: false, reason: null, action: null });
  });

  it("clears the mark as soon as a permission prompt shows", async () => {
    const h = harness();
    h.openSession("s1");
    h.busy("s1");
    await h.checks(3);
    h.judgeResults[0]({ stuck: true, reason: "r", action: "a" });
    await flush();
    h.screens.set("s1", "Do you want to proceed?\n ❯ 1. Yes");
    await h.beat();
    expect(h.monitor.get("s1")).toMatchObject({ kind: "approval", stuck: false });
  });

  it("notifies again if it gets stuck again after recovering", async () => {
    const h = harness();
    h.openSession("s1");
    h.busy("s1");
    await h.checks(3);
    h.judgeResults[0]({ stuck: true, reason: "r", action: "a" });
    await flush();
    h.transcript("s1", thinking());
    await h.checks(3);
    h.judgeResults[1]({ stuck: true, reason: "r2", action: "a2" });
    await flush();
    expect(h.stuckInfos).toHaveLength(2);
  });

  it("dismiss clears the mark and stays silent until the session moved and stalled again", async () => {
    const h = harness();
    h.openSession("s1");
    h.busy("s1");
    await h.checks(3);
    h.judgeResults[0]({ stuck: true, reason: "r", action: "a" });
    await flush();
    const before = h.notifications();

    h.monitor.dismiss("s1");
    expect(h.monitor.get("s1")).toMatchObject({ stuck: false, reason: null, action: null });
    expect(h.notifications()).toBe(before + 1);
    await h.checks(4);
    expect(h.judgeCalls).toHaveLength(1);

    h.transcript("s1", thinking());
    await h.checks(3);
    expect(h.judgeCalls).toHaveLength(2);
  });

  it("treats a session interrupted with Esc as waiting, not thinking, and never judges it", async () => {
    for (const text of ["[Request interrupted by user]", "[Request interrupted by user for tool use]"]) {
      const h = harness();
      h.openSession("s1");
      h.busy("s1");
      h.transcript("s1", interrupted(text));
      await h.checks(5);
      expect(h.monitor.get("s1")).toMatchObject({ kind: "waiting", background: false, stuck: false });
      expect(h.judgeCalls).toEqual([]);
    }
  });

  it("keeps checking a background command after an interrupt", async () => {
    const h = harness();
    const out = join(h.dir, "bg.output");
    writeFileSync(out, "start\n");
    h.openSession("s1");
    h.transcript("s1", toolUse("t1", "Bash", { command: "git push", run_in_background: true }), backgroundStarted("t1", "b1", out), interrupted());
    await h.checks(3);
    expect(h.monitor.get("s1")).toMatchObject({ kind: "push", background: true });
    expect(h.judgeCalls).toHaveLength(1);
  });

  describe("a transient read failure", () => {
    /** s1 卡住之后，f 让某个文件读不了一下，再恢复。 */
    const stuckThenBlip = async (h: ReturnType<typeof harness>, blip: () => () => void) => {
      await h.checks(3);
      h.judgeResults[0]({ stuck: true, reason: "r", action: "a" });
      await flush();
      const at = h.monitor.get("s1")!.lastOutputAt;
      const restore = blip();
      await h.beat();
      expect(h.monitor.get("s1")).toMatchObject({ stuck: true, reason: "r", action: "a", lastOutputAt: at });
      restore();
      await h.beat();
      expect(h.monitor.get("s1")).toMatchObject({ stuck: true, lastOutputAt: at });
      await h.checks(4);
      expect(h.monitor.get("s1")).toMatchObject({ stuck: true, lastOutputAt: at });
      expect(h.judgeCalls).toHaveLength(1);
      expect(h.stuckInfos).toHaveLength(1);
    };
    const gone = (file: string) => () => {
      const body = readFileSync(file);
      rmSync(file);
      return () => writeFileSync(file, body);
    };

    it("of the transcript is not growth", async () => {
      const h = harness();
      h.openSession("s1");
      h.busy("s1");
      await stuckThenBlip(h, gone(join(h.dir, "s1.jsonl")));
    });

    it("of the shown output file is not growth", async () => {
      const h = harness();
      const out = join(h.dir, "bg.output");
      writeFileSync(out, "start\n");
      h.openSession("s1");
      h.transcript("s1", toolUse("t1", "Bash", { command: "git push", run_in_background: true }), backgroundStarted("t1", "b1", out), endTurn());
      await stuckThenBlip(h, gone(out));
    });

    it("of an older background task's file is not growth", async () => {
      const h = harness();
      const a = join(h.dir, "a.output");
      const b = join(h.dir, "b.output");
      writeFileSync(a, "older\n");
      writeFileSync(b, "newer\n");
      h.openSession("s1");
      h.transcript(
        "s1",
        toolUse("t1", "Bash", { command: "x", run_in_background: true }), backgroundStarted("t1", "a", a),
        toolUse("t2", "Bash", { command: "y", run_in_background: true }), backgroundStarted("t2", "b", b),
        endTurn(),
      );
      await stuckThenBlip(h, gone(a));
    });

    it("of the tasks directory is not growth for a foreground command", async () => {
      const h = harness();
      const tasks = join(h.dir, "tasks");
      mkdirSync(tasks);
      writeFileSync(join(tasks, "x.output"), "running\n");
      h.openSession("s1");
      h.transcript("s1", { ...toolUse("t1", "Bash", { command: "pnpm build" }), timestamp: new Date().toISOString() });
      await stuckThenBlip(h, () => {
        const body = readFileSync(join(tasks, "x.output"));
        rmSync(tasks, { recursive: true });
        return () => {
          mkdirSync(tasks);
          writeFileSync(join(tasks, "x.output"), body);
        };
      });
    });

    it("of a subagent's transcript is not growth", async () => {
      const h = harness();
      const target = subagentFile(h, "a");
      agentRunning(h, "s1");
      await stuckThenBlip(h, gone(target));
    });

    it("of the tasks directory is not growth for a subagent", async () => {
      const h = harness();
      const target = subagentFile(h, "a");
      agentRunning(h, "s1");
      await stuckThenBlip(h, () => {
        rmSync(join(h.dir, "tasks"), { recursive: true });
        return () => {
          mkdirSync(join(h.dir, "tasks"));
          symlinkSync(target, join(h.dir, "tasks", "a.output"));
        };
      });
    });

    it("still lets real growth after the failure clear the mark", async () => {
      const h = harness();
      h.openSession("s1");
      h.busy("s1");
      await h.checks(3);
      h.judgeResults[0]({ stuck: true, reason: "r", action: "a" });
      await flush();
      const file = join(h.dir, "s1.jsonl");
      const body = readFileSync(file);
      rmSync(file);
      await h.beat();
      writeFileSync(file, body);
      h.transcript("s1", toolResult("s1-t"));
      await h.beat();
      expect(h.monitor.get("s1")?.stuck).toBe(false);
    });

    it("still counts a finished background task's file leaving the sum as a change", async () => {
      const h = harness();
      const out = join(h.dir, "bg.output");
      writeFileSync(out, "start\n");
      h.openSession("s1");
      h.transcript("s1", toolUse("t1", "Bash", { command: "git push", run_in_background: true }), backgroundStarted("t1", "b1", out), endTurn());
      await h.beat();
      const at = h.monitor.get("s1")!.lastOutputAt;
      h.transcript("s1", backgroundDone("b1"));
      await h.beat();
      expect(h.monitor.get("s1")!.lastOutputAt).toBeGreaterThan(at!);
    });
  });

  it("ignores dismissing an unknown session", () => {
    const h = harness();
    h.monitor.dismiss("nope");
    expect(h.notifications()).toBe(0);
  });

  it("drops a verdict when the session produced output while it was being judged", async () => {
    const h = harness();
    h.openSession("s1");
    h.busy("s1");
    await h.checks(3);
    h.transcript("s1", thinking());
    await h.beat();
    h.judgeResults[0]({ stuck: true, reason: "r", action: "a" });
    await flush();
    expect(h.monitor.get("s1")?.stuck).toBe(false);
    expect(h.stuckInfos).toEqual([]);
  });

  it("drops a verdict for a session that reached a permission prompt while being judged", async () => {
    const h = harness();
    h.openSession("s1");
    h.busy("s1");
    await h.checks(3);
    h.screens.set("s1", "Do you want to proceed?\n ❯ 1. Yes");
    await h.beat();
    h.judgeResults[0]({ stuck: true, reason: "r", action: "a" });
    await flush();
    expect(h.stuckInfos).toEqual([]);
  });

  it("drops a verdict for a session that exited while being judged", async () => {
    const h = harness();
    h.openSession("s1");
    h.busy("s1");
    await h.checks(3);
    h.open.delete("s1");
    await h.beat();
    h.judgeResults[0]({ stuck: true, reason: "r", action: "a" });
    await flush();
    expect(h.stuckInfos).toEqual([]);
  });

  it("forgets the tracker when the terminal exits: reopening starts from a new baseline", async () => {
    const h = harness();
    h.openSession("s1");
    h.busy("s1");
    await h.checks(2);
    h.open.delete("s1");
    await h.beat();
    h.open.add("s1");
    await h.checks(2);
    expect(h.judgeCalls).toEqual([]);
    await h.checks(1);
    expect(h.judgeCalls).toHaveLength(1);
  });

  it("forgets the tracker on /clear: the old id does not keep its mark", async () => {
    const h = harness();
    h.openSession("s1");
    h.busy("s1");
    await h.checks(3);
    h.judgeResults[0]({ stuck: true, reason: "r", action: "a" });
    await flush();
    h.heads.set("s1", row("s2"));
    h.busy("s2");
    await h.beat();
    expect(h.monitor.get("s1")).toBeNull();
    expect(h.monitor.get("s2")).toMatchObject({ stuck: false });

    // 同一个 id 回来（比如恢复）：记录已经清掉，不带着红点
    h.heads.set("s1", row("s1"));
    await h.beat();
    expect(h.monitor.get("s1")?.stuck).toBe(false);
  });

  it("uses the pty's pid for the child CPU", async () => {
    const h = harness();
    h.openSession("s1");
    h.busy("s1");
    await h.checks(1);
    expect(h.cpuPids).toEqual([4000]);
  });

  it("compares nothing but sizes when the terminal has no pid", async () => {
    const h = harness();
    h.deps.pty.pid = () => null;
    h.openSession("s1");
    h.busy("s1");
    await h.checks(3);
    expect(h.cpuPids).toEqual([]);
    expect(h.judgeCalls[0].childCpuQuiet).toBeNull();
  });
});

describe("activityIntervals", () => {
  const production = { tickMs: ACTIVITY_TICK_MS, stuckCheckMs: STUCK_CHECK_MS };
  const asked = { SHIPHERD_ACTIVITY_TICK_MS: "200", SHIPHERD_STUCK_CHECK_MS: "1000" };

  it("stays at 10 seconds and 3 minutes by default", () => {
    expect(activityIntervals({})).toEqual({ tickMs: 10_000, stuckCheckMs: 180_000 });
  });

  it("honours the variables only under the e2e flag", () => {
    expect(activityIntervals(asked)).toEqual(production);
    expect(activityIntervals({ ...asked, SHIPHERD_BACKGROUND_WINDOWS: "0" })).toEqual(production);
    expect(activityIntervals({ ...asked, SHIPHERD_BACKGROUND_WINDOWS: "1" })).toEqual({ tickMs: 200, stuckCheckMs: 1000 });
  });

  it("keeps the default for a value that is not a positive whole number", () => {
    for (const bad of ["", "0", "-5", "1.5", "soon"]) {
      expect(activityIntervals({ SHIPHERD_BACKGROUND_WINDOWS: "1", SHIPHERD_ACTIVITY_TICK_MS: bad, SHIPHERD_STUCK_CHECK_MS: bad }), bad).toEqual(production);
    }
  });
});

describe("ActivityMonitor lifecycle", () => {
  it("leaves no transcript reader on the shared hub when it stops while a refresh is still in flight (BTL-276)", async () => {
    const hub = new TranscriptHub();
    // 刷新走到要读 transcript 的时候，应用正好退出。
    let stopNow: (() => void) | null = null;
    const h = harness({ hub, transcriptFile: (id) => (stopNow?.(), join(h.dir, `${id}.jsonl`)) });
    h.openSession("s1");
    h.busy("s1");
    const file = join(h.dir, "s1.jsonl");
    stopNow = () => h.monitor.stop();
    await h.monitor.tick(1000);
    await flush();
    expect(hub.sinkKeys(file)).toEqual([]);
  });

  it("refreshes on the configured interval", async () => {
    vi.useFakeTimers();
    const h = harness({ intervals: { tickMs: 200, stuckCheckMs: 1000 } });
    const tick = vi.spyOn(h.monitor, "tick").mockResolvedValue();
    h.monitor.start();
    await vi.advanceTimersByTimeAsync(1000);
    h.monitor.stop();
    expect(tick).toHaveBeenCalledTimes(6);
  });

  it("samples and judges on the configured check interval", async () => {
    const h = harness({ intervals: { tickMs: 200, stuckCheckMs: 1000 } });
    h.openSession("s1");
    h.busy("s1");
    for (const at of [1000, 1500, 2000, 2500, 3000]) await h.monitor.tick(at);
    await flush();
    expect(h.judgeCalls).toHaveLength(1);
  });

  it("uses the configured check interval for the gap rule too", async () => {
    const h = harness({ intervals: { tickMs: 200, stuckCheckMs: 1000 } });
    h.openSession("s1");
    h.busy("s1");
    // 第二次检查隔了 2500 毫秒，比两个检查间隔长：连不上，要再两次才算可疑。
    for (const at of [1000, 3500, 4500]) await h.monitor.tick(at);
    await flush();
    expect(h.judgeCalls).toHaveLength(0);
    await h.monitor.tick(5500);
    await flush();
    expect(h.judgeCalls).toHaveLength(1);
  });

  it("skips a tick that overlaps the previous one", async () => {
    const h = harness();
    let release: () => void = () => undefined;
    let calls = 0;
    h.deps.procTree = () => {
      calls++;
      return new Promise((r) => (release = () => r({ cpuMs: 0, liveShell: null })));
    };
    h.openSession("s1");
    h.busy("s1");
    const first = h.monitor.tick(1_000_000);
    await vi.waitFor(() => expect(calls).toBe(1));
    await h.monitor.tick(2_000_000);
    expect(calls).toBe(1);
    release();
    await first;
    expect(h.monitor.get("s1")).not.toBeNull();
    const third = h.monitor.tick(3_000_000);
    await vi.waitFor(() => expect(calls).toBe(2));
    release();
    await third;
  });

  it("start refreshes right away and every 10 seconds, stop ends it", async () => {
    vi.useFakeTimers();
    const h = harness();
    const seen: number[] = [];
    const tick = vi.spyOn(h.monitor, "tick").mockImplementation(async (now) => void seen.push(now));
    h.monitor.start();
    expect(tick).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(ACTIVITY_TICK_MS);
    expect(tick).toHaveBeenCalledTimes(2);
    expect(seen).toEqual([1_000_000, 1_000_000]);
    h.monitor.stop();
    vi.advanceTimersByTime(ACTIVITY_TICK_MS * 3);
    expect(tick).toHaveBeenCalledTimes(2);
  });

  it("ignores a verdict that arrives after stop, and later ticks", async () => {
    const h = harness();
    h.openSession("s1");
    h.busy("s1");
    await h.checks(3);
    h.monitor.stop();
    const before = h.notifications();
    h.judgeResults[0]({ stuck: true, reason: "r", action: "a" });
    await flush();
    await h.beat();
    expect(h.stuckInfos).toEqual([]);
    expect(h.notifications()).toBe(before);
  });

  it("does not touch the database after stop while a tick is reading files", async () => {
    const h = harness();
    let release: (() => void) | null = null;
    h.deps.procTree = () => new Promise((r) => (release = () => r({ cpuMs: 0, liveShell: null })));
    h.openSession("s1");
    h.openSession("s2");
    h.busy("s1");
    const running = h.monitor.tick(1_000_000);
    await vi.waitFor(() => expect(release).not.toBeNull());
    h.monitor.stop();
    h.deps.tickets.get = () => {
      throw new Error("database closed");
    };
    release!();
    await running;
    expect(h.logs).toEqual([]);
  });
});

describe("the live window's signals (BTL-190 7)", () => {
  /** 开始跟踪以前写的记录（时间是 1970 年，比假时钟早）。 */
  const OLD = new Date(0).toISOString();
  const NEW = AT;
  const use = (id: string, name: string, input: Record<string, unknown> = {}, timestamp = NEW) => ({ ...toolUse(id, name, input), timestamp });
  const say = (text: string, timestamp = NEW) => ({ type: "user", timestamp, message: { role: "user", content: text } });
  const done = (timestamp = NEW) => ({ ...endTurn(), timestamp });

  /** 假的 fs.watch：记下每个文件的监视器，测试里手动触发。 */
  function fakeWatch() {
    const live = new Map<string, { emit: (type: "change" | "rename") => void }>();
    let opened = 0;
    const watch: WatchFn = (file, onEvent) => {
      opened++;
      const w = { emit: onEvent };
      live.set(file, w);
      return { close: () => void (live.get(file) === w && live.delete(file)) };
    };
    return { watch, live, opened: () => opened };
  }

  it("pushes one event per new tool_use, telling memory writes and reads apart, and keeps the last 3 per session", async () => {
    const events: ActivityEvent[] = [];
    const h = harness({ onEvent: (e) => events.push(e) });
    h.openSession("s1");
    h.transcript("s1", say("go"), use("t1", "Read", { file_path: "/r/a.ts" }), toolResult("t1"));
    await h.beat();
    h.transcript("s1",
      use("t2", "mcp__shipherd-memory__remember", { text: "接口改成 v2" }), toolResult("t2"),
      use("t3", "mcp__shipherd-feature__recall", { query: "checkout" }), toolResult("t3"),
      use("t4", "Bash", { command: "pnpm test" }),
    );
    await h.beat();
    expect(events.map((e) => [e.sessionId, e.kind, e.label])).toEqual([
      ["s1", "turn-start", ""],
      ["s1", "tool", "Read a.ts"],
      ["s1", "memory-write", "接口改成 v2"],
      ["s1", "memory-read", "checkout"],
      ["s1", "tool", "Bash pnpm test"],
    ]);
    expect(events[1].at).toBe(AT_MS);
    expect(h.monitor.recent("s1").map((e) => e.label)).toEqual(["接口改成 v2", "checkout", "Bash pnpm test"]);
    expect(h.monitor.memoryLog().map((e) => [e.kind, e.label])).toEqual([["memory-write", "接口改成 v2"], ["memory-read", "checkout"]]);
    expect(h.monitor.recent("nobody")).toEqual([]);
  });

  it("pushes turn-end when the turn finishes", async () => {
    const events: ActivityEvent[] = [];
    const h = harness({ onEvent: (e) => events.push(e) });
    h.openSession("s1");
    h.transcript("s1", say("go"));
    await h.beat();
    h.transcript("s1", done());
    await h.beat();
    expect(events.map((e) => e.kind)).toEqual(["turn-start", "turn-end"]);
  });

  describe("limits in interactive sessions", () => {
    const limitEntry = (timestamp: string) => ({ type: "assistant", timestamp, isApiErrorMessage: true, message: { model: "<synthetic>", stop_reason: "stop_sequence", content: [{ type: "text", text: "Claude AI usage limit reached" }] } });

    const MIN = 60_000;

    it("a live limit is reported once", async () => {
      const hits: [string, string, number][] = [];
      const h = harness({ onLimit: (id, hit, at) => hits.push([id, hit.kind, at]) });
      h.setClock(AT_MS + MIN);
      h.openSession("s1");
      h.transcript("s1", say("go"), limitEntry(AT));
      await h.beat();
      await h.beat();
      expect(hits).toEqual([["s1", "usage_limit", AT_MS]]);
    });

    it("reports a limit 9 minutes old but not one 11 minutes old", async () => {
      for (const [age, expected] of [[9, 1], [11, 0]] as const) {
        const hits: unknown[] = [];
        const h = harness({ onLimit: (...a) => hits.push(a) });
        h.setClock(AT_MS + age * MIN - ACTIVITY_TICK_MS);
        h.openSession("s1");
        h.transcript("s1", say("go"), limitEntry(AT));
        await h.beat();
        expect(hits).toHaveLength(expected);
      }
    });

    it("two distinct limits in one session are both reported", async () => {
      const hits: number[] = [];
      const h = harness({ onLimit: (_id, _hit, at) => hits.push(at) });
      h.setClock(AT_MS + MIN);
      h.openSession("s1");
      h.transcript("s1", say("go"), limitEntry(AT));
      await h.beat();
      const later = new Date(AT_MS + 2 * MIN).toISOString();
      h.transcript("s1", say("again", later), limitEntry(later));
      await h.beat();
      await h.beat();
      expect(hits).toEqual([AT_MS, AT_MS + 2 * MIN]);
    });

    // BTL-312
    const real = (text: string, timestamp = AT, model = "claude-opus-5-6") => [
      { type: "assistant", timestamp, message: { model, stop_reason: "tool_use", content: [{ type: "text", text: "working" }] } },
      { type: "assistant", timestamp, isApiErrorMessage: true, error: "rate_limit", apiErrorStatus: 429, message: { model: "<synthetic>", stop_reason: "stop_sequence", content: [{ type: "text", text }] } },
    ];

    it("passes on the model the transcript was really using", async () => {
      const models: (string | null)[] = [];
      const h = harness({ onLimit: (_id, _hit, _at, model) => models.push(model) });
      h.setClock(AT_MS + MIN);
      h.openSession("s1");
      h.transcript("s1", say("go"), ...real("You've hit your Opus limit"));
      await h.beat();
      expect(models).toEqual(["claude-opus-5-6"]);
    });

    it("an older limit whose reset is still ahead is reported, unless the session has moved to another model", async () => {
      for (const [model, expected] of [[null, 1], ["opus", 1], ["sonnet", 0]] as const) {
        const hits: unknown[] = [];
        const h = harness({ onLimit: (...a) => hits.push(a) });
        h.setClock(AT_MS + 30 * MIN);
        h.openSession("s1", { model });
        h.transcript("s1", say("go"), ...real("You've hit your weekly limit · resets 8pm (UTC)"));
        await h.beat();
        expect(hits, String(model)).toHaveLength(expected);
      }
    });

    it("a reply after the limit means the session got going again", async () => {
      const back: string[] = [];
      const h = harness({ onLimit: () => undefined, onRecovered: (id) => back.push(id) });
      h.setClock(AT_MS + MIN);
      h.openSession("s1");
      h.transcript("s1", say("go"), limitEntry(AT));
      await h.beat();
      expect(back).toEqual([]);
      const later = new Date(AT_MS + 2 * MIN).toISOString();
      h.transcript("s1", say("again", later), done(later));
      await h.beat();
      await h.beat();
      expect(back).toEqual(["s1"]);
    });

    it("logs an API error it cannot recognise, once", async () => {
      const h = harness();
      h.openSession("s1");
      h.transcript("s1", say("go"), { ...limitEntry(AT), message: { model: "<synthetic>", content: [{ type: "text", text: "API Error: flux capacitor drained" }] } });
      await h.beat();
      await h.beat();
      expect(h.logs.filter((l) => l.includes("flux capacitor drained"))).toHaveLength(1);
    });

    it("a limit that only shows as a terminal dialog is reported once per appearance", async () => {
      const hits: [string, string][] = [];
      const lines = ["You've hit your Opus limit · resets 3pm", "What do you want to do?", "❯ 1. Stop and wait for limit to reset", "  2. Switch model"];
      const h = harness({ onLimit: (id, hit) => hits.push([id, hit.message]) });
      h.deps.pty.screenLines = (id) => (h.screens.get(id) ?? "").split("\n");
      h.openSession("s1");
      h.screens.set("s1", lines.join("\n"));
      await h.beat();
      await h.beat();
      expect(hits).toEqual([["s1", "You've hit your Opus limit · resets 3pm"]]);
    });

    it("a limit seen only as a dialog also counts as recovered on the next reply", async () => {
      const back: string[] = [];
      const h = harness({ onLimit: () => undefined, onRecovered: (id) => back.push(id) });
      h.deps.pty.screenLines = (id) => (h.screens.get(id) ?? "").split("\n");
      h.setClock(AT_MS);
      h.openSession("s1");
      h.screens.set("s1", "❯ 1. Stop and wait for limit to reset\n  2. Switch model");
      await h.beat();
      h.screens.set("s1", "");
      h.setClock(AT_MS + 2 * MIN);
      const later = new Date(AT_MS + MIN).toISOString();
      h.transcript("s1", say("again", later), done(later));
      await h.beat();
      await h.beat();
      expect(back).toEqual(["s1"]);
    });

    it("screen text that merely talks about limits is not a dialog", async () => {
      const hits: unknown[] = [];
      const h = harness({ onLimit: (...a) => hits.push(a) });
      h.deps.pty.screenLines = () => ["  85: // You've hit your Opus limit", '  86: "Stop and wait for limit to reset"'];
      h.openSession("s1");
      await h.beat();
      expect(hits).toEqual([]);
    });

    it("the judge call failing still marks the session stuck, saying it was not confirmed", async () => {
      for (const fail of ["null", "throw"] as const) {
        const h = harness({
          unconfirmedStuck: (minutes) => ({ stuck: true, reason: `quiet ${minutes}m, not confirmed`, action: "look" }),
          ...(fail === "throw" && { judge: () => Promise.reject(new Error("limit")) }),
        });
        h.openSession("s1");
        h.busy("s1");
        await h.checks(3);
        if (fail === "null") h.judgeResults[0](null);
        await flush();
        await flush();
        expect(h.monitor.get("s1"), fail).toMatchObject({ stuck: true, reason: expect.stringContaining("not confirmed"), action: "look" });
        expect(h.stuckInfos, fail).toHaveLength(1);
      }
    });

    it("activity carries the limit", async () => {
      const h = harness();
      h.openSession("s1");
      h.transcript("s1", say("go"), limitEntry(AT));
      await h.beat();
      expect(h.monitor.get("s1")?.limit).toMatchObject({ kind: "usage_limit" });
    });
  });

  describe("the model in use (BTL-311)", () => {
    const reply = { type: "assistant", timestamp: NEW, message: { model: "claude-sonnet-5-6", content: [{ type: "text", text: "ok" }] } };
    const picked = { type: "system", subtype: "local_command", timestamp: NEW, content: "<local-command-stdout>Set model to `Opus 5.6`</local-command-stdout>" };

    it("tells once when it is first read, and once for a /model pick", async () => {
      let seen = 0;
      const chosen: [string, string | null][] = [];
      const h = harness({ onModelSeen: () => seen++, onModelChosen: (id, m) => chosen.push([id, m]) });
      h.openSession("s1");
      h.transcript("s1", say("go"), reply);
      await h.beat();
      await h.beat();
      expect(seen).toBe(1);
      expect(h.monitor.get("s1")?.model).toBe("claude-sonnet-5-6");
      h.transcript("s1", picked);
      await h.beat();
      await h.beat();
      expect(seen).toBe(2);
      expect(chosen).toEqual([["s1", "opus"]]);
    });
  });

  describe("onTurnEnd: turns that end without a Stop hook (follow-up D)", () => {
    const apiError = (timestamp = NEW) => ({ type: "assistant", timestamp, isApiErrorMessage: true, message: { model: "<synthetic>", stop_reason: "stop_sequence", content: [{ type: "text", text: "limit" }] } });
    const duration = (timestamp = NEW) => ({ type: "system", subtype: "turn_duration", timestamp });
    const intr = (timestamp = NEW) => ({ type: "user", timestamp, message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] } });

    it("fires once for a live Esc interrupt", async () => {
      const ends: [string, number][] = [];
      const h = harness({ onTurnEnd: (id, at) => ends.push([id, at]) });
      h.openSession("s1");
      h.transcript("s1", say("go"), use("t1", "Bash", { command: "sleep 9" }));
      await h.beat();
      expect(ends).toEqual([]);
      h.transcript("s1", intr());
      await h.beat();
      expect(ends).toEqual([["s1", AT_MS]]);
      await h.beat();
      expect(ends).toHaveLength(1);
    });

    it("fires for a live API error closed by turn_duration", async () => {
      const ends: [string, number][] = [];
      const h = harness({ onTurnEnd: (id, at) => ends.push([id, at]) });
      h.openSession("s1");
      h.transcript("s1", say("go"), apiError(), duration());
      await h.beat();
      expect(ends).toEqual([["s1", AT_MS]]);
    });

    it("does not fire for a normal end_turn", async () => {
      const ends: unknown[] = [];
      const h = harness({ onTurnEnd: (...a) => ends.push(a) });
      h.openSession("s1");
      h.transcript("s1", say("go"), done(), duration());
      await h.beat();
      expect(ends).toEqual([]);
    });

    it("does not fire for replayed entries from before it started watching", async () => {
      const ends: unknown[] = [];
      const h = harness({ onTurnEnd: (...a) => ends.push(a) });
      h.openSession("s1");
      h.transcript("s1", say("old", OLD), apiError(OLD), duration(OLD), say("older", OLD), intr(OLD));
      await h.beat();
      expect(ends).toEqual([]);
    });

    it("does not fire when the turn reopens in the same read", async () => {
      const ends: unknown[] = [];
      const h = harness({ onTurnEnd: (...a) => ends.push(a) });
      h.openSession("s1");
      h.transcript("s1", say("go"), intr(), say("again"));
      await h.beat();
      expect(ends).toEqual([]);
    });

    it("does not fire again for an interrupt already reported when the next prompt is held", async () => {
      const ends: unknown[] = [];
      const h = harness({ onTurnEnd: (...a) => ends.push(a) });
      h.openSession("s1");
      h.transcript("s1", say("go"), intr());
      await h.beat();
      expect(ends).toHaveLength(1);
      // 用户接着发了新的一句：hook 到了、transcript 还没动，这时不会再报一次旧的结束（promptAt 占着的那几秒里也不报，由 update 里的 promptAt 判断保证）。
      await h.monitor.promptSubmitted("s1");
      await h.beat();
      expect(ends).toHaveLength(1);
    });
  });

  it("does not push what was written before it started watching (a --resume replay), but still shows it as the recent lines", async () => {
    const events: ActivityEvent[] = [];
    const h = harness({ onEvent: (e) => events.push(e) });
    h.openSession("s1");
    h.transcript("s1", say("old", OLD), use("t1", "mcp__shipherd-memory__remember", { text: "旧的" }, OLD), toolResult("t1"), done(OLD));
    await h.beat();
    expect(events).toEqual([]);
    expect(h.monitor.recent("s1").map((e) => e.label)).toEqual(["旧的"]);
    // 记忆的那一条照样进核心卡片（按时间排）。
    expect(h.monitor.memoryLog().map((e) => e.label)).toEqual(["旧的"]);
  });

  it("starts over after the transcript is truncated: the re-read old lines are not pushed again", async () => {
    const events: ActivityEvent[] = [];
    const h = harness({ onEvent: (e) => events.push(e) });
    h.openSession("s1");
    h.transcript("s1", say("go"), use("t1", "Read", { file_path: "/r/a.ts" }));
    await h.beat();
    expect(events).toHaveLength(2);
    // 截短重写：开头那几条还是同样的旧记录（时间早于截短那一刻）。
    writeFileSync(join(h.dir, "s1.jsonl"), `${JSON.stringify(use("t1", "Read", { file_path: "/r/a.ts" }, OLD))}\n`);
    await h.beat();
    expect(events).toHaveLength(2);
    expect(h.monitor.recent("s1").map((e) => e.label)).toEqual(["Read a.ts"]);
  });

  it("counts as changed when only the recent lines changed", async () => {
    const h = harness();
    h.openSession("s1");
    h.transcript("s1", say("go"), use("t1", "Read", { file_path: "/r/a.ts" }));
    await h.beat();
    const before = h.notifications();
    // 同一个工具、同一个时间又来一次：活动一模一样，最近几行变了。
    h.transcript("s1", toolResult("t1"), use("t2", "Read", { file_path: "/r/a.ts" }));
    await h.beat();
    expect(h.notifications()).toBe(before + 1);
  });

  it("re-reads a session soon after its transcript changes, without waiting for the tick", async () => {
    const w = fakeWatch();
    const events: ActivityEvent[] = [];
    const h = harness({ watch: w.watch, watchDebounceMs: 5, onEvent: (e) => events.push(e) });
    h.openSession("s1");
    h.transcript("s1", say("go"));
    await h.beat();
    const file = join(h.dir, "s1.jsonl");
    expect([...w.live.keys()]).toEqual([file]);
    h.transcript("s1", use("t1", "Edit", { file_path: "/r/b.ts" }));
    // macOS 上一次写会来好几个事件：只重读一次。
    for (let i = 0; i < 4; i++) w.live.get(file)!.emit("change");
    await vi.waitFor(() => expect(h.monitor.get("s1")?.kind).toBe("edit"));
    expect(events.map((e) => e.label)).toEqual(["", "Edit b.ts"]);
    // 一次 tick 也没跑过：activity 是 fs.watch 带来的。
    expect(h.notifications()).toBe(2);
  });

  it("watches the new file after the transcript is replaced, and stops watching when the terminal closes", async () => {
    const w = fakeWatch();
    const h = harness({ watch: w.watch, watchDebounceMs: 5 });
    h.openSession("s1");
    h.transcript("s1", say("go"));
    await h.beat();
    const file = join(h.dir, "s1.jsonl");
    w.live.get(file)!.emit("rename");
    expect(w.live.size).toBe(0);
    // 重读的时候重新挂上。
    await vi.waitFor(() => expect(w.live.size).toBe(1));
    expect(w.opened()).toBe(2);
    h.open.delete("s1");
    await h.beat();
    expect(w.live.size).toBe(0);
  });

  it("stop() closes every watcher", async () => {
    const w = fakeWatch();
    const h = harness({ watch: w.watch });
    h.openSession("s1");
    h.openSession("s2");
    h.transcript("s1", say("go"));
    h.transcript("s2", say("go"));
    await h.beat();
    expect(w.live.size).toBe(2);
    h.monitor.stop();
    expect(w.live.size).toBe(0);
  });

  it("promptSubmitted re-reads at once and counts a stopped session as thinking until its transcript moves", async () => {
    const h = harness();
    h.openSession("s1");
    // 上一轮是很早以前的事。
    h.transcript("s1", say("go", OLD), done(OLD));
    await h.beat();
    expect(h.monitor.get("s1")?.kind).toBe("waiting");
    const before = h.notifications();
    // hook 带来的可能是链上的旧 id。
    h.heads.set("old", row("s1"));
    await h.monitor.promptSubmitted("old");
    expect(h.monitor.get("s1")).toMatchObject({ kind: "thinking", startedAt: 1_000_000 + ACTIVITY_TICK_MS });
    expect(h.notifications()).toBe(before + 1);
    // transcript 动了：以它为准（这一轮很快就结束了）。
    h.transcript("s1", say("next"), done());
    await h.beat();
    expect(h.monitor.get("s1")?.kind).toBe("waiting");
  });

  it("promptSubmitted gives up after 30 seconds if the transcript never moves", async () => {
    const h = harness();
    h.openSession("s1");
    h.transcript("s1", say("go", OLD), done(OLD));
    await h.beat();
    await h.monitor.promptSubmitted("s1");
    expect(h.monitor.get("s1")?.kind).toBe("thinking");
    for (let i = 0; i < 3; i++) await h.beat();
    expect(h.monitor.get("s1")?.kind).toBe("thinking");
    await h.beat();
    expect(h.monitor.get("s1")?.kind).toBe("waiting");
  });

  it("promptSubmitted does not hold a session whose transcript already shows the turn of that prompt (read before the hook arrived)", async () => {
    const h = harness();
    h.openSession("s1");
    // 回得很快：tick 读到的时候这一轮已经结束了（记录的时间比 hook 到的时候晚）。
    h.transcript("s1", say("hello"), done());
    await h.beat();
    await h.monitor.promptSubmitted("s1");
    expect(h.monitor.get("s1")?.kind).toBe("waiting");
  });

  it("promptSubmitted starts tracking a terminal the tick has not reached yet, and ignores sessions without one", async () => {
    const w = fakeWatch();
    const h = harness({ watch: w.watch });
    h.openSession("s1");
    h.transcript("s1", say("go"));
    await h.monitor.promptSubmitted("s1");
    expect(h.monitor.get("s1")?.kind).toBe("thinking");
    expect(h.notifications()).toBe(1);
    expect(w.live.size).toBe(1);
    await h.monitor.promptSubmitted("nobody");
    h.heads.set("closed", row("closed"));
    await h.monitor.promptSubmitted("closed");
    expect(h.monitor.get("closed")).toBeNull();
    expect(h.notifications()).toBe(1);
  });
});

describe("activityChange (BTL-242)", () => {
  const base = { sessionId: "s", kind: "thinking", detail: null, background: false, startedAt: 1, lastOutputAt: 1, stuck: null, reason: null, action: null, lastOutput: ["a"] } as const;
  const a = (over: Record<string, unknown> = {}) => ({ ...base, lastOutput: [...base.lastOutput], ...over }) as Parameters<typeof activityChange>[1];

  it("a newly tracked session is visible", () => {
    expect(activityChange(null, a(), "none")).toBe("visible");
  });

  it("only new output is quiet: the UI does not show it", () => {
    expect(activityChange(a(), a({ lastOutputAt: 2, lastOutput: ["a", "b"] }), "none")).toBe("quiet");
  });

  it("kind, detail, stuck or limit changes are visible", () => {
    expect(activityChange(a(), a({ kind: "tool" }), "none")).toBe("visible");
    expect(activityChange(a(), a({ detail: "x.ts", lastOutputAt: 2 }), "none")).toBe("visible");
    expect(activityChange(a(), a({ stuck: true }), "none")).toBe("visible");
  });

  it("no change keeps whatever the events said", () => {
    expect(activityChange(a(), a(), "none")).toBe("none");
    expect(activityChange(a(), a(), "quiet")).toBe("quiet");
    expect(activityChange(a(), a({ lastOutputAt: 5 }), "visible")).toBe("visible");
  });
});
