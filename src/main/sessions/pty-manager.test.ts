import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakePtyFactory } from "../test-utils";
import { BUFFER_LIMIT, EscState, escapeStateAfter, nextDraftLength, PtyManager, pushOutput, trimBuffer } from "./pty-manager";

function setup() {
  const { factory, spawned } = fakePtyFactory();
  const data: [string, string][] = [];
  const exits: [string, number][] = [];
  const logs: string[] = [];
  const mgr = new PtyManager(factory, { data: (id, d) => data.push([id, d]), exit: (id, c) => exits.push([id, c]) }, () => Date.now(), (m) => logs.push(m));
  return { mgr, spawned, data, exits, logs };
}

const spec = { file: "/bin/claude", args: ["--session-id", "t1"] };
const opts = { cwd: "/w", env: { A: "1" } };

describe("PtyManager", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("spawns, forwards data, buffers output and forgets exited terminals", () => {
    const { mgr, spawned, data, exits } = setup();
    mgr.open("t1", spec, opts);
    expect(spawned[0]).toMatchObject({ file: "/bin/claude", args: ["--session-id", "t1"], opts: { cwd: "/w", env: { A: "1" }, cols: 120, rows: 32 } });
    spawned[0].pty.emit("hello ");
    spawned[0].pty.emit("world");
    expect(data).toEqual([["t1", "hello "], ["t1", "world"]]);
    expect(mgr.snapshot("t1")).toEqual({ data: "hello world", exitCode: null });
    expect(mgr.openIds()).toEqual(["t1"]);
    spawned[0].pty.emitExit(3);
    expect(exits).toEqual([["t1", 3]]);
    expect(mgr.isOpen("t1")).toBe(false);
    expect(mgr.snapshot("t1")).toEqual({ data: "hello world", exitCode: 3 });
    expect(mgr.snapshot("nope")).toEqual({ data: "", exitCode: null });
  });

  it("evicts exited records beyond the limit", () => {
    const { mgr, spawned } = setup();
    for (let i = 0; i < 21; i++) {
      mgr.open(`x${i}`, spec, opts);
      spawned[i].pty.emitExit(i);
    }
    expect(mgr.snapshot("x0")).toEqual({ data: "", exitCode: null });
    expect(mgr.snapshot("x1").exitCode).toBe(1);
    expect(mgr.snapshot("x20").exitCode).toBe(20);
  });

  it("clears the exited record on re-open", () => {
    const { mgr, spawned } = setup();
    mgr.open("t1", spec, opts);
    spawned[0].pty.emit("old");
    spawned[0].pty.emitExit(1);
    mgr.open("t1", spec, opts);
    expect(mgr.snapshot("t1")).toEqual({ data: "", exitCode: null });
  });

  it("caps the replay buffer", () => {
    const { mgr, spawned } = setup();
    mgr.open("t1", spec, opts);
    spawned[0].pty.emit("a".repeat(BUFFER_LIMIT));
    spawned[0].pty.emit("bcd");
    const snap = mgr.snapshot("t1").data;
    expect(snap).toHaveLength(BUFFER_LIMIT);
    expect(snap.endsWith("bcd")).toBe(true);
  });

  it("keeps the terminal modes that scrolled out of the replay buffer", () => {
    // claude（全屏界面）只在启动和改尺寸时打开备用屏幕和鼠标上报：缓冲截掉开头后，回放要把这些模式补上，不然滚轮到不了 claude。
    const { mgr, spawned } = setup();
    mgr.open("t1", spec, opts);
    spawned[0].pty.emit("\x1b[?1049h\x1b[?1000h\x1b[?1002;1006h\x1b[?2004h\x1b[?25l\n");
    spawned[0].pty.emit("\x1b[?2004l\n");
    spawned[0].pty.emit(`${"x".repeat(100)}\n`.repeat(Math.ceil(BUFFER_LIMIT / 101) + 10));
    spawned[0].pty.emit("tail");
    const snap = mgr.snapshot("t1").data;
    expect(snap.startsWith("\x1b[?1049h\x1b[?1000h\x1b[?1002h\x1b[?1006h\x1b[?2004l\x1b[?25l")).toBe(true);
    expect(snap.endsWith("tail")).toBe(true);
    // 还在缓冲里的模式不重复补；退出后的记录也带着。
    spawned[0].pty.emitExit(0);
    expect(mgr.snapshot("t1").data).toBe(snap);
  });

  it("many small chunks replay like one string: capped, newline-aligned, newest last (BTL-242)", () => {
    const { mgr, spawned } = setup();
    mgr.open("t1", spec, opts);
    spawned[0].pty.emit("\x1b[?1049h\n");
    const line = `${"y".repeat(99)}\n`;
    for (let i = 0; i < Math.ceil((BUFFER_LIMIT * 3) / line.length); i++) spawned[0].pty.emit(line);
    spawned[0].pty.emit("tail");
    const snap = mgr.snapshot("t1").data;
    expect(snap.startsWith(`\x1b[?1049h${line}`)).toBe(true);
    expect(snap.endsWith(`${line}tail`)).toBe(true);
    expect(snap.length).toBeLessThanOrEqual(BUFFER_LIMIT + "\x1b[?1049h".length);
    expect(mgr.snapshot("t1").data).toBe(snap);
  });

  it("pushOutput keeps at most the limit plus slack, dropping whole chunks", () => {
    const t = { chunks: [] as string[], chunkLen: 0, cutModes: new Map<number, boolean>() };
    pushOutput(t, "\x1b[?1000h");
    for (let i = 0; i < 400; i++) pushOutput(t, "z".repeat(1024));
    expect(t.chunkLen).toBe(t.chunks.reduce((n, c) => n + c.length, 0));
    expect(t.chunkLen).toBeGreaterThanOrEqual(BUFFER_LIMIT);
    expect(t.chunkLen).toBeLessThanOrEqual(BUFFER_LIMIT + 64 * 1024);
    expect(t.cutModes.get(1000)).toBe(true);
  });

  it("adds no mode prefix while nothing has been cut", () => {
    const { mgr, spawned } = setup();
    mgr.open("t1", spec, opts);
    spawned[0].pty.emit("\x1b[?1049hhello");
    expect(mgr.snapshot("t1").data).toBe("\x1b[?1049hhello");
  });

  it("refuses to open the same terminal twice", () => {
    const { mgr } = setup();
    mgr.open("t1", spec, opts);
    expect(() => mgr.open("t1", spec, opts)).toThrow(/already open/);
  });

  it("ignores zero-size resizes and routes writes", () => {
    const { mgr, spawned } = setup();
    mgr.open("t1", spec, opts);
    mgr.resize("t1", 0, 10);
    mgr.resize("t1", 100, 30);
    mgr.write("t1", "x");
    mgr.write("nope", "y");
    expect(spawned[0].pty.resized).toEqual([[100, 30]]);
    expect(spawned[0].pty.written).toEqual(["x"]);
  });

  it("prefill waits for output to go quiet, then types without Enter", async () => {
    const { mgr, spawned } = setup();
    mgr.open("t1", spec, opts);
    const p = mgr.prefill("t1", "继续 follow-up", 800, 20_000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(spawned[0].pty.written).toEqual([]); // 还没有任何输出，不能写
    spawned[0].pty.emit("welcome");
    await vi.advanceTimersByTimeAsync(500);
    spawned[0].pty.emit("…");
    await vi.advanceTimersByTimeAsync(500);
    expect(spawned[0].pty.written).toEqual([]); // 输出还没安静 800ms
    await vi.advanceTimersByTimeAsync(400);
    expect(await p).toBe(true);
    expect(spawned[0].pty.written).toEqual(["继续 follow-up"]);
  });

  it("prefill gives up when the terminal exits or times out", async () => {
    const { mgr, spawned } = setup();
    mgr.open("t1", spec, opts);
    const p1 = mgr.prefill("t1", "x", 800, 5000);
    spawned[0].pty.emitExit(1);
    await vi.advanceTimersByTimeAsync(200);
    expect(await p1).toBe(false);

    mgr.open("t2", spec, opts);
    const p2 = mgr.prefill("t2", "x", 800, 1000);
    await vi.advanceTimersByTimeAsync(1200);
    expect(await p2).toBe(false);
  });

  it("remembers when the user last wrote to a terminal; Shipherd's own deliveries and prefills don't count", async () => {
    const { mgr, spawned } = setup();
    mgr.open("t1", spec, opts);
    expect(mgr.lastUserInputAt("t1")).toBe(0);
    expect(mgr.lastUserInputAt("nope")).toBe(0);
    await vi.advanceTimersByTimeAsync(5000);
    mgr.write("t1", "半句");
    const typed = Date.now();
    expect(mgr.lastUserInputAt("t1")).toBe(typed);
    spawned[0].pty.emit("ready");
    const p = mgr.deliver("t1", "通知", { startWaitMs: 0 });
    await vi.advanceTimersByTimeAsync(7000);
    expect(await p).toBe("sent");
    const f = mgr.prefill("t1", "x", 800, 1000);
    await vi.advanceTimersByTimeAsync(1200);
    await f;
    expect(mgr.lastUserInputAt("t1")).toBe(typed);
    spawned[0].pty.emitExit(0);
    mgr.open("t1", spec, opts);
    expect(mgr.lastUserInputAt("t1")).toBe(0);
  });

  it("Shipherd's own interrupt (Esc) reaches the terminal but doesn't count as user input", async () => {
    const { mgr, spawned } = setup();
    mgr.open("t1", spec, opts);
    await vi.advanceTimersByTimeAsync(1000);
    const before = spawned[0].pty.written.length;
    mgr.interrupt("t1");
    expect(spawned[0].pty.written.slice(before)).toEqual(["\x1b"]);
    expect(mgr.lastUserInputAt("t1")).toBe(0);
    expect(mgr.hasDraft("t1")).toBe(false);
    expect(() => mgr.interrupt("nope")).not.toThrow();
  });

  it("terminal-generated reports do not count as user input; keys and text do (R37)", async () => {
    const { mgr } = setup();
    mgr.open("t1", spec, opts);
    await vi.advanceTimersByTimeAsync(5000);
    // 鼠标滚轮（SGR 和 X10）、焦点、光标位置、DA、DECRPM、kitty 键盘标志、OSC 回复：都是终端自己发的。
    const reports = [
      "\x1b[<64;10;5M", "\x1b[M`!!", "\x1b[I", "\x1b[O", "\x1b[12;40R", "\x1b[?62;22c", "\x1b[>0;276;0c", "\x1b[?2004;1$y", "\x1b[?1u",
      "\x1b]11;rgb:0000/0000/0000\x1b\\", "\x1b]10;rgb:ffff/ffff/ffff\x07", "\x1b[I\x1b[<65;3;4M\x1b[O",
    ];
    for (const report of reports) {
      mgr.write("t1", report);
      expect(mgr.lastUserInputAt("t1"), JSON.stringify(report)).toBe(0);
    }
    for (const key of ["\x1b[A", "\x1b", "\t", "\x03", "a"]) {
      await vi.advanceTimersByTimeAsync(10);
      mgr.write("t1", key);
      expect(mgr.lastUserInputAt("t1"), JSON.stringify(key)).toBe(Date.now());
    }
    // 一段里既有报告又有字：算用户输入。
    await vi.advanceTimersByTimeAsync(10);
    mgr.write("t1", "\x1b[Ia");
    expect(mgr.lastUserInputAt("t1")).toBe(Date.now());
  });

  it("deliver waits for SessionStart and a quiet prompt, pastes once, then presses Enter after the echo settles", async () => {
    const { mgr, spawned } = setup();
    mgr.open("t1", spec, opts);
    const p = mgr.deliver("t1", "写接口\n加测试", { idleMs: 800, startWaitMs: 60_000, settleMs: 300 });
    spawned[0].pty.emit("welcome");
    await vi.advanceTimersByTimeAsync(2000);
    expect(spawned[0].pty.written).toEqual([]); // 还没有 SessionStart
    mgr.markStarted("t1");
    await vi.advanceTimersByTimeAsync(200);
    expect(spawned[0].pty.written).toEqual(["\x1b[200~写接口\r加测试\x1b[201~"]);
    spawned[0].pty.emit("写接口…");
    await vi.advanceTimersByTimeAsync(200);
    expect(spawned[0].pty.written).toHaveLength(1); // 回显还没安静
    await vi.advanceTimersByTimeAsync(400);
    expect(spawned[0].pty.written).toEqual(["\x1b[200~写接口\r加测试\x1b[201~", "\r"]);
    // 回车以后等 UserPromptSubmit 确认送到（BTL-190 第 9 点），到了才返回。
    let done = false;
    void p.then(() => (done = true));
    await vi.advanceTimersByTimeAsync(3000);
    expect(done).toBe(false);
    mgr.markSubmitted("t1");
    await vi.advanceTimersByTimeAsync(200);
    expect(await p).toBe("sent");
    expect(spawned[0].pty.written).toHaveLength(2);
  });

  it("holds the user's keys typed between the paste and its Enter, and writes them after the Enter (no merged line)", async () => {
    // 回复送回 Shipherd 总控时用户正在打字：粘贴和回车之间打的字不能接在粘贴后面一起提交（Windows 回显慢，这段空档更长）。
    const { mgr, spawned } = setup();
    mgr.open("t1", spec, opts);
    mgr.markStarted("t1");
    const p = mgr.deliver("t1", "【回复】收到", { idleMs: 800, settleMs: 300 });
    spawned[0].pty.emit("ready");
    await vi.advanceTimersByTimeAsync(900);
    expect(spawned[0].pty.written).toEqual(["\x1b[200~【回复】收到\x1b[201~"]);
    spawned[0].pty.emit("【回复】…"); // 回显还没安静
    mgr.write("t1", "/fake");
    mgr.write("t1", "\x1b[I"); // 终端自己的焦点报告照常直接写
    mgr.write("t1", "-mcp\r");
    expect(spawned[0].pty.written).toEqual(["\x1b[200~【回复】收到\x1b[201~", "\x1b[I"]);
    expect(mgr.lastUserInputAt("t1")).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(400);
    expect(spawned[0].pty.written).toEqual(["\x1b[200~【回复】收到\x1b[201~", "\x1b[I", "\r", "/fake", "-mcp\r"]);
    // 之后的按键不再暂存。
    mgr.write("t1", "x");
    expect(spawned[0].pty.written.at(-1)).toBe("x");
    mgr.markSubmitted("t1");
    await vi.advanceTimersByTimeAsync(200);
    expect(await p).toBe("sent");
  });

  it("a terminal that exits between the paste and the Enter drops the held keys", async () => {
    const { mgr, spawned } = setup();
    mgr.open("t1", spec, opts);
    mgr.markStarted("t1");
    const p = mgr.deliver("t1", "x", { idleMs: 800, settleMs: 300 });
    spawned[0].pty.emit("ready");
    await vi.advanceTimersByTimeAsync(900);
    spawned[0].pty.emit("x…");
    mgr.write("t1", "abc");
    spawned[0].pty.emitExit(0);
    await vi.advanceTimersByTimeAsync(400);
    expect(await p).toBe("exited");
    expect(spawned[0].pty.written).toEqual(["\x1b[200~x\x1b[201~"]);
  });

  it("deliver reports sent once Enter is written, even if the terminal exits while it waits for the confirmation", async () => {
    const { mgr, spawned } = setup();
    mgr.open("t1", spec, opts);
    mgr.markStarted("t1");
    const p = mgr.deliver("t1", "task");
    spawned[0].pty.emit("ready");
    await vi.advanceTimersByTimeAsync(1500);
    expect(spawned[0].pty.written).toEqual(["\x1b[200~task\x1b[201~", "\r"]);
    spawned[0].pty.emitExit(0);
    await vi.advanceTimersByTimeAsync(200);
    expect(await p).toBe("sent");
  });

  it("deliver does not wait for UserPromptSubmit after a slash command (/clear does not fire it)", async () => {
    const { mgr, spawned, logs } = setup();
    mgr.open("t1", spec, opts);
    mgr.markStarted("t1");
    const p = mgr.deliver("t1", "/clear");
    spawned[0].pty.emit("ready");
    await vi.advanceTimersByTimeAsync(1500);
    expect(await p).toBe("sent");
    expect(logs.some((l) => l.includes("no UserPromptSubmit"))).toBe(false);
  });

  it("deliver can send the task as a single line (Windows)", async () => {
    const { mgr, spawned } = setup();
    mgr.open("t1", spec, opts);
    const p = mgr.deliver("t1", "开头：\n写接口\n  加测试", { startWaitMs: 0, singleLine: true });
    spawned[0].pty.emit("ready");
    await vi.advanceTimersByTimeAsync(7000);
    expect(await p).toBe("sent");
    expect(spawned[0].pty.written).toEqual(["\x1b[200~开头： 写接口 加测试\x1b[201~", "\r"]);
  });

  it("deliver never answers a trust or MCP dialog, and waits for the user to get past it", async () => {
    const { mgr, spawned } = setup();
    mgr.open("t1", spec, opts);
    const p = mgr.deliver("t1", "task", { idleMs: 800, startWaitMs: 1000, timeoutMs: 600_000 });
    spawned[0].pty.emit("\x1b[1m Do you trust the files in this folder?\x1b[0m\r\n ❯ 1. Yes, proceed\r\n   2. No, exit");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(spawned[0].pty.written).toEqual([]);
    // 用户选了“是”：claude 重画欢迎界面和输入框。
    spawned[0].pty.emit(`\x1b[2J${"─".repeat(1200)}\r\n> `);
    await vi.advanceTimersByTimeAsync(2000);
    expect(spawned[0].pty.written[0]).toBe("\x1b[200~task\x1b[201~");
    await vi.advanceTimersByTimeAsync(6000);
    expect(await p).toBe("sent");
  });

  it("deliver gives up when the terminal exits or the user never gets past the dialog", async () => {
    const { mgr, spawned } = setup();
    mgr.open("t1", spec, opts);
    const p1 = mgr.deliver("t1", "x");
    spawned[0].pty.emitExit(0);
    await vi.advanceTimersByTimeAsync(200);
    expect(await p1).toBe("exited");

    mgr.open("t2", spec, opts);
    const p2 = mgr.deliver("t2", "x", { startWaitMs: 100, timeoutMs: 5000 });
    spawned[1].pty.emit("New MCP server found in .mcp.json");
    await vi.advanceTimersByTimeAsync(6000);
    expect(await p2).toBe("timeout");
    expect(spawned[1].pty.written).toEqual([]);
  });

  it("with waitOutDialogs a startup dialog never times the task out: it is sent once the user answers, and given up only on exit (BTL-262 review)", async () => {
    const { mgr, spawned } = setup();
    mgr.open("t1", spec, opts);
    const p = mgr.deliver("t1", "task", { startWaitMs: 100, timeoutMs: 5000, waitOutDialogs: true });
    spawned[0].pty.emit("New MCP server found in .mcp.json: jira\r\n ❯ 1. Use this and all future MCP servers in this project");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mgr.startupDialogShowing("t1")).toBe(true);
    expect(spawned[0].pty.written).toEqual([]);
    // 用户回答了：对话框没了，任务照常送进去。
    spawned[0].pty.emit(`\x1b[2J${"─".repeat(1200)}\r\n> `);
    await vi.advanceTimersByTimeAsync(2000);
    expect(mgr.startupDialogShowing("t1")).toBe(false);
    expect(spawned[0].pty.written[0]).toBe("\x1b[200~task\x1b[201~");
    await vi.advanceTimersByTimeAsync(6000);
    expect(await p).toBe("sent");

    mgr.open("t2", spec, opts);
    const q = mgr.deliver("t2", "x", { startWaitMs: 100, timeoutMs: 5000, waitOutDialogs: true });
    spawned[1].pty.emit("New MCP server found in .mcp.json");
    await vi.advanceTimersByTimeAsync(60_000);
    spawned[1].pty.emitExit(0);
    await vi.advanceTimersByTimeAsync(200);
    expect(await q).toBe("exited");
    expect(spawned[1].pty.written).toEqual([]);
  });

  it("marks a terminal as having an automatic input in flight only while one deliver runs (I2)", async () => {
    const { mgr, spawned } = setup();
    mgr.open("t1", spec, opts);
    expect(mgr.autoInputInFlight("t1")).toBe(false);
    const p = mgr.deliver("t1", "通知", { startWaitMs: 0 });
    expect(mgr.autoInputInFlight("t1")).toBe(true);
    expect(mgr.autoInputInFlight("t2")).toBe(false);
    spawned[0].pty.emit("ready");
    await vi.advanceTimersByTimeAsync(7000);
    expect(await p).toBe("sent");
    expect(mgr.autoInputInFlight("t1")).toBe(false);
    // 超时、终端退出也放开。
    const q = mgr.deliver("t1", "x", { startWaitMs: 0, timeoutMs: 500, idleMs: 60_000 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(await q).toBe("timeout");
    expect(mgr.autoInputInFlight("t1")).toBe(false);
  });

  it("reserve shows as an automatic input in flight until released, alongside a deliver, and releases only once (follow-up D)", async () => {
    const { mgr, spawned } = setup();
    mgr.open("t1", spec, opts);
    const release = mgr.reserve("t1");
    expect(mgr.autoInputInFlight("t1")).toBe(true);
    expect(mgr.autoInputInFlight("t2")).toBe(false);
    const p = mgr.deliver("t1", "x", { startWaitMs: 0 });
    spawned[0].pty.emit("ready");
    await vi.advanceTimersByTimeAsync(7000);
    expect(await p).toBe("sent");
    // deliver 完了、预留还在
    expect(mgr.autoInputInFlight("t1")).toBe(true);
    release();
    release();
    expect(mgr.autoInputInFlight("t1")).toBe(false);
    // 重复 release 不会吃掉别人的预留
    const other = mgr.reserve("t1");
    release();
    expect(mgr.autoInputInFlight("t1")).toBe(true);
    other();
    expect(mgr.autoInputInFlight("t1")).toBe(false);
  });

  it("deliver re-checks right before the paste and writes nothing when the re-check fails (I2)", async () => {
    const { mgr, spawned } = setup();
    mgr.open("t1", spec, opts);
    let allowed = true;
    let seenInFlight: boolean | null = null;
    const recheck = vi.fn(() => {
      // 复查时自己这一次不算「在递」：否则 guard 永远是 busy。
      seenInFlight = mgr.autoInputInFlight("t1");
      return allowed;
    });
    const p = mgr.deliver("t1", "通知", { startWaitMs: 0, recheck });
    await vi.advanceTimersByTimeAsync(2000);
    expect(recheck).not.toHaveBeenCalled(); // 输入框还没就绪：还没到粘贴的时候
    allowed = false;
    spawned[0].pty.emit("ready");
    await vi.advanceTimersByTimeAsync(2000);
    expect(await p).toBe("blocked");
    expect(recheck).toHaveBeenCalledTimes(1);
    expect(seenInFlight).toBe(false);
    expect(spawned[0].pty.written).toEqual([]);
    expect(mgr.autoInputInFlight("t1")).toBe(false);

    allowed = true;
    const ok = mgr.deliver("t1", "通知", { startWaitMs: 0, recheck });
    await vi.advanceTimersByTimeAsync(7000);
    expect(await ok).toBe("sent");
    expect(spawned[0].pty.written).toEqual(["\x1b[200~通知\x1b[201~", "\r"]);
  });

  it("output that starts while an async re-check is out sends the delivery back to waiting (BTL-300)", async () => {
    const { mgr, spawned } = setup();
    mgr.open("t1", spec, opts);
    spawned[0].pty.emit("ready");
    let answer!: (ok: boolean) => void;
    const recheck = vi.fn(() => new Promise<boolean>((r) => (answer = r)));
    const p = mgr.deliver("t1", "通知", { startWaitMs: 0, recheck });
    await vi.advanceTimersByTimeAsync(1000);
    expect(recheck).toHaveBeenCalledTimes(1);
    // 回问期间 claude 开始了一轮：答复是能贴，但不能贴进忙着的 session。
    spawned[0].pty.emit("working…");
    answer(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(spawned[0].pty.written).toEqual([]);
    // 再静下来以后照常复查、粘贴。
    await vi.advanceTimersByTimeAsync(1000);
    expect(recheck).toHaveBeenCalledTimes(2);
    answer(true);
    await vi.advanceTimersByTimeAsync(7000);
    expect(await p).toBe("sent");
    expect(spawned[0].pty.written).toEqual(["\x1b[200~通知\x1b[201~", "\r"]);
  });

  it("a terminal paused by flow control counts as producing output, not idle (BTL-300)", async () => {
    const { mgr, spawned } = setup();
    mgr.open("t1", spec, opts);
    spawned[0].pty.emit("ready");
    await vi.advanceTimersByTimeAsync(2000);
    mgr.pause("t1");
    const p = mgr.deliver("t1", "通知", { startWaitMs: 0, timeoutMs: 5000 });
    await vi.advanceTimersByTimeAsync(3000);
    expect(spawned[0].pty.written).toEqual([]);
    expect(Date.now() - mgr.lastOutputAt("t1")).toBeLessThan(200);
    mgr.resume("t1");
    await vi.advanceTimersByTimeAsync(9000);
    expect(await p).toBe("sent");
  });

  it("a second deliver on the same terminal sees the first one in flight in its re-check (I2)", async () => {
    const { mgr, spawned } = setup();
    mgr.open("t1", spec, opts);
    spawned[0].pty.emit("ready");
    const first = mgr.deliver("t1", "一", { startWaitMs: 0, recheck: () => !mgr.autoInputInFlight("t1") });
    const second = mgr.deliver("t1", "二", { startWaitMs: 0, recheck: () => !mgr.autoInputInFlight("t1") });
    await vi.advanceTimersByTimeAsync(7000);
    // 两个都等到了输入框就绪；先复查的那个看到另一个还在递，不贴。
    const results = await Promise.all([first, second]);
    expect(results.filter((r) => r === "blocked")).toHaveLength(1);
    expect(results.filter((r) => r === "sent")).toHaveLength(1);
  });

  it("remembers when a terminal was opened; 0 when it is not open (R36)", async () => {
    const { mgr, spawned } = setup();
    expect(mgr.openedAt("t1")).toBe(0);
    await vi.advanceTimersByTimeAsync(5000);
    mgr.open("t1", spec, opts);
    expect(mgr.openedAt("t1")).toBe(Date.now());
    spawned[0].pty.emitExit(0);
    expect(mgr.openedAt("t1")).toBe(0);
  });

  it("killAll kills every terminal", () => {
    const { mgr, spawned } = setup();
    mgr.open("a", spec, opts);
    mgr.open("b", spec, opts);
    mgr.killAll();
    expect(spawned.every((s) => s.pty.killed)).toBe(true);
    expect(mgr.openIds()).toEqual([]);
  });

  it("logs instead of throwing when the pty rejects write/resize/kill", () => {
    const { factory, spawned } = fakePtyFactory();
    const logs: string[] = [];
    const mgr = new PtyManager(factory, { data: () => undefined, exit: () => undefined }, () => Date.now(), (m) => logs.push(m));
    mgr.open("a", spec, opts);
    const boom = () => {
      throw new Error("EBADF");
    };
    spawned[0].pty.write = boom;
    spawned[0].pty.resize = boom;
    spawned[0].pty.kill = boom;
    expect(() => {
      mgr.write("a", "x");
      mgr.resize("a", 80, 24);
      mgr.kill("a");
      mgr.killAll();
    }).not.toThrow();
    expect(logs).toHaveLength(4);
    expect(logs[0]).toContain("write failed");
  });
  it("does not let output from an exited process leak into a re-opened terminal", () => {
    const { mgr, spawned, data } = setup();
    mgr.open("t1", spec, opts);
    spawned[0].pty.emitExit(0);
    mgr.open("t1", spec, opts);
    spawned[0].pty.emit("late");
    expect(data.filter(([id, d]) => id === "t1" && d === "late")).toEqual([]);
    expect(mgr.snapshot("t1")).toEqual({ data: "", exitCode: null });
  });

  it("drops output that arrives after the process exited", () => {
    const { mgr, spawned, data } = setup();
    mgr.open("t1", spec, opts);
    spawned[0].pty.emit("before");
    spawned[0].pty.emitExit(0);
    spawned[0].pty.emit("trailing");
    expect(data).toEqual([["t1", "before"]]);
    expect(mgr.snapshot("t1")).toEqual({ data: "before", exitCode: 0 });
  });
});

describe("PtyManager.pid", () => {
  it("gives the process id of an open terminal and null otherwise", () => {
    const { factory, spawned } = fakePtyFactory();
    const pty = new PtyManager(factory, { data: () => undefined, exit: () => undefined });
    expect(pty.pid("t1")).toBeNull();
    pty.open("t1", { file: "/bin/claude", args: [] }, { cwd: "/", env: {} });
    expect(pty.pid("t1")).toBe(spawned[0].pty.pid);
    spawned[0].pty.emitExit(0);
    expect(pty.pid("t1")).toBeNull();
  });
});

describe("PtyManager.screenNeedsUser", () => {
  it("is true while a permission prompt or a startup dialog is on the live screen, false otherwise", async () => {
    const { mgr, spawned } = setup();
    expect(mgr.screenNeedsUser("t1")).toBe(false);
    mgr.open("t1", spec, opts);
    spawned[0].pty.emit("收到：做完了\r\n> ");
    await mgr.screenSettled("t1");
    expect(mgr.screenNeedsUser("t1")).toBe(false);
    spawned[0].pty.emit("Bash command\r\n\x1b[1mDo you want to proceed?\x1b[0m\r\n ❯ 1. Yes");
    await mgr.screenSettled("t1");
    expect(mgr.screenNeedsUser("t1")).toBe(true);
    expect(mgr.permissionShowing("t1")).toBe(true);
    // 回答之后 claude 清屏重画：提示不在屏幕上了
    spawned[0].pty.emit("\x1b[2J\x1b[H> ");
    await mgr.screenSettled("t1");
    expect(mgr.screenNeedsUser("t1")).toBe(false);
    expect(mgr.permissionShowing("t1")).toBe(false);

    mgr.open("t2", spec, opts);
    spawned[1].pty.emit("\x1b[1m Do you trust the files in this folder?\x1b[0m\r\n ❯ 1. Yes, proceed");
    await mgr.screenSettled("t2");
    expect(mgr.screenNeedsUser("t2")).toBe(true);
    expect(mgr.permissionShowing("t2")).toBe(false);
    // 退出之后不再看缓冲：终端已经不在了
    spawned[1].pty.emitExit(0);
    expect(mgr.screenNeedsUser("t2")).toBe(false);
  });
});

describe("PtyManager screen reads (BTL-277 lazy parsing)", () => {
  const RULE = "─".repeat(120);
  const spinner = (n: number) => `\x1b[?2026h\r\x1b[3A\x1b[2K✻ Thinking… (${n}s)\r\n\x1b[2K${RULE}\r\n\x1b[2K❯ \r\n\x1b[2K${RULE}\x1b[?2026l`;

  it("answers without waiting for parsing: what was written is on the screen the moment it is read", () => {
    const { mgr, spawned } = setup();
    mgr.open("t1", spec, opts);
    spawned[0].pty.emit("Bash command\r\nDo you want to proceed?\r\n ❯ 1. Yes");
    // 不 await screenSettled：读的时候同步解析完。
    expect(mgr.permissionShowing("t1")).toBe(true);
    spawned[0].pty.emit(`\x1b[2J\x1b[H${RULE}\r\n❯ 你好\r\n${RULE}\r\n  ? for shortcuts`);
    expect(mgr.permissionShowing("t1")).toBe(false);
    expect(mgr.startupDialogShowing("t1")).toBe(false);
    expect(mgr.screenLines("t1")[1]).toBe("❯ 你好");
  });

  it("still finds a prompt drawn after more output than the screen keeps unparsed (rebuilt from the replay buffer)", () => {
    const { mgr, spawned } = setup();
    mgr.open("t1", spec, opts);
    let n = 0;
    let written = 0;
    while (written < 600 * 1024) {
      const f = spinner(n++);
      written += f.length;
      spawned[0].pty.emit(f);
    }
    spawned[0].pty.emit(`\x1b[4A\x1b[J${RULE}\r\n Bash command\r\n Do you want to proceed?\r\n ❯ 1. Yes`);
    expect(mgr.permissionShowing("t1")).toBe(true);
    expect(mgr.screenNeedsUser("t1")).toBe(true);
    spawned[0].pty.emit(`\x1b[4A\x1b[J${RULE}\r\n❯ draft\r\n${RULE}\r\n`);
    expect(mgr.permissionShowing("t1")).toBe(false);
  });

  it("rebuilding the screen leaves the replay buffer alone: a renderer that fell behind still gets just the missing part", () => {
    const { mgr, spawned } = setup();
    mgr.open("t1", spec, opts);
    spawned[0].pty.emit("start\r\n");
    const { mark } = mgr.snapshotAt("t1");
    // 比屏幕排队的上限多（读屏幕前会当场解析几次）、比回放缓冲（上限加余量）少：缓冲还留着 mark 之后的全部。
    const line = `${"z".repeat(98)}\r\n`;
    let more = "";
    while (more.length < 290 * 1024) more += line;
    spawned[0].pty.emit(more);
    expect(mgr.permissionShowing("t1")).toBe(false);
    expect(mgr.since("t1", mark)?.data).toBe(more);
  });
});

describe("PtyManager.clearScrollback (BTL-306)", () => {
  const ROWS = 30;
  /** 一屏多的旧输出：最后一行 old 60，前面的早就滚进回滚区了。 */
  const OLD = Array.from({ length: 60 }, (_, i) => `old ${i + 1}\r\n`).join("");
  /**
   * Claude Code 2.1.337 经典（非全屏）界面里 /clear 实际发出的字节（在 macOS 上用 pty 抓的）：ESC[H，逐行 ESC[2K ESC[1B 擦掉可见的那一屏，
   * 再 ESC[H 从头画新的 banner。没有 ESC[2J，也没有清回滚区的 ESC[3J：回滚区里的旧内容一直留着。
   */
  const CLAUDE_CLEAR = `\x1b[H${"\x1b[2K\x1b[1B".repeat(ROWS)}\x1b[H`;
  const BANNER = "Claude Code v2.1.337\r\n\r\n❯ /clear\r\n";

  /** 用一个带回滚区的 xterm 把字节画出来（和渲染进程的 xterm 同一个解析器），返回全部行（回滚区加屏幕），去掉空行。 */
  async function render(data: string): Promise<string[]> {
    const { Terminal } = await import("@xterm/headless");
    const t = new Terminal({ cols: 100, rows: ROWS, scrollback: 3000, allowProposedApi: true, logLevel: "off" });
    await new Promise<void>((r) => t.write(data, r));
    const b = t.buffer.active;
    const out: string[] = [];
    for (let i = 0; i < b.length; i++) {
      const l = b.getLine(i)?.translateToString(true) ?? "";
      if (l.trim() !== "") out.push(l);
    }
    t.dispose();
    return out;
  }

  function opened(at = 1000) {
    // 只假装时钟：xterm 画完的回调要靠真的定时器。
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(at);
    const s = setup();
    s.mgr.open("t1", { file: "/bin/claude", args: [] }, { cwd: "/w", env: {}, cols: 100, rows: ROWS });
    return s;
  }
  afterEach(() => vi.useRealTimers());

  it("root cause: Claude Code's /clear leaves the old output in the scrollback of the terminal", async () => {
    const { mgr, spawned } = opened();
    spawned[0].pty.emit(OLD);
    spawned[0].pty.emit(CLAUDE_CLEAR + BANNER);
    const lines = await render(mgr.snapshot("t1").data);
    expect(lines).toContain("old 1");
    expect(lines.at(-1)).toBe("❯ /clear");
  });

  it("appends ESC[3J to the terminal's output: the renderer gets it, and the replay buffer and since() keep it in order", () => {
    const { mgr, spawned, data } = opened();
    spawned[0].pty.emit(OLD);
    const { mark } = mgr.snapshotAt("t1");
    expect(mgr.clearScrollback("t1", 2000)).toBe(true);
    spawned[0].pty.emit(CLAUDE_CLEAR + BANNER);
    expect(data.map(([id, d]) => [id, d])).toEqual([["t1", OLD], ["t1", "\x1b[3J"], ["t1", CLAUDE_CLEAR + BANNER]]);
    expect(mgr.snapshot("t1").data).toBe(`${OLD}\x1b[3J${CLAUDE_CLEAR}${BANNER}`);
    expect(mgr.since("t1", mark)?.data).toBe(`\x1b[3J${CLAUDE_CLEAR}${BANNER}`);
  });

  it("whether the hook lands before or after Claude Code redraws, the replayed terminal shows only the new session", async () => {
    for (const hookFirst of [true, false]) {
      const { mgr, spawned } = opened();
      spawned[0].pty.emit(OLD);
      if (hookFirst) mgr.clearScrollback("t1", 2000);
      spawned[0].pty.emit(CLAUDE_CLEAR + BANNER);
      if (!hookFirst) mgr.clearScrollback("t1", 2000);
      expect(await render(mgr.snapshot("t1").data)).toEqual(["Claude Code v2.1.337", "❯ /clear"]);
      // 之后的输出照常接在后面。
      spawned[0].pty.emit("new reply\r\n");
      expect((await render(mgr.snapshot("t1").data)).at(-1)).toBe("new reply");
    }
  });

  it("keeps the main-process screen, the draft and the output clock as they were", () => {
    const { mgr, spawned } = opened();
    spawned[0].pty.emit(`${OLD}❯ draft`);
    const before = mgr.screenLines("t1");
    const lastOutput = mgr.lastOutputAt("t1");
    vi.setSystemTime(5000);
    mgr.clearScrollback("t1", 5000);
    expect(mgr.screenLines("t1")).toEqual(before);
    expect(mgr.lastOutputAt("t1")).toBe(lastOutput);
    expect(mgr.lastUserInputAt("t1")).toBe(0);
  });

  it("does nothing for another terminal, a closed one, or a /clear that happened before this terminal was opened", () => {
    const { mgr, spawned, data } = opened(1000);
    mgr.open("t2", { file: "/bin/claude", args: [] }, { cwd: "/w", env: {} });
    spawned[0].pty.emit("one");
    spawned[1].pty.emit("two");
    expect(mgr.clearScrollback("t2", 2000)).toBe(true);
    expect(mgr.snapshot("t1").data).toBe("one");
    expect(mgr.snapshot("t2").data).toBe("two\x1b[3J");
    // 终端重开以前的 /clear（迟到的 hook）：不能清掉重开以后的内容。
    expect(mgr.clearScrollback("t1", 999)).toBe(false);
    expect(mgr.clearScrollback("nope", 2000)).toBe(false);
    spawned[0].pty.emitExit(0);
    expect(mgr.clearScrollback("t1", 2000)).toBe(false);
    expect(mgr.snapshot("t1").data).toBe("one");
    expect(data.filter(([id]) => id === "t1").map(([, d]) => d)).toEqual(["one"]);
  });
});

describe("PtyManager.clearScrollback waits out a control sequence split across chunks (BTL-306 review)", () => {
  async function render(data: string): Promise<string[]> {
    const { Terminal } = await import("@xterm/headless");
    const t = new Terminal({ cols: 80, rows: 10, scrollback: 100, allowProposedApi: true, logLevel: "off" });
    await new Promise<void>((r) => t.write(data, r));
    const out: string[] = [];
    for (let i = 0; i < t.buffer.active.length; i++) {
      const l = t.buffer.active.getLine(i)?.translateToString(true) ?? "";
      if (l.trim() !== "") out.push(l);
    }
    t.dispose();
    return out;
  }

  for (const [name, head, tail] of [
    ["CSI", "old\r\n\x1b[", "1mworld"],
    ["OSC ended by BEL", "old\r\n\x1b]0;tit", "le\x07world"],
    ["OSC ended by ST, cut between ESC and \\", "old\r\n\x1b]0;title\x1b", "\\world"],
    ["DCS", "old\r\n\x1bP1$r", "0m\x1b\\world"],
  ] as const) {
    it(`${name}: ESC[3J goes in right after the sequence ends, not inside it`, async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const { mgr, spawned, data } = setup();
      mgr.open("t1", spec, opts);
      spawned[0].pty.emit(head);
      expect(mgr.clearScrollback("t1", Date.now())).toBe(true);
      // 还没补：序列还没结束。
      expect(data.map(([, d]) => d)).toEqual([head]);
      spawned[0].pty.emit(tail);
      expect(data.map(([, d]) => d)).toEqual([head, tail, "\x1b[3J"]);
      expect(mgr.snapshot("t1").data).toBe(`${head}${tail}\x1b[3J`);
      // 画出来没有序列的残渣。
      expect(await render(mgr.snapshot("t1").data)).toEqual(["old", "world"]);
      // 补过一次就完了：之后的输出不再带 ESC[3J。
      spawned[0].pty.emit("more");
      expect(data.at(-1)?.[1]).toBe("more");
      vi.useRealTimers();
    });
  }

  it("a sequence that never ends does not hold the clear back forever, and two clears while waiting add one ESC[3J", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { mgr, spawned, data } = setup();
    mgr.open("t1", spec, opts);
    spawned[0].pty.emit("\x1bP");
    mgr.clearScrollback("t1", Date.now());
    mgr.clearScrollback("t1", Date.now());
    spawned[0].pty.emit("x".repeat(70 * 1024));
    expect(data.filter(([, d]) => d === "\x1b[3J")).toHaveLength(1);
    vi.useRealTimers();
  });
});

