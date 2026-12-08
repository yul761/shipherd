import { describe, expect, it } from "vitest";
import { MemoryGate, MIN_AVAILABLE_KB } from "./memory-gate";

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("MemoryGate (BTL-301)", () => {
  it("is tight until the first reading arrives, then follows available memory against 1.5 GB", async () => {
    let avail = MIN_AVAILABLE_KB;
    let now = 0;
    let reads = 0;
    const g = new MemoryGate({ read: async () => (reads++, { availableKb: avail }), rssKb: () => 0, now: () => now });
    expect(g.tight()).toBe(true);
    await flush();
    expect(g.tight()).toBe(false);
    avail = MIN_AVAILABLE_KB - 1;
    // 读数还新：不重读。
    expect(g.tight()).toBe(false);
    expect(reads).toBe(1);
    now += 30_000;
    g.tight();
    await flush();
    expect(g.tight()).toBe(true);
    expect(reads).toBe(2);
  });

  it("is tight when this process is over its RSS budget, whatever the reading", async () => {
    let rss = 0;
    const g = new MemoryGate({ read: async () => ({ availableKb: 64 * 1024 * 1024 }), rssKb: () => rss, now: () => 0, rssBudgetKb: 100 });
    g.refresh();
    await flush();
    expect(g.tight()).toBe(false);
    rss = 101;
    expect(g.tight()).toBe(true);
  });

  it("a failed read keeps the last reading (none: tight), is logged, and is retried a period later, one read at a time", async () => {
    let now = 0;
    let fail = true;
    let reads = 0;
    const logs: string[] = [];
    const g = new MemoryGate({
      read: async () => {
        reads++;
        if (fail) throw new Error("vm_stat");
        return { availableKb: 8 * 1024 * 1024 };
      },
      rssKb: () => 0, now: () => now, log: (m) => logs.push(m),
    });
    g.tight();
    g.tight();
    await flush();
    expect(reads).toBe(1);
    expect(logs).toEqual(["workpool: reading available memory failed"]);
    expect(g.tight()).toBe(true);
    fail = false;
    now += 30_000;
    g.tight();
    await flush();
    expect(g.tight()).toBe(false);
  });
});
