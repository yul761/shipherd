import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { tempDir } from "../test-utils";
import { datedName, freeDatedName, newestDated, parseDated, PerfLog, pruneDatedFiles, utcDay } from "./log-files";

const DAY = 24 * 3600_000;
const T0 = Date.parse("2026-12-04T12:00:00.000Z");

describe("dated file names: one rule for writing, rotating, pruning and finding the newest", () => {
  it("round-trips names and leaves other files alone", () => {
    for (const n of [1, 2, 13]) expect(parseDated(datedName("main-", "2026-12-04", n, ".log"), "main-", ".log")).toEqual({ day: "2026-12-04", n });
    expect(datedName("perf-", "2026-12-04", 1, ".jsonl")).toBe("perf-2026-12-04.jsonl");
    expect(parseDated("main.log", "main-", ".log")).toBeNull();
    expect(parseDated("main-2026-12-04.jsonl", "main-", ".log")).toBeNull();
    expect(parseDated("main-x.log", "main-", ".log")).toBeNull();
  });

  it("picks a free name for a rotation and finds the newest file, by day then by copy", async () => {
    const dir = tempDir();
    for (const name of ["main-2026-12-03.log", "main-2026-12-04.log", "main-2026-12-04.2.log", "main.log", "perf-2026-12-05.jsonl"]) writeFileSync(join(dir, name), "x");
    expect(freeDatedName(dir, "main-", "2026-12-04", ".log", existsSync)).toBe(join(dir, "main-2026-12-04.3.log"));
    expect(freeDatedName(dir, "main-", "2026-12-05", ".log", existsSync)).toBe(join(dir, "main-2026-12-05.log"));
    expect(await newestDated(dir, "main-", ".log")).toBe(join(dir, "main-2026-12-04.2.log"));
    expect(await newestDated(join(dir, "nope"), "main-", ".log")).toBeNull();
  });
});

describe("utcDay", () => {
  it("is the UTC date, like the timestamps inside main.log", () => {
    expect(utcDay(Date.parse("2026-12-04T23:59:59.999Z"))).toBe("2026-12-04");
    expect(utcDay(Date.parse("2026-12-05T00:00:00.000Z"))).toBe("2026-12-05");
  });
});

describe("pruneDatedFiles", () => {
  const make = (dir: string, name: string, bytes = 10) => writeFileSync(join(dir, name), "x".repeat(bytes));

  it("deletes files older than keepDays and keeps the rest and unrelated files", async () => {
    const dir = tempDir();
    for (let i = 0; i < 20; i++) make(dir, `perf-${utcDay(T0 - i * DAY)}.jsonl`);
    make(dir, "main.log");
    make(dir, "perf-notes.txt");
    const removed = await pruneDatedFiles(dir, { prefix: "perf-", ext: ".jsonl", now: T0, keepDays: 14, maxBytes: 1e9 });
    expect(removed).toHaveLength(6);
    const left = readdirSync(dir).filter((n) => n.startsWith("perf-") && n.endsWith(".jsonl"));
    expect(left).toHaveLength(14);
    expect(left).toContain(`perf-${utcDay(T0)}.jsonl`);
    expect(left).toContain(`perf-${utcDay(T0 - 13 * DAY)}.jsonl`);
    expect(existsSync(join(dir, "main.log"))).toBe(true);
    expect(existsSync(join(dir, "perf-notes.txt"))).toBe(true);
  });

  it("deletes the oldest until the total is under maxBytes, but never today's file", async () => {
    const dir = tempDir();
    make(dir, `perf-${utcDay(T0 - 2 * DAY)}.jsonl`, 100);
    make(dir, `perf-${utcDay(T0 - DAY)}.jsonl`, 100);
    make(dir, `perf-${utcDay(T0)}.jsonl`, 100);
    await pruneDatedFiles(dir, { prefix: "perf-", ext: ".jsonl", now: T0, keepDays: 14, maxBytes: 250 });
    expect(readdirSync(dir).sort()).toEqual([`perf-${utcDay(T0 - DAY)}.jsonl`, `perf-${utcDay(T0)}.jsonl`]);
    // 只剩今天的也超了：今天的照留（正在写）。
    await pruneDatedFiles(dir, { prefix: "perf-", ext: ".jsonl", now: T0, keepDays: 14, maxBytes: 50 });
    expect(readdirSync(dir)).toEqual([`perf-${utcDay(T0)}.jsonl`]);
  });

  it("counts numbered files of the same day (main-YYYY-MM-DD.2.log) and a missing directory is not an error", async () => {
    const dir = tempDir();
    make(dir, `main-${utcDay(T0 - 20 * DAY)}.log`);
    make(dir, `main-${utcDay(T0 - 20 * DAY)}.2.log`);
    make(dir, `main-${utcDay(T0)}.log`);
    const removed = await pruneDatedFiles(dir, { prefix: "main-", ext: ".log", now: T0, keepDays: 14, maxBytes: 1e9 });
    expect(removed.sort()).toEqual([`main-${utcDay(T0 - 20 * DAY)}.2.log`, `main-${utcDay(T0 - 20 * DAY)}.log`]);
    expect(await pruneDatedFiles(join(dir, "nope"), { prefix: "main-", ext: ".log", now: T0, keepDays: 14, maxBytes: 1 })).toEqual([]);
  });
});

describe("PerfLog", () => {
  it("appends one JSON line per record into that UTC day's file and prunes when the day changes", async () => {
    const dir = join(tempDir(), "perf");
    let now = T0;
    const log = new PerfLog({ dir, now: () => now, keepDays: 2, maxBytes: 1e9, log: () => undefined });
    await log.append({ a: 1 });
    await log.append({ a: 2 });
    const today = join(dir, `perf-${utcDay(T0)}.jsonl`);
    expect(readFileSync(today, "utf8").trim().split("\n").map((l) => JSON.parse(l))).toEqual([{ a: 1 }, { a: 2 }]);
    now = T0 + 2 * DAY;
    await log.append({ a: 3 });
    // 换天了：保留 2 天，T0 那天的删掉。
    expect(existsSync(today)).toBe(false);
    expect(readFileSync(join(dir, `perf-${utcDay(now)}.jsonl`), "utf8")).toBe('{"a":3}\n');
  });

  it("never throws: an unwritable directory is logged once", async () => {
    const base = tempDir();
    writeFileSync(join(base, "file"), "x");
    const lines: string[] = [];
    const log = new PerfLog({ dir: join(base, "file", "perf"), now: () => T0, keepDays: 14, maxBytes: 1e9, log: (m) => lines.push(m) });
    await log.append({ a: 1 });
    await log.append({ a: 2 });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^perf log: writing .* failed/);
  });
});