describe("escapeStateAfter", () => {
  it("knows where the stream stops", () => {
    expect(escapeStateAfter(EscState.Ground, "plain text")).toBe(EscState.Ground);
    expect(escapeStateAfter(EscState.Ground, "\x1b[2K\x1b[1B\x1b[H")).toBe(EscState.Ground);
    expect(escapeStateAfter(EscState.Ground, "a\x1b")).toBe(EscState.Esc);
    expect(escapeStateAfter(EscState.Ground, "a\x1b[38;5")).toBe(EscState.Csi);
    expect(escapeStateAfter(EscState.Csi, "2;1m")).toBe(EscState.Ground);
    expect(escapeStateAfter(EscState.Ground, "\x1b]8;;https://x")).toBe(EscState.Osc);
    expect(escapeStateAfter(EscState.Osc, "still the url")).toBe(EscState.Osc);
    expect(escapeStateAfter(EscState.Osc, "end\x07text")).toBe(EscState.Ground);
    expect(escapeStateAfter(EscState.Osc, "\x1b\\")).toBe(EscState.Ground);
    expect(escapeStateAfter(EscState.Ground, "\x1b(")).toBe(EscState.EscInter);
    expect(escapeStateAfter(EscState.EscInter, "B")).toBe(EscState.Ground);
    expect(escapeStateAfter(EscState.Ground, "\x1b[12\x18")).toBe(EscState.Ground);
    expect(escapeStateAfter(EscState.Dcs, "q#0;2\x07more")).toBe(EscState.Dcs);
  });
});

