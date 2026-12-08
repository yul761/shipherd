import { describe, expect, it } from "vitest";
import { addBlock, BLOCK_KEYS, BLOCK_TOP, emptyBlocks, mergeBlocks, UNTIMED } from "./blocks";

describe("block summaries (BTL-309)", () => {
  it("counts blocks, keeps the longest few with what was running, and adds them up per activity", () => {
    const b = emptyBlocks();
    addBlock(b, { at: 1, ms: 250, doing: "tick.mailbox" });
    addBlock(b, { at: 2, ms: 900, doing: "ipc turn:board > views.tickets.all" });
    addBlock(b, { at: 3, ms: 300, doing: null });
    addBlock(b, { at: 4, ms: 400, doing: "tick.mailbox" });
    expect(b.n).toBe(4);
    expect(b.totalMs).toBe(1850);
    expect(b.maxMs).toBe(900);
    expect(b.top.map((t) => t.ms)).toEqual([900, 400, 300, 250]);
    expect(b.by["tick.mailbox"]).toEqual({ n: 2, totalMs: 650, maxMs: 400 });
    expect(b.by[UNTIMED]).toEqual({ n: 1, totalMs: 300, maxMs: 300 });
  });

  it("stays bounded however many blocks come in", () => {
    const b = emptyBlocks();
    for (let i = 0; i < 1000; i++) addBlock(b, { at: i, ms: 200 + i, doing: `op ${i} ${"x".repeat(500)}` });
    expect(b.top).toHaveLength(BLOCK_TOP);
    expect(b.top[0].ms).toBe(1199);
    expect(Object.keys(b.by).length).toBeLessThanOrEqual(BLOCK_KEYS + 1);
    expect(b.by["(other)"]?.n).toBe(1000 - BLOCK_KEYS);
    for (const t of b.top) expect((t.doing ?? "").length).toBeLessThanOrEqual(200);
  });

  it("merges two summaries (two reports from the same process in one window)", () => {
    const a = emptyBlocks();
    addBlock(a, { at: 1, ms: 250, doing: "x" });
    const c = emptyBlocks();
    addBlock(c, { at: 2, ms: 500, doing: "x" });
    addBlock(c, { at: 3, ms: 300, doing: "y" });
    mergeBlocks(a, c);
    expect(a.n).toBe(3);
    expect(a.maxMs).toBe(500);
    expect(a.totalMs).toBe(1050);
    expect(a.top.map((t) => t.ms)).toEqual([500, 300, 250]);
    expect(a.by.x).toEqual({ n: 2, totalMs: 750, maxMs: 500 });
  });

  it("ignores garbage from another process", () => {
    const a = emptyBlocks();
    mergeBlocks(a, { n: "x", top: "nope", by: null } as never);
    mergeBlocks(a, null as never);
    expect(a).toEqual(emptyBlocks());
  });
});
