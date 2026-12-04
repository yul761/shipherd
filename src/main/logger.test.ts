import { readFileSync, writeFileSync, existsSync, readdirSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createFileLogger } from "./logger";
import { tempDir } from "./test-utils";

const read = (f: string) => (existsSync(f) ? readFileSync(f, "utf8") : "");

describe("createFileLogger", () => {
  it("appends timestamped lines, creating the directory", () => {
    const file = join(tempDir(), "logs", "main.log");
    const log = createFileLogger(file, () => new Date("2026-01-02T03:04:05.000Z"));
    log("hello");
    log("boom", new Error("bad"));
    log.flushSync();
    const lines = readFileSync(file, "utf8").split("\n");
    expect(lines[0]).toBe("2026-01-02T03:04:05.000Z hello");
    expect(lines[1]).toContain("boom Error: bad");
  });

  // BTL-242 审查：flushSync 时还有一批在异步写，进程马上就退：那一批也要同步写下去，而且在后来的行前面。
  it("flushSync while an async write is still running writes that batch too, ahead of the later lines", async () => {
    const file = join(tempDir(), "logs", "main.log");
    const log = createFileLogger(file, () => new Date("2026-01-02T03:04:05.000Z"), undefined, { flushMs: 0 });
    log("one");
    const pending = log.flush();
    log("two");
    log.flushSync();
    expect(read(file)).toMatch(/one\n.*two\n$/s);
    await pending;
    await log.flush();
    const text = read(file);
    expect(text).toContain("one");
    expect(text.indexOf("one")).toBeLessThan(text.indexOf("two"));
  });

  it("never throws when the target is unwritable", async () => {
    const dir = tempDir();
    const blocker = join(dir, "file");
    writeFileSync(blocker, "x");
    const a = createFileLogger(join(blocker, "logs", "main.log"), undefined, undefined, { flushMs: 0 }); // 父路径是文件
    const b = createFileLogger(dir, undefined, undefined, { flushMs: 0 }); // 目标是目录
    expect(() => a("x")).not.toThrow();
    expect(() => b("x")).not.toThrow();
    await a.flush();
    await b.flush();
    expect(() => a.flushSync()).not.toThrow();
    expect(() => b.flushSync()).not.toThrow();
  });

  it("also passes each line to the tee (the dev console)", () => {
    const lines: string[] = [];
    const log = createFileLogger(join(tempDir(), "main.log"), () => new Date("2026-01-02T03:04:05.000Z"), (l) => lines.push(l));
    log("hello");
    log("boom", new Error("bad"));
    expect(lines[0]).toBe("2026-01-02T03:04:05.000Z hello");
    expect(lines[1]).toContain("boom Error: bad");
  });

  // BTL-242：主进程不再每行同步写一次盘，攒一会儿异步写；退出时 flushSync 把剩下的写完。
  it("buffers lines and writes them later, asynchronously and in order", async () => {
    const file = join(tempDir(), "main.log");
    const log = createFileLogger(file, () => new Date("2026-01-02T03:04:05.000Z"), undefined, { flushMs: 10 });
    log("one");
    log("two");
    expect(read(file)).toBe("");
    await vi.waitFor(() => expect(read(file)).toContain("two"));
    log("three");
    await log.flush();
    expect(read(file).split("\n").filter(Boolean).map((l) => l.split(" ")[1])).toEqual(["one", "two", "three"]);
  });

  it("flushSync writes what is still buffered (quitting, a crash)", () => {
    const file = join(tempDir(), "main.log");
    const log = createFileLogger(file, undefined, undefined, { flushMs: 60_000 });
    log("last words");
    expect(read(file)).toBe("");
    log.flushSync();
    expect(read(file)).toContain("last words");
    log.flushSync();
    expect(read(file).match(/last words/g)).toHaveLength(1);
  });

  it("writes right away once the buffer gets large", async () => {
    const file = join(tempDir(), "main.log");
    const log = createFileLogger(file, undefined, undefined, { flushMs: 60_000, maxBuffer: 100 });
    log("x".repeat(200));
    await vi.waitFor(() => expect(read(file)).toContain("x".repeat(200)));
  });
  // BTL-299：main.log 按天（UTC，和每行的时间戳一致）轮转：换天时把旧的改名成 main-YYYY-MM-DD.log，再接着写新的 main.log。
  describe("daily rotation", () => {
    it("moves yesterday's lines to main-<day>.log when the first line of a new day is written", async () => {
      const dir = tempDir();
      const file = join(dir, "main.log");
      let now = new Date("2026-12-03T23:59:59.000Z");
      const log = createFileLogger(file, () => now, undefined, { flushMs: 0, daily: true });
      log("late");
      await log.flush();
      now = new Date("2026-12-04T00:00:01.000Z");
      log("early");
      await log.flush();
      expect(read(join(dir, "main-2026-12-03.log"))).toBe("2026-12-03T23:59:59.000Z late\n");
      expect(read(file)).toBe("2026-12-04T00:00:01.000Z early\n");
    });

    it("splits one batch that crosses midnight between the two files", async () => {
      const dir = tempDir();
      const file = join(dir, "main.log");
      let now = new Date("2026-12-03T23:59:59.000Z");
      const log = createFileLogger(file, () => now, undefined, { flushMs: 60_000, daily: true });
      log("a");
      now = new Date("2026-12-04T00:00:01.000Z");
      log("b");
      await log.flush();
      expect(read(join(dir, "main-2026-12-03.log"))).toContain(" a\n");
      expect(read(file)).toBe("2026-12-04T00:00:01.000Z b\n");
    });

    it("at startup, an existing main.log last written on an earlier day is rotated by its modification day", async () => {
      const dir = tempDir();
      const file = join(dir, "main.log");
      writeFileSync(file, "old\n");
      const t = new Date("2026-11-30T10:00:00.000Z");
      utimesSync(file, t, t);
      const log = createFileLogger(file, () => new Date("2026-12-04T08:00:00.000Z"), undefined, { flushMs: 0, daily: true });
      log("new");
      await log.flush();
      expect(read(join(dir, "main-2026-11-30.log"))).toBe("old\n");
      expect(read(file)).toBe("2026-12-04T08:00:00.000Z new\n");
    });

    it("never overwrites an earlier rotation of the same day; prunes rotated files past the keep window", async () => {
      const dir = tempDir();
      const file = join(dir, "main.log");
      writeFileSync(join(dir, "main-2026-12-03.log"), "first\n");
      writeFileSync(join(dir, "main-2026-11-01.log"), "ancient\n");
      writeFileSync(file, "second\n");
      const t = new Date("2026-12-03T10:00:00.000Z");
      utimesSync(file, t, t);
      const log = createFileLogger(file, () => new Date("2026-12-04T08:00:00.000Z"), undefined, { flushMs: 0, daily: true });
      log("x");
      await log.flush();
      await vi.waitFor(() => expect(existsSync(join(dir, "main-2026-11-01.log"))).toBe(false));
      expect(read(join(dir, "main-2026-12-03.log"))).toBe("first\n");
      expect(read(join(dir, "main-2026-12-03.2.log"))).toBe("second\n");
      expect(readdirSync(dir).sort()).toEqual(["main-2026-12-03.2.log", "main-2026-12-03.log", "main.log"]);
    });

    it("flushSync (quitting) also rotates", () => {
      const dir = tempDir();
      const file = join(dir, "main.log");
      writeFileSync(file, "old\n");
      const t = new Date("2026-12-03T10:00:00.000Z");
      utimesSync(file, t, t);
      const log = createFileLogger(file, () => new Date("2026-12-04T08:00:00.000Z"), undefined, { flushMs: 60_000, daily: true });
      log("bye");
      log.flushSync();
      expect(read(join(dir, "main-2026-12-03.log"))).toBe("old\n");
      expect(read(file)).toBe("2026-12-04T08:00:00.000Z bye\n");
    });

    it("without daily, nothing is rotated", async () => {
      const dir = tempDir();
      const file = join(dir, "main.log");
      writeFileSync(file, "old\n");
      const t = new Date("2026-12-03T10:00:00.000Z");
      utimesSync(file, t, t);
      const log = createFileLogger(file, () => new Date("2026-12-04T08:00:00.000Z"), undefined, { flushMs: 0 });
      log("x");
      await log.flush();
      expect(readdirSync(dir)).toEqual(["main.log"]);
    });
  });
});