describe("trimBuffer", () => {
  it("keeps short buffers and cuts long ones at a line boundary", () => {
    expect(trimBuffer("abc")).toBe("abc");
    const long = `\x1b[31m${"x".repeat(BUFFER_LIMIT)}\nnext line`;
    const t = trimBuffer(long);
    expect(t.length).toBeLessThanOrEqual(BUFFER_LIMIT);
    expect(t.startsWith("x") || t.startsWith("next")).toBe(true);
    const lines = `${"a".repeat(100)}\n`.repeat(Math.ceil(BUFFER_LIMIT / 101) + 50);
    expect(trimBuffer(lines).startsWith("a".repeat(100))).toBe(true);
  });
});

describe("nextDraftLength", () => {
  it("typed text without enter is a draft", () => {
    expect(nextDraftLength(0, "hel")).toBe(3);
  });
  it("enter clears the draft", () => {
    expect(nextDraftLength(3, "lo\r")).toBe(0);
  });
  it("backspace and ctrl-u shrink or clear it", () => {
    expect(nextDraftLength(2, "\x7f")).toBe(1);
    expect(nextDraftLength(0, "\x7f")).toBe(0);
    expect(nextDraftLength(5, "\x15")).toBe(0);
    expect(nextDraftLength(5, "\x03")).toBe(0);
  });
  it("escape sequences are not a draft", () => {
    expect(nextDraftLength(0, "\x1b[<64;10;5M\x1b[A\x1b[I\x1bOA")).toBe(0);
  });
  it("multi-line paste stays a draft; a lone newline is a draft; carriage return still clears", () => {
    expect(nextDraftLength(0, "\x1b[200~a\nb\n\x1b[201~")).toBe(4);
    expect(nextDraftLength(0, "\n")).toBe(1);
    expect(nextDraftLength(4, "\r")).toBe(0);
  });
  it("pasted text counts", () => {
    expect(nextDraftLength(0, "\x1b[200~abc\x1b[201~")).toBe(3);
  });
});

