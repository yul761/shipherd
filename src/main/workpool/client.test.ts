import { describe, expect, it } from "vitest";
import { withTransaction } from "../db/database";
import { TableWatch } from "../db/table-watch";
import { UsageRepo } from "../db/usage-repo";
import { memDb } from "../test-utils";
import { WorkClient } from "./client";
import { PoolError, type PoolRunResult } from "./pool";
import { usageSummaryOf } from "./queries";
import { WriteSeq } from "./write-seq";

const use = (id: string, at: number) => ({
  messageId: id, sessionId: null, agentId: null, source: "session" as const, job: null, at, model: "m", input: 10, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 10, context: 10, costUsd: null,
});

function setup(run?: (name: string, args: unknown) => Promise<PoolRunResult>) {
  const seq = new WriteSeq();
  const watch = new TableWatch((tables) => seq.note(tables));
  const db = watch.attach(memDb());
  const calls: { name: string; args: unknown }[] = [];
  const logs: string[] = [];
  const pool = run ? { run: (name: string, args: unknown) => (calls.push({ name, args }), run(name, args)) } : null;
  const client = new WorkClient({ pool, db, watch, seq, log: (m) => logs.push(m) });
  return { seq, watch, db, calls, logs, client };
}

describe("WorkClient (BTL-301)", () => {
  it("sends the args with the write marks, records writes made just before, and returns the worker's value", async () => {
    const s = setup(async () => ({ value: { totalTokens: 7 }, reads: ["session_usage"], ms: 3 }));
    new UsageRepo(s.db).record([use("a", 1)]);
    // 同一段同步代码里刚写的还没通知：交出去之前先记下。
    expect(s.seq.now()).toBe(0);
    await expect(s.client.run("usage.summary", { since: 0 })).resolves.toEqual({ totalTokens: 7 });
    expect(s.calls).toEqual([{ name: "usage.summary", args: { args: { since: 0 }, marks: { seq: 1, last: [["session_usage", 1]] } } }]);
  });

  it("records the worker's reads on the reads being tracked, as a read on this thread would", async () => {
    const s = setup(async () => ({ value: 1, reads: ["session_usage", "sessions"], ms: 1 }));
    const into = new Set<string>();
    await s.watch.trackReads(into, () => s.client.run("usage.summary", { since: 0 }));
    expect([...into].sort()).toEqual(["session_usage", "sessions"]);
  });

  it("runs the same query here when there is no pool, the pool is down or full, or the query failed in the worker", async () => {
    for (const kind of ["unavailable", "stopped", "busy", "queue_timeout", "query"] as const) {
      const s = setup(async () => {
        throw new PoolError(kind, "x");
      });
      new UsageRepo(s.db).record([use("a", 1)]);
      await expect(s.client.run("usage.summary", { since: 0 })).resolves.toEqual(usageSummaryOf(s.db, 0));
      expect(s.logs).toHaveLength(kind === "query" ? 1 : 0);
    }
    const none = setup();
    await expect(none.client.run("usage.summary", { since: 0 })).resolves.toEqual(usageSummaryOf(none.db, 0));
  });

  it("reports a timeout or a crash to the caller instead of running it here", async () => {
    for (const kind of ["timeout", "crashed"] as const) {
      const s = setup(async () => {
        throw new PoolError(kind, "x");
      });
      await expect(s.client.run("usage.summary", { since: 0 })).rejects.toMatchObject({ kind });
    }
  });

  it("runs here inside a transaction: the worker cannot see uncommitted writes", async () => {
    const s = setup(async () => ({ value: "worker", reads: [], ms: 1 }));
    let r: Promise<unknown> | null = null;
    withTransaction(s.db, () => {
      new UsageRepo(s.db).record([use("a", 1)]);
      r = s.client.run("usage.summary", { since: 0 });
    });
    await expect(r).resolves.toMatchObject({ totalTokens: 20 });
    expect(s.calls).toEqual([]);
  });

  it("fresh: recomputes here when a table the worker read was written while it ran, and not for other tables", async () => {
    let wrote: () => void = () => undefined;
    const s = setup(async () => {
      wrote();
      return { value: "stale", reads: ["session_usage"], ms: 1 };
    });
    wrote = () => s.seq.note(["tickets"]);
    await expect(s.client.run("usage.summary", { since: 0 }, { fresh: true })).resolves.toBe("stale");
    wrote = () => s.seq.note(["session_usage"]);
    await expect(s.client.run("usage.summary", { since: 0 }, { fresh: true })).resolves.toEqual(usageSummaryOf(s.db, 0));
    // 不要求 fresh：交出去那一刻的结果照用。
    await expect(s.client.run("usage.summary", { since: 0 })).resolves.toBe("stale");
  });
});
