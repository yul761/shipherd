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
    for (const kind of ["unavailable", "busy", "queue_timeout", "query"] as const) {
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

  it("reports a timeout, a crash or a stopped pool to the caller instead of running it here", async () => {
    // stopped：只在退出时，连接马上就关了，在这里跑也只会撞上关掉的连接（审查 3）。
    for (const kind of ["timeout", "crashed", "stopped"] as const) {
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

  it("a table it read was written while it ran: asks the worker again; written again: runs here (审查 6)", async () => {
    const answers: (() => void)[] = [];
    const s = setup(async () => {
      answers.shift()?.();
      return { value: "worker", reads: ["session_usage"], ms: 1 };
    });
    // 写的是它没读的表：照用。
    answers.push(() => s.seq.note(["tickets"]));
    await expect(s.client.run("usage.summary", { since: 0 })).resolves.toBe("worker");
    expect(s.calls).toHaveLength(1);
    // 跑的时候写了它读的表：再交一次，第二次没被写过就用第二次的。
    answers.push(() => s.seq.note(["session_usage"]));
    await expect(s.client.run("usage.summary", { since: 0 })).resolves.toBe("worker");
    expect(s.calls).toHaveLength(3);
    // 第二次也被写了：在这里跑，结果是现在的库。
    new UsageRepo(s.db).record([use("a", 1)]);
    answers.push(() => s.seq.note(["session_usage"]), () => s.seq.note(["session_usage"]));
    await expect(s.client.run("usage.summary", { since: 0 })).resolves.toEqual(usageSummaryOf(s.db, 0));
    expect(s.calls).toHaveLength(5);
  });
});