describe("nextDraftLength: clearing keys (BTL-269 C)", () => {
  it("Esc Esc clears, Ctrl-W and Option-Backspace delete one word", () => {
    expect(nextDraftLength(5, "\x1b\x1b")).toBe(0);
    expect(nextDraftLength(0, "\x1b\x1b[A")).toBe(0);
    // Alt+方向键（有的终端发 \x1b\x1b[A）不是 Esc Esc，不清空。
    expect(nextDraftLength(5, "\x1b\x1b[A")).toBe(5);
    expect(nextDraftLength(5, "\x1b\x1bOB")).toBe(5);
  });
});

describe("PtyManager draft: clearing keys and the screen (BTL-269 C)", () => {
  // 只假 Date：xterm 解析屏幕用真的定时器。
  beforeEach(() => vi.useFakeTimers({ toFake: ["Date"] }));
  afterEach(() => vi.useRealTimers());
  const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
  const RULE = "─".repeat(120);

  it("two separate Esc presses clear the draft; a slow second Esc does not", () => {
    const { mgr } = setup();
    mgr.open("t1", spec, opts);
    mgr.write("t1", "hello");
    mgr.write("t1", "\x1b");
    later(300);
    mgr.write("t1", "\x1b");
    expect(mgr.hasDraft("t1")).toBe(false);
    mgr.write("t1", "again");
    mgr.write("t1", "\x1b");
    later(3000);
    mgr.write("t1", "\x1b");
    expect(mgr.hasDraft("t1")).toBe(true);
  });

  it("Ctrl-W and Option-Backspace delete words: the last word gone leaves no draft", () => {
    const { mgr } = setup();
    mgr.open("t1", spec, opts);
    mgr.write("t1", "fix it");
    mgr.write("t1", "\x17");
    expect(mgr.hasDraft("t1")).toBe(true);
    mgr.write("t1", "\x17");
    expect(mgr.hasDraft("t1")).toBe(false);
    mgr.write("t1", "go");
    mgr.write("t1", "\x1b\x7f");
    expect(mgr.hasDraft("t1")).toBe(false);
  });

  it("a stale count is dropped once the screen shows an empty input box (keys we can't follow: Ctrl-K, history edits)", async () => {
    const { mgr, spawned } = setup();
    mgr.open("t1", spec, opts);
    spawned[0].pty.emit(`${RULE}\r\n❯ draft\r\n${RULE}`);
    mgr.write("t1", "draft");
    await mgr.screenSettled("t1");
    later(10_000);
    expect(mgr.hasDraft("t1")).toBe(true);
    mgr.write("t1", "\x01\x0b"); // Ctrl-A, Ctrl-K: the box is empty now, the count does not know
    spawned[0].pty.emit("\x1b[2J\x1b[H" + `${RULE}\r\n❯ \r\n${RULE}`);
    await mgr.screenSettled("t1");
    // 刚按过键：屏幕可能还没跟上，先按计数。
    expect(mgr.hasDraft("t1")).toBe(true);
    later(10_000);
    expect(mgr.hasDraft("t1")).toBe(false);
    // 灰色的建议不算草稿。
    spawned[0].pty.emit("\x1b[2;3H\x1b[2mrun the tests\x1b[22m");
    await mgr.screenSettled("t1");
    later(10_000);
    expect(mgr.hasDraft("t1")).toBe(false);
  });

  it("deliver pastes when only the status line below the box keeps redrawing: the content above it is stable", async () => {
    const { mgr, spawned } = setup();
    mgr.open("t1", spec, opts);
    mgr.markStarted("t1");
    const draw = (n: number) => spawned[0].pty.emit("\x1b[2J\x1b[H" + `● done\r\n${RULE}\r\n❯ \r\n${RULE}\r\n  ctx ${n}%`);
    draw(0);
    await mgr.screenSettled("t1");
    const p = mgr.deliver("t1", "hi", { idleMs: 800, screenStableMs: 1000 });
    for (let i = 1; i <= 8 && spawned[0].pty.written.length === 0; i++) {
      later(300);
      draw(i);
      await mgr.screenSettled("t1");
      await new Promise((r) => setTimeout(r, 150));
    }
    expect(spawned[0].pty.written[0]).toBe("\x1b[200~hi\x1b[201~");
    mgr.kill("t1");
    await p;
  });

  it("a terminal open for long without a SessionStart does not wait another minute before the stable screen counts (BTL-279)", async () => {
    const { mgr, spawned } = setup();
    mgr.open("t1", spec, opts);
    // SessionStart 没来（hook 没通）、终端开了好几分钟。之前「起来了」从这次 deliver 开始算 60 秒，而 deliver 也只等 60 秒：
    // 状态栏一直在刷新时永远等不到，每次都超时。
    later(5 * 60_000);
    const draw = (n: number) => spawned[0].pty.emit("\x1b[2J\x1b[H" + `● done\r\n${RULE}\r\n❯ \r\n${RULE}\r\n  ctx ${n}%`);
    draw(0);
    await mgr.screenSettled("t1");
    const p = mgr.deliver("t1", "hi", { idleMs: 800, screenStableMs: 1000, timeoutMs: 60_000 });
    for (let i = 1; i <= 8 && spawned[0].pty.written.length === 0; i++) {
      later(300);
      draw(i);
      await mgr.screenSettled("t1");
      await new Promise((r) => setTimeout(r, 150));
    }
    expect(spawned[0].pty.written[0]).toBe("\x1b[200~hi\x1b[201~");
    mgr.kill("t1");
    await p;
  });

  it("the box is not recognised (footer too tall) and the last line keeps redrawing: the screen down to the last rule being stable counts (BTL-279)", async () => {
    const { mgr, spawned } = setup();
    mgr.open("t1", spec, opts);
    mgr.markStarted("t1");
    const footer = Array.from({ length: 12 }, (_, i) => `  status ${i}`).join("\r\n");
    const draw = (n: number) => spawned[0].pty.emit("\x1b[2J\x1b[H" + `● done\r\n${RULE}\r\n❯ \r\n${RULE}\r\n${footer}\r\n  tick ${n}`);
    draw(0);
    await mgr.screenSettled("t1");
    const p = mgr.deliver("t1", "hi", { idleMs: 800, screenStableMs: 1000, timeoutMs: 60_000 });
    for (let i = 1; i <= 8 && spawned[0].pty.written.length === 0; i++) {
      later(300);
      draw(i);
      await mgr.screenSettled("t1");
      await new Promise((r) => setTimeout(r, 150));
    }
    expect(spawned[0].pty.written[0]).toBe("\x1b[200~hi\x1b[201~");
    mgr.kill("t1");
    await p;
  });

  it("the stable-screen fallback never pastes while the spinner turns or a dialog is up (BTL-279)", async () => {
    const { mgr, spawned } = setup();
    mgr.open("t1", spec, opts);
    mgr.markStarted("t1");
    const footer = Array.from({ length: 12 }, (_, i) => `  status ${i}`).join("\r\n");
    const draw = (n: number) => spawned[0].pty.emit("\x1b[2J\x1b[H" + `● step\r\n✻ Working… (esc to interrupt)\r\n${RULE}\r\n❯ \r\n${RULE}\r\n${footer}\r\n  tick ${n}`);
    draw(0);
    await mgr.screenSettled("t1");
    const p = mgr.deliver("t1", "hi", { idleMs: 800, screenStableMs: 1000, timeoutMs: 3000 });
    for (let i = 1; i <= 12; i++) {
      later(300);
      draw(i);
      await mgr.screenSettled("t1");
      await new Promise((r) => setTimeout(r, 150));
    }
    expect(spawned[0].pty.written).toEqual([]);
    mgr.kill("t1");
    await p;
  });

  it("text in the box the user did not type is not their draft: Shipherd's unsubmitted paste, claude's suggested next line", async () => {
    const { mgr, spawned } = setup();
    mgr.open("t1", spec, opts);
    // 没打过字：输入框里的字（不是暗色的建议、也不是用户打的）不当草稿。
    spawned[0].pty.emit(`${RULE}\r\n❯ \x1b[38;2;153;153;153mrun the tests\x1b[39m\r\n${RULE}`);
    await mgr.screenSettled("t1");
    later(10_000);
    expect(mgr.hasDraft("t1")).toBe(false);
    // 用户打字、回车提交了：之后输入框里出现的字也不算。
    mgr.write("t1", "go\r");
    spawned[0].pty.emit("\x1b[2J\x1b[H" + `${RULE}\r\n❯ leftover paste\r\n${RULE}`);
    await mgr.screenSettled("t1");
    later(10_000);
    expect(mgr.hasDraft("t1")).toBe(false);
  });

  it("a draft the user typed that reads like the placeholder (Try \"…\") is kept after they pause (PR #108 review)", async () => {
    const { mgr, spawned } = setup();
    mgr.open("t1", spec, opts);
    mgr.write("t1", 'Try "the other approach"');
    spawned[0].pty.emit(`${RULE}\r\n❯ Try "the other approach"\x1b[7m \x1b[27m\r\n${RULE}`);
    await mgr.screenSettled("t1");
    later(10_000);
    expect(mgr.hasDraft("t1")).toBe(true);
    later(60_000);
    expect(mgr.hasDraft("t1")).toBe(true);
    // claude 画的提示（光标在第一个字上：反色的 T，后面是暗色）才算空：那时草稿清掉。
    spawned[0].pty.emit("\x1b[2J\x1b[H" + `${RULE}\r\n❯ \x1b[7mT\x1b[27m\x1b[2mry "fix lint errors"\x1b[22m\r\n${RULE}`);
    await mgr.screenSettled("t1");
    later(10_000);
    expect(mgr.hasDraft("t1")).toBe(false);
  });

  it("text in the box counts as a draft even when the count missed it", async () => {
    const { mgr, spawned } = setup();
    mgr.open("t1", spec, opts);
    mgr.write("t1", "x");
    mgr.write("t1", "\x1b");
    mgr.write("t1", "\x1b"); // 计数清零了（以为是 Esc Esc），屏幕上其实还有字
    spawned[0].pty.emit(`${RULE}\r\n❯ x\r\n${RULE}`);
    await mgr.screenSettled("t1");
    later(10_000);
    expect(mgr.hasDraft("t1")).toBe(true);
  });
});

