import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildDiagnostics, readLogTail } from "./diag-export";
import { PerfStats } from "./perf-stats";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "diag-"));
  dirs.push(d);
  return d;
};

describe("readLogTail", () => {
  it("returns the last lines, dropping a partial first line when it starts mid-file", async () => {
    const f = join(tmp(), "main.log");
    writeFileSync(f, Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n") + "\n");
    expect(await readLogTail(f, 3)).toEqual(["line 47", "line 48", "line 49"]);
    const tail = await readLogTail(f, 1000, 20);
    expect(tail[tail.length - 1]).toBe("line 49");
    expect(tail.every((l) => /^line \d+$/.test(l))).toBe(true);
  });

  // BTL-299：main.log 按天轮转后，刚过午夜的 main.log 只有几行：不够的从最近一份轮转出去的补在前面。
  it("tops up from the newest rotated file (main-YYYY-MM-DD[.N].log) when main.log is short", async () => {
    const d = tmp();
    writeFileSync(join(d, "main-2026-12-02.log"), "old 1\nold 2\n");
    writeFileSync(join(d, "main-2026-12-03.log"), "a 1\na 2\n");
    writeFileSync(join(d, "main-2026-12-03.2.log"), "b 1\nb 2\nb 3\n");
    writeFileSync(join(d, "main.log"), "new 1\n");
    expect(await readLogTail(join(d, "main.log"), 3)).toEqual(["b 2", "b 3", "new 1"]);
    expect(await readLogTail(join(d, "main.log"), 1)).toEqual(["new 1"]);
  });

  it("returns [] for a missing file", async () => {
    expect(await readLogTail(join(tmp(), "nope.log"))).toEqual([]);
  });
});

describe("buildDiagnostics", () => {
  it("carries the perf windows and caps the log tail, and nothing else from sessions", () => {
    const s = new PerfStats({ now: () => 1000, log: () => undefined, mode: "on" });
    s.send("state:changed");
    const w = s.roll({ p50: 1, p99: 2, max: 3 });
    const d = buildDiagnostics({
      now: 0, version: "3.1.1", versions: { electron: "44" }, platform: "win32", arch: "x64", osRelease: "10.0", cpus: { model: "cpu", count: 8 },
      memory: { totalMb: 32000, freeMb: 4000 }, appMetrics: [], mainMemory: { rss: 1 }, mode: "on",
      current: s.current(), history: [w], logTail: Array.from({ length: 1500 }, (_, i) => `l${i}`),
    });
    expect(d.kind).toBe("shipherd-diagnostics");
    expect(d.logTail).toHaveLength(1000);
    expect(d.logTail[999]).toBe("l1499");
    expect(d.perf.history[0].sends["state:changed"].n).toBe(1);
    expect(Object.keys(d).sort()).toEqual(["app", "generatedAt", "kind", "logTail", "mailbox", "mainMemory", "perf", "processes", "renderer", "schema", "system"]);
    expect(d.renderer).toEqual({ events: [] });
    expect(d.mailbox).toBeNull();
  });
  it("carries the mailbox's state as given (BTL-279: why each message is stuck, how often it was tried)", () => {
    const mailbox = { queued: [{ id: "m1", kind: "shipherd", blockedReason: "unsure", attempts: 4 }], recent: [], inputting: [] };
    const d = buildDiagnostics({
      now: 0, version: "4.3.0", versions: {}, platform: "darwin", arch: "arm64", osRelease: "1", cpus: { model: "cpu", count: 8 },
      memory: { totalMb: 1, freeMb: 1 }, appMetrics: [], mainMemory: {}, mode: "off", current: new PerfStats({ now: () => 0, log: () => undefined, mode: "off" }).current(),
      history: [], logTail: [], mailbox,
    });
    expect(d.mailbox).toEqual(mailbox);
  });
});

// BTL-309：每个进程每分钟的事件循环（p50 / p99 / max）单独排成一列，主进程、渲染进程和报上来的子进程、worker 都在。
describe("perf.eventLoop (BTL-309)", () => {
  it("lists every process's event loop per minute, main and renderer included, oldest first", () => {
    let t = 0;
    const s = new PerfStats({ now: () => t, log: () => undefined, mode: "on" });
    s.renderer({ longTasks: 0, totalMs: 0, maxMs: 0, eld: { p50: 3, p99: 9, max: 20 } });
    s.block({ ms: 400, doing: "tick.mailbox" });
    t = 60_000;
    s.roll({ p50: 1, p99: 50, max: 400 });
    s.loop("core", { kind: "utility", eld: { p50: 2, p99: 8, max: 30 } });
    t = 90_000;
    const d = buildDiagnostics({
      now: t, version: "4.5.0", versions: {}, platform: "darwin", arch: "arm64", osRelease: "x", cpus: { model: "m", count: 8 },
      memory: { totalMb: 1, freeMb: 1 }, appMetrics: [], mainMemory: {}, mode: "on", current: s.current(), history: s.history(), logTail: [],
    });
    expect(d.perf.eventLoop).toEqual({
      main: [{ start: 0, end: 60_000, p50: 1, p99: 50, max: 400, blocks: 1, blockMaxMs: 400 }],
      renderer: [{ start: 0, end: 60_000, p50: 3, p99: 9, max: 20 }],
      core: [{ start: 60_000, end: 90_000, p50: 2, p99: 8, max: 30 }],
    });
  });
});
