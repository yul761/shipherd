import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Invalidator, windowBackHook } from "./invalidator";
import type { StateScope } from "../../shared/state-scope";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function make() {
  const flushed: StateScope[][] = [];
  let gen = 0;
  const inv = new Invalidator({ emit: (s) => flushed.push(s), onChange: () => gen++, quietMs: 120, maxWaitMs: 250 });
  return { inv, flushed, gen: () => gen };
}

describe("Invalidator", () => {
  it("merges calls within the quiet window into one flush with the union of scopes", () => {
    const { inv, flushed } = make();
    inv.notify();
    inv.notify("activity");
    vi.advanceTimersByTime(60);
    inv.notify("data");
    expect(flushed).toEqual([]);
    vi.advanceTimersByTime(120);
    expect(flushed).toEqual([["data", "activity"]]);
  });

  it("flushes at maxWait even when calls keep coming", () => {
    const { inv, flushed } = make();
    for (let t = 0; t < 300; t += 50) {
      inv.notify("activity");
      vi.advanceTimersByTime(50);
    }
    expect(flushed.length).toBeGreaterThanOrEqual(1);
    expect(flushed[0]).toEqual(["activity"]);
  });

  it("bumps the generation on every call, not at flush", () => {
    const { inv, gen } = make();
    inv.notify();
    inv.notify("procs");
    expect(gen()).toBe(2);
  });

  it("flushNow sends pending scopes at once, and dispose drops them", () => {
    const { inv, flushed } = make();
    inv.notify("procs");
    inv.flushNow();
    expect(flushed).toEqual([["procs"]]);
    inv.notify();
    inv.dispose();
    vi.advanceTimersByTime(1000);
    expect(flushed).toHaveLength(1);
  });

  describe("while the window is hidden (BTL-275)", () => {
    function hidden() {
      const flushed: StateScope[][] = [];
      const invalidated: StateScope[] = [];
      let visible = false;
      const inv = new Invalidator({ emit: (s) => flushed.push(s), onChange: (s) => invalidated.push(s), visible: () => visible, quietMs: 120, maxWaitMs: 250 });
      return { inv, flushed, invalidated, show: (v: boolean) => (visible = v) };
    }

    it("holds the scopes instead of sending them, but still invalidates the view cache at once", () => {
      const w = hidden();
      w.inv.notify("data");
      w.inv.notify("activity");
      vi.advanceTimersByTime(1000);
      expect(w.flushed).toEqual([]);
      expect(w.invalidated).toEqual(["data", "activity"]);
    });

    it("sends everything held since it was hidden in one state:changed when the window comes back", () => {
      const w = hidden();
      w.inv.notify("data");
      vi.advanceTimersByTime(1000);
      w.inv.notify("procs");
      w.inv.notify("data");
      vi.advanceTimersByTime(1000);
      w.inv.notify("activity");
      vi.advanceTimersByTime(1000);
      w.show(true);
      w.inv.resume();
      expect(w.flushed).toEqual([["data", "procs", "activity"]]);
      // 只补发一次
      w.inv.resume();
      vi.advanceTimersByTime(1000);
      expect(w.flushed).toHaveLength(1);
    });

    it("a notify after the window is visible again also carries what was held (no resume needed)", () => {
      const w = hidden();
      w.inv.notify("data");
      vi.advanceTimersByTime(1000);
      w.show(true);
      w.inv.notify("procs");
      vi.advanceTimersByTime(1000);
      expect(w.flushed).toEqual([["data", "procs"]]);
    });

    it("resume while still hidden or with nothing held sends nothing", () => {
      const w = hidden();
      w.inv.resume();
      w.inv.notify("data");
      vi.advanceTimersByTime(1000);
      w.inv.resume();
      expect(w.flushed).toEqual([]);
      w.show(true);
      w.inv.resume();
      w.inv.resume();
      expect(w.flushed).toEqual([["data"]]);
    });

    it("dispose drops what was held", () => {
      const w = hidden();
      w.inv.notify("data");
      vi.advanceTimersByTime(1000);
      w.inv.dispose();
      w.show(true);
      w.inv.resume();
      expect(w.flushed).toEqual([]);
    });
  });

  describe("push and refresh (BTL-298)", () => {
    it("push sends like notify but leaves the view cache alone (the caller already invalidated what changed)", () => {
      const { inv, flushed, gen } = make();
      inv.push("data");
      inv.notify("activity");
      expect(gen()).toBe(1);
      vi.advanceTimersByTime(250);
      expect(flushed).toEqual([["data", "activity"]]);
    });

    it("invalidateAll (a page change) drops every view at most once a second and sends nothing: the page fetches what it shows (BTL-298 follow-up 4)", () => {
      const flushed: StateScope[][] = [];
      const changes: StateScope[] = [];
      let t = 0;
      const inv = new Invalidator({ emit: (s) => flushed.push(s), onChange: (s) => changes.push(s), now: () => t });
      inv.invalidateAll();
      expect(changes).toEqual(["data"]);
      t = 500;
      inv.invalidateAll();
      expect(changes).toEqual(["data"]);
      t = 1500;
      inv.invalidateAll();
      expect(changes).toEqual(["data", "data"]);
      vi.advanceTimersByTime(1000);
      expect(flushed).toEqual([]);
    });

    it("the window-back hook (show, restore, focus) neither invalidates nor sends when nothing was held, three events in a row (BTL-298 follow-up 1)", () => {
      const flushed: StateScope[][] = [];
      const changes: StateScope[] = [];
      let visible = false;
      const inv = new Invalidator({ emit: (s) => flushed.push(s), onChange: (s) => changes.push(s), visible: () => visible, now: () => 5000 });
      const back = windowBackHook(inv);
      visible = true;
      back();
      back();
      back();
      vi.advanceTimersByTime(1000);
      expect(changes).toEqual([]);
      expect(flushed).toEqual([]);
      // 藏着时攒下的照发一次。
      visible = false;
      inv.notify("procs");
      vi.advanceTimersByTime(1000);
      expect(flushed).toEqual([]);
      visible = true;
      back();
      back();
      expect(flushed).toEqual([["procs"]]);
      expect(changes).toEqual(["procs"]);
    });

    it("coming back (resume) neither invalidates nor sends when nothing was held: show, restore and focus cost nothing (BTL-298 follow-up 1)", () => {
      const flushed: StateScope[][] = [];
      const changes: StateScope[] = [];
      let visible = true;
      const inv = new Invalidator({ emit: (s) => flushed.push(s), onChange: (s) => changes.push(s), visible: () => visible });
      inv.resume();
      vi.advanceTimersByTime(1000);
      expect(changes).toEqual([]);
      expect(flushed).toEqual([]);
      // 藏着时攒下的：回来时照发，作废在 notify 的时候就做过了，不再全部作废一遍。
      visible = false;
      inv.notify("activity");
      vi.advanceTimersByTime(1000);
      visible = true;
      inv.resume();
      expect(changes).toEqual(["activity"]);
      expect(flushed).toEqual([["activity"]]);
    });
  });

  it("main wires show, restore and focus to windowBackHook, not to a full refresh (BTL-298 follow-up 1)", () => {
    const index = readFileSync(join(__dirname, "..", "core", "bootstrap.ts"), "utf8");
    expect(index).toMatch(/windowBackHook = makeWindowBackHook\(invalidator\);/);
  });
});