describe("PtyManager draft: multi-line drafts, dictation, NO_COLOR (PR #108 review)", () => {
  // 只假 Date：xterm 解析屏幕用真的定时器。
  beforeEach(() => vi.useFakeTimers({ toFake: ["Date"] }));
  afterEach(() => vi.useRealTimers());
  const later = (ms: number) => vi.setSystemTime(Date.now() + ms);
  const RULE = "─".repeat(120);
  const twoLineBox = `\x1b[2J\x1b[H${RULE}\r\n❯ first line\r\n  \x1b[7m \x1b[27m\r\n${RULE}`;

  for (const [name, newline] of [
    ["\\ then Enter", ["\\", "\r"]],
    ["\\ and Enter in one write", ["\\\r"]],
    ["Option+Enter (\\x1b\\r)", ["\x1b\r"]],
  ] as const) {
    it(`${name} is a new line, not a submit: the draft is kept for 60 s`, async () => {
      const { mgr, spawned } = setup();
      mgr.open("t1", spec, opts);
      mgr.write("t1", "first line");
      for (const d of newline) mgr.write("t1", d);
      expect(mgr.hasDraft("t1")).toBe(true);
      spawned[0].pty.emit(twoLineBox);
      await mgr.screenSettled("t1");
      later(60_000);
      expect(mgr.hasDraft("t1")).toBe(true);
    });
  }

  it("Enter that left the same text in the box (a newline key we don't know) keeps it as the draft", async () => {
    const { mgr, spawned } = setup();
    mgr.open("t1", spec, opts);
    mgr.write("t1", "first line");
    mgr.write("t1", "\r");
    expect(mgr.hasDraft("t1")).toBe(false);
    spawned[0].pty.emit(twoLineBox);
    await mgr.screenSettled("t1");
    later(60_000);
    expect(mgr.hasDraft("t1")).toBe(true);
    // 真的提交了（UserPromptSubmit 来了、输入框空了）：之后出现的字不算。
    mgr.write("t1", "\x15");
    mgr.write("t1", "go\r");
    mgr.markSubmitted("t1");
    spawned[0].pty.emit("\x1b[2J\x1b[H" + `${RULE}\r\n❯ go on\r\n${RULE}`);
    await mgr.screenSettled("t1");
    later(60_000);
    expect(mgr.hasDraft("t1")).toBe(false);
  });

  it("dictated text (all dim, cursor after it) is not an empty box once the user has pressed a key", async () => {
    const { mgr, spawned } = setup();
    mgr.open("t1", spec, opts);
    const dictating = "\x1b[2J\x1b[H" + `${RULE}\r\n❯ \x1b[2mplease fix the\x1b[22m\x1b[7m \x1b[27m\r\n${RULE}`;
    // 用户没碰过：暗色的字是 claude 建议的下一句，输入框算空。
    spawned[0].pty.emit(dictating);
    await mgr.screenSettled("t1");
    later(60_000);
    expect(mgr.inputBoxEmpty("t1")).toBe(true);
    expect(mgr.hasDraft("t1")).toBe(false);
    // 按了听写键（打了一个字又删掉）：同样的暗色字算用户的草稿。
    mgr.write("t1", "x\x7f");
    spawned[0].pty.emit(dictating);
    await mgr.screenSettled("t1");
    later(60_000);
    expect(mgr.inputBoxEmpty("t1")).toBe(false);
    expect(mgr.hasDraft("t1")).toBe(true);
    // claude 的提示（光标领着的暗色字）照样算空。
    spawned[0].pty.emit("\x1b[2J\x1b[H" + `${RULE}\r\n❯ \x1b[7mT\x1b[27m\x1b[2mry\x1b[22m\x1b[5C\x1b[2m"fix lint errors"\x1b[22m\r\n${RULE}`);
    await mgr.screenSettled("t1");
    later(60_000);
    expect(mgr.inputBoxEmpty("t1")).toBe(true);
    expect(mgr.hasDraft("t1")).toBe(false);
  });

  // PR #108 第三轮 review：按过键以后切走（终端失焦，xterm 写 \x1b[O），claude 2.1.332 把提示整段画成暗色、前面没有光标。
  // 这不是听写的字：输入框是空的，过多久都不当草稿，信箱照常能送。
  const unfocusedPlaceholder = "\x1b[2J\x1b[H" + `${RULE}\r\n❯ \x1b[2mTry\x1b[22m\x1b[1C\x1b[2m"fix lint errors"\x1b[22m\r\n${RULE}`;
  for (const [name, keys] of [
    ["Esc", ["\x1b"]],
    ["Shift+Tab", ["\x1b[Z"]],
    ["an arrow key", ["\x1b[A"]],
    ["Ctrl+C", ["\x03"]],
    ["typing then deleting it all", ["ab", "\x7f", "\x7f"]],
    ["Esc Esc (clear the box)", ["x", "\x1b", "\x1b"]],
  ] as const) {
    it(`after ${name} and switching away, the all-dim unfocused placeholder is an empty box, not a draft`, async () => {
      const { mgr, spawned } = setup();
      mgr.open("t1", spec, opts);
      for (const k of keys) mgr.write("t1", k);
      // 焦点报告（claude 开着 1004）：终端自己发的，不算用户输入。
      mgr.write("t1", "\x1b[O");
      spawned[0].pty.emit(unfocusedPlaceholder);
      await mgr.screenSettled("t1");
      later(60 * 60_000);
      expect(mgr.inputBoxEmpty("t1")).toBe(true);
      expect(mgr.hasDraft("t1")).toBe(false);
      later(60 * 60_000);
      expect(mgr.hasDraft("t1")).toBe(false);
      // 切回来（有焦点，光标领着的提示）也一样。
      mgr.write("t1", "\x1b[I");
      spawned[0].pty.emit("\x1b[2J\x1b[H" + `${RULE}\r\n❯ \x1b[7mT\x1b[27m\x1b[2mry\x1b[22m\x1b[1C\x1b[2m"fix lint errors"\x1b[22m\r\n${RULE}`);
      await mgr.screenSettled("t1");
      later(60_000);
      expect(mgr.hasDraft("t1")).toBe(false);
    });
  }

  it("dictation while focused is still a draft after a key press; the unfocused placeholder after it is not", async () => {
    const { mgr, spawned } = setup();
    mgr.open("t1", spec, opts);
    mgr.write("t1", "\x1b");
    spawned[0].pty.emit("\x1b[2J\x1b[H" + `${RULE}\r\n❯ \x1b[2mplease fix the\x1b[22m\x1b[7m \x1b[27m\r\n${RULE}`);
    await mgr.screenSettled("t1");
    later(60_000);
    expect(mgr.hasDraft("t1")).toBe(true);
  });

  it("NO_COLOR: an undimmed Try \"…\" is an empty box until the user types; their own Try \"…\" is a draft", async () => {
    const { mgr, spawned } = setup();
    mgr.open("t1", spec, opts);
    spawned[0].pty.emit(`${RULE}\r\n❯ \x1b[7mT\x1b[27mry "fix lint errors"\r\n${RULE}`);
    await mgr.screenSettled("t1");
    later(60_000);
    expect(mgr.inputBoxEmpty("t1")).toBe(true);
    expect(mgr.hasDraft("t1")).toBe(false);
    mgr.write("t1", 'Try "the other approach"');
    spawned[0].pty.emit("\x1b[2J\x1b[H" + `${RULE}\r\n❯ Try "the other approach"\x1b[7m \x1b[27m\r\n${RULE}`);
    await mgr.screenSettled("t1");
    later(60_000);
    expect(mgr.inputBoxEmpty("t1")).toBe(false);
    expect(mgr.hasDraft("t1")).toBe(true);
  });
});

describe("PtyManager.hasDraft", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("follows write and prefill, and is false for unknown terminals", async () => {
    const { mgr, spawned } = setup();
    expect(mgr.hasDraft("nope")).toBe(false);
    mgr.open("t1", spec, opts);
    expect(mgr.hasDraft("t1")).toBe(false);
    mgr.write("t1", "ab");
    expect(mgr.hasDraft("t1")).toBe(true);
    mgr.write("t1", "\r");
    expect(mgr.hasDraft("t1")).toBe(false);
    spawned[0].pty.emit("ready");
    const p = mgr.prefill("t1", "继续", 800, 5000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(await p).toBe(true);
    expect(mgr.hasDraft("t1")).toBe(true);
  });

  it("tells the owner when a terminal opens", () => {
    const { factory } = fakePtyFactory();
    const opened: string[] = [];
    const mgr = new PtyManager(factory, { data: () => undefined, exit: () => undefined, opened: (id) => opened.push(id) });
    mgr.open("t1", spec, opts);
    expect(opened).toEqual(["t1"]);
    expect(mgr.isOpen("t1")).toBe(true);
  });

  // BTL-242：摘下来的终端不再收数据；挂回去时只补摘下期间的那一段（since），补不上（输出太多被截掉了、终端重开过）才整份重放。
  describe("marks and since", () => {
    it("the snapshot carries a mark; since returns only what came after it", () => {
      const { mgr, spawned } = setup();
      mgr.open("t1", spec, opts);
      spawned[0].pty.emit("hello ");
      const snap = mgr.snapshotAt("t1");
      expect(snap.data).toBe("hello ");
      spawned[0].pty.emit("wor");
      spawned[0].pty.emit("ld");
      const got = mgr.since("t1", snap.mark);
      expect(got).toEqual({ data: "world", exitCode: null, mark: { epoch: snap.mark.epoch, end: snap.mark.end + 5 } });
      expect(mgr.since("t1", got!.mark)).toEqual({ data: "", exitCode: null, mark: got!.mark });
    });

    it("a mark in the middle of a chunk gets the rest of that chunk", () => {
      const { mgr, spawned } = setup();
      mgr.open("t1", spec, opts);
      spawned[0].pty.emit("abcdef");
      const { mark } = mgr.snapshotAt("t1");
      spawned[0].pty.emit("ghij");
      expect(mgr.since("t1", { epoch: mark.epoch, end: mark.end - 2 })?.data).toBe("efghij");
    });

    it("returns null once the part after the mark has been cut from the buffer", () => {
      const { mgr, spawned } = setup();
      mgr.open("t1", spec, opts);
      spawned[0].pty.emit("x");
      const { mark } = mgr.snapshotAt("t1");
      for (let i = 0; i < 6; i++) spawned[0].pty.emit("y".repeat(BUFFER_LIMIT / 2));
      expect(mgr.since("t1", mark)).toBeNull();
    });

    it("returns null for a mark from an earlier run of the same terminal, or one past the end", () => {
      const { mgr, spawned } = setup();
      mgr.open("t1", spec, opts);
      spawned[0].pty.emit("first run");
      const { mark } = mgr.snapshotAt("t1");
      expect(mgr.since("t1", { epoch: mark.epoch, end: mark.end + 1 })).toBeNull();
      spawned[0].pty.emitExit(0);
      mgr.open("t1", spec, opts);
      spawned[1].pty.emit("second run, longer than the first");
      expect(mgr.since("t1", mark)).toBeNull();
      expect(mgr.since("nope", mark)).toBeNull();
    });

    it("after exit: nothing new since the last mark gives the exit code; an older mark gives null", () => {
      const { mgr, spawned } = setup();
      mgr.open("t1", spec, opts);
      spawned[0].pty.emit("bye");
      const { mark } = mgr.snapshotAt("t1");
      spawned[0].pty.emitExit(4);
      expect(mgr.since("t1", mark)).toEqual({ data: "", exitCode: 4, mark });
      expect(mgr.snapshotAt("t1")).toMatchObject({ data: "bye", exitCode: 4, mark });
      expect(mgr.since("t1", { epoch: mark.epoch, end: mark.end - 1 })).toBeNull();
    });
  });
});

