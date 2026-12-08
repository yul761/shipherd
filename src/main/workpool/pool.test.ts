import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultMaxWorkers, PoolError, WorkerPool, type PoolJob, type PoolWorkerLike } from "./pool";

afterEach(() => {
  vi.useRealTimers();
});

/** 替身 worker：收到的活记在 jobs 里，由测试决定什么时候、怎么回。 */
interface FakeWorker extends PoolWorkerLike {
  jobs: PoolJob[];
  terminated: boolean;
  reply(m: { id: number; ok: true; value: unknown; reads: string[] } | { id: number; ok: false; code: string; message: string }): void;
  crash(e?: Error): void;
  exit(code: number): void;
  messageError(e: Error): void;
}

function fakeWorker(): FakeWorker {
  const handlers: Record<string, ((x: never) => void)[]> = {};
  const fire = (ev: string, x: unknown) => (handlers[ev] ?? []).forEach((fn) => fn(x as never));
  const w: FakeWorker = {
    jobs: [],
    terminated: false,
    postMessage: (m) => void w.jobs.push(m),
    on: ((ev: string, fn: (x: never) => void) => {
      (handlers[ev] ??= []).push(fn);
      return w;
    }) as PoolWorkerLike["on"],
    unref: () => undefined,
    terminate: async () => {
      w.terminated = true;
      return 0;
    },
    reply: (m) => fire("message", { t: "res", ms: 1, ...m }),
    crash: (e = new Error("boom")) => fire("error", e),
    exit: (code) => fire("exit", code),
    messageError: (e) => fire("messageerror", e),
  };
  return w;
}

/** 起出来的 worker 都留着，测试里按顺序拿。 */
function spawner() {
  const made: FakeWorker[] = [];
  return {
    made,
    spawn: () => {
      const w = fakeWorker();
      made.push(w);
      return w;
    },
  };
}

const ok = (w: FakeWorker, i: number, value: unknown, reads: string[] = []) => w.reply({ id: w.jobs[i]!.id, ok: true, value, reads });

describe("WorkerPool (BTL-301)", () => {
  it("runs a job on a worker and resolves with its value and the tables it read", async () => {
    const s = spawner();
    const pool = new WorkerPool({ spawn: s.spawn, max: 4 });
    const p = pool.run("views.tickets", { a: 1 });
    expect(s.made).toHaveLength(1);
    expect(s.made[0]!.jobs).toEqual([{ t: "req", id: expect.any(Number), method: "views.tickets", params: { a: 1 } }]);
    ok(s.made[0]!, 0, [1, 2], ["tickets"]);
    await expect(p).resolves.toEqual({ value: [1, 2], reads: ["tickets"], ms: 1 });
  });

  it("keeps one worker around and reuses it for the next job", async () => {
    const s = spawner();
    const pool = new WorkerPool({ spawn: s.spawn, max: 4 });
    const a = pool.run("q", null);
    ok(s.made[0]!, 0, "a");
    await a;
    const b = pool.run("q", null);
    expect(s.made).toHaveLength(1);
    ok(s.made[0]!, 1, "b");
    await expect(b).resolves.toMatchObject({ value: "b" });
  });

  it("adds workers only when jobs are waiting and every worker is busy, up to max", async () => {
    const s = spawner();
    const pool = new WorkerPool({ spawn: s.spawn, max: 3 });
    const jobs = [1, 2, 3, 4, 5].map((n) => pool.run("q", n));
    expect(s.made).toHaveLength(3);
    expect(pool.stats()).toMatchObject({ workers: 3, busy: 3, queued: 2 });
    // 做完一个，排着的第 4 个交给空出来的那个，不再加线程。
    ok(s.made[1]!, 0, "two");
    await jobs[1];
    expect(s.made).toHaveLength(3);
    expect(s.made[1]!.jobs.map((j) => j.params)).toEqual([2, 4]);
    expect(pool.stats()).toMatchObject({ queued: 1 });
  });

  it("does not add a worker while memory is tight, but always keeps the first one", async () => {
    const s = spawner();
    let tight = true;
    const pool = new WorkerPool({ spawn: s.spawn, max: 2, memoryTight: () => tight });
    const a = pool.run("q", 1);
    const b = pool.run("q", 2);
    expect(s.made).toHaveLength(1);
    expect(pool.stats()).toMatchObject({ workers: 1, queued: 1 });
    // 内存松了：下一个排进来的活就能加线程。
    tight = false;
    const c = pool.run("q", 3);
    expect(s.made).toHaveLength(2);
    ok(s.made[0]!, 0, 1);
    ok(s.made[1]!, 0, 2);
    await Promise.all([a, b]);
    expect(s.made[1]!.jobs.map((j) => j.params)).toEqual([2]);
    expect(s.made[0]!.jobs.map((j) => j.params)).toEqual([1, 3]);
    ok(s.made[0]!, 1, 3);
    await c;
  });

  it("reclaims extra workers after they sit idle, keeping min", async () => {
    vi.useFakeTimers();
    const s = spawner();
    const pool = new WorkerPool({ spawn: s.spawn, max: 3, idleMs: 1000 });
    const jobs = [1, 2, 3].map((n) => pool.run("q", n));
    s.made.forEach((w) => ok(w, 0, "x"));
    await Promise.all(jobs);
    expect(pool.stats().workers).toBe(3);
    vi.advanceTimersByTime(999);
    expect(pool.stats().workers).toBe(3);
    vi.advanceTimersByTime(2);
    expect(pool.stats().workers).toBe(1);
    expect(s.made.filter((w) => w.terminated)).toHaveLength(2);
    // 常驻的那个一直留着。
    vi.advanceTimersByTime(60_000);
    expect(pool.stats().workers).toBe(1);
  });

  it("a worker that got a new job before its idle time ran out is not reclaimed", async () => {
    vi.useFakeTimers();
    const s = spawner();
    const pool = new WorkerPool({ spawn: s.spawn, max: 2, idleMs: 1000 });
    const jobs = [1, 2].map((n) => pool.run("q", n));
    s.made.forEach((w) => ok(w, 0, "x"));
    await Promise.all(jobs);
    vi.advanceTimersByTime(900);
    // 两个都空着，新来的活交给第一个空着的；另一个照样到点回收。
    const c = pool.run("q", 3);
    vi.advanceTimersByTime(200);
    expect(pool.stats().workers).toBe(1);
    const busy = s.made.find((w) => !w.terminated)!;
    ok(busy, 1, "c");
    await c;
  });

  it("rejects a job that runs past its timeout, replaces the stuck worker, and keeps serving", async () => {
    vi.useFakeTimers();
    const s = spawner();
    const pool = new WorkerPool({ spawn: s.spawn, max: 1, timeoutMs: 500 });
    const a = pool.run("slow", null);
    const b = pool.run("q", null);
    const caught = a.catch((e: unknown) => e);
    vi.advanceTimersByTime(501);
    const e = await caught;
    expect(e).toBeInstanceOf(PoolError);
    expect((e as PoolError).kind).toBe("timeout");
    expect(s.made[0]!.terminated).toBe(true);
    // 排着的那个交给新起的线程。
    expect(s.made).toHaveLength(2);
    ok(s.made[1]!, 0, "b");
    await expect(b).resolves.toMatchObject({ value: "b" });
  });

  it("the timeout counts from when a worker starts the job, not from when it was queued", async () => {
    vi.useFakeTimers();
    const s = spawner();
    const pool = new WorkerPool({ spawn: s.spawn, max: 1, timeoutMs: 500, queueWaitMs: 10_000 });
    const a = pool.run("q", 1);
    const b = pool.run("q", 2);
    vi.advanceTimersByTime(400);
    ok(s.made[0]!, 0, 1);
    await a;
    vi.advanceTimersByTime(400);
    ok(s.made[0]!, 1, 2);
    await expect(b).resolves.toMatchObject({ value: 2 });
  });

  it("a job that waits in the queue too long is rejected instead of hanging the caller", async () => {
    vi.useFakeTimers();
    const s = spawner();
    const pool = new WorkerPool({ spawn: s.spawn, max: 1, timeoutMs: 60_000, queueWaitMs: 1000 });
    void pool.run("q", 1).catch(() => undefined);
    const b = pool.run("q", 2).catch((e: unknown) => e);
    vi.advanceTimersByTime(1001);
    const e = await b;
    expect((e as PoolError).kind).toBe("queue_timeout");
    expect(pool.stats().queued).toBe(0);
  });

  it("refuses new jobs once the queue is full", async () => {
    const s = spawner();
    const pool = new WorkerPool({ spawn: s.spawn, max: 1, queueMax: 2 });
    void pool.run("q", 1);
    void pool.run("q", 2);
    void pool.run("q", 3);
    const e = await pool.run("q", 4).catch((x: unknown) => x);
    expect((e as PoolError).kind).toBe("busy");
    expect(pool.stats().queued).toBe(2);
  });

  it("a crash rejects the job that worker was running, and a new worker takes the queue", async () => {
    const s = spawner();
    const pool = new WorkerPool({ spawn: s.spawn, max: 1 });
    const first = pool.run("q", 0);
    ok(s.made[0]!, 0, 0);
    await first;
    const a = pool.run("q", 1).catch((e: unknown) => e);
    const b = pool.run("q", 2);
    s.made[0]!.crash(new Error("segfault-ish"));
    const e = await a;
    expect((e as PoolError).kind).toBe("crashed");
    expect(String((e as Error).message)).toContain("segfault-ish");
    expect(s.made).toHaveLength(2);
    ok(s.made[1]!, 0, 2);
    await expect(b).resolves.toMatchObject({ value: 2 });
  });

  it("a worker that fails before it ever answered (it could not load) rejects its job as unavailable, so the caller runs it itself (审查 1)", async () => {
    const s = spawner();
    const pool = new WorkerPool({ spawn: s.spawn, max: 1 });
    const a = pool.run("q", 1).catch((e: unknown) => e);
    s.made[0]!.crash(new Error("Cannot find module"));
    expect(((await a) as PoolError).kind).toBe("unavailable");
  });

  it("once it gives up, jobs already queued are rejected as unavailable instead of starting more failing workers (审查 1)", async () => {
    const s = spawner();
    const pool = new WorkerPool({ spawn: s.spawn, max: 1, giveUpAfter: 1, coolDownMs: 60_000 });
    const a = pool.run("q", 1).catch((e: unknown) => e);
    const b = pool.run("q", 2).catch((e: unknown) => e);
    s.made[0]!.crash();
    expect(((await a) as PoolError).kind).toBe("unavailable");
    expect(((await b) as PoolError).kind).toBe("unavailable");
    expect(s.made).toHaveLength(1);
  });

  it("a worker whose connection could not be opened is replaced and counts as a failure, not a served job (审查 2)", async () => {
    const s = spawner();
    const pool = new WorkerPool({ spawn: s.spawn, max: 1, giveUpAfter: 2, coolDownMs: 60_000 });
    for (let i = 0; i < 2; i++) {
      const p = pool.run("q", i).catch((e: unknown) => e);
      s.made[i]!.reply({ id: s.made[i]!.jobs[0]!.id, ok: false, code: "open", message: "database is not in WAL mode" });
      const e = (await p) as PoolError;
      expect(e.kind).toBe("unavailable");
      expect(e.message).toContain("WAL");
      expect(s.made[i]!.terminated).toBe(true);
    }
    // 接连两次打不开：停用一段时间，不再每次都起线程、来回一趟。
    expect(((await pool.run("q", 9).catch((e: unknown) => e)) as PoolError).kind).toBe("unavailable");
    expect(s.made).toHaveLength(2);
    expect(pool.stats().done).toBe(0);
  });

  it("a reply that cannot be read on this side rejects the job as a query error right away and keeps the worker (审查 8)", async () => {
    const s = spawner();
    const pool = new WorkerPool({ spawn: s.spawn, max: 1 });
    const a = pool.run("q", 1).catch((e: unknown) => e);
    s.made[0]!.messageError(new Error("could not deserialize"));
    const e = (await a) as PoolError;
    expect(e.kind).toBe("query");
    expect(e.code).toBe("messageerror");
    expect(s.made[0]!.terminated).toBe(false);
    const b = pool.run("q", 2);
    ok(s.made[0]!, 1, 2);
    await expect(b).resolves.toMatchObject({ value: 2 });
  });

  it("an exit while idle just drops the worker; the next job starts a fresh one", async () => {
    const s = spawner();
    const pool = new WorkerPool({ spawn: s.spawn, max: 2 });
    const a = pool.run("q", 1);
    ok(s.made[0]!, 0, 1);
    await a;
    s.made[0]!.exit(1);
    expect(pool.stats().workers).toBe(0);
    const b = pool.run("q", 2);
    expect(s.made).toHaveLength(2);
    ok(s.made[1]!, 0, 2);
    await b;
  });

  it("a query that throws in the worker rejects with kind query and keeps the worker", async () => {
    const s = spawner();
    const pool = new WorkerPool({ spawn: s.spawn, max: 1 });
    const a = pool.run("q", 1).catch((e: unknown) => e);
    s.made[0]!.reply({ id: s.made[0]!.jobs[0]!.id, ok: false, code: "query", message: "no such table: x" });
    const e = await a;
    expect((e as PoolError).kind).toBe("query");
    expect((e as Error).message).toContain("no such table: x");
    expect(s.made[0]!.terminated).toBe(false);
  });

  it("after repeated crashes without a single answer the pool reports unavailable, then retries after a cool-down", async () => {
    vi.useFakeTimers();
    const s = spawner();
    const pool = new WorkerPool({ spawn: s.spawn, max: 1, giveUpAfter: 3, coolDownMs: 5000 });
    for (let i = 0; i < 3; i++) {
      const p = pool.run("q", i).catch((e: unknown) => e);
      s.made[i]!.crash();
      await p;
    }
    const e = await pool.run("q", 9).catch((x: unknown) => x);
    expect((e as PoolError).kind).toBe("unavailable");
    expect(s.made).toHaveLength(3);
    vi.advanceTimersByTime(5001);
    const p = pool.run("q", 10);
    expect(s.made).toHaveLength(4);
    ok(s.made[3]!, 0, 10);
    await expect(p).resolves.toMatchObject({ value: 10 });
  });

  it("a spawn that throws rejects the waiting jobs as unavailable once it keeps failing", async () => {
    let n = 0;
    const pool = new WorkerPool({
      spawn: () => {
        n += 1;
        throw new Error("cannot start");
      },
      max: 2,
      giveUpAfter: 2,
    });
    const a = await pool.run("q", 1).catch((e: unknown) => e);
    expect((a as PoolError).kind).toBe("unavailable");
    expect(n).toBeGreaterThanOrEqual(1);
  });

  it("stop rejects everything in flight and queued, terminates workers, and refuses later jobs", async () => {
    const s = spawner();
    const pool = new WorkerPool({ spawn: s.spawn, max: 1 });
    const a = pool.run("q", 1).catch((e: unknown) => e);
    const b = pool.run("q", 2).catch((e: unknown) => e);
    pool.stop();
    expect(((await a) as PoolError).kind).toBe("stopped");
    expect(((await b) as PoolError).kind).toBe("stopped");
    expect(s.made[0]!.terminated).toBe(true);
    expect(((await pool.run("q", 3).catch((e: unknown) => e)) as PoolError).kind).toBe("stopped");
  });

  it("a late reply from a worker that was already replaced is ignored", async () => {
    vi.useFakeTimers();
    const s = spawner();
    const pool = new WorkerPool({ spawn: s.spawn, max: 1, timeoutMs: 100 });
    const a = pool.run("q", 1).catch((e: unknown) => e);
    vi.advanceTimersByTime(101);
    await a;
    const b = pool.run("q", 2);
    // 旧线程晚到的回复（同一个 id 不会再用，换一个也不该被认）。
    ok(s.made[0]!, 0, "stale");
    ok(s.made[1]!, 0, "fresh");
    await expect(b).resolves.toMatchObject({ value: "fresh" });
  });

  it("runs every timer callback through the tick wrapper (queue wait, job timeout, idle reclaim)", async () => {
    vi.useFakeTimers();
    const s = spawner();
    const ticks: string[] = [];
    const pool = new WorkerPool({
      spawn: s.spawn, max: 2, timeoutMs: 500, idleMs: 1000, queueWaitMs: 200, queueMax: 5,
      tick: (name, fn) => {
        ticks.push(name);
        fn();
      },
    });
    const a = pool.run("slow", 1).catch((e: unknown) => e);
    const b = pool.run("q", 2);
    const c = pool.run("q", 3).catch((e: unknown) => e);
    // 两个线程都忙，c 排着等到点。
    vi.advanceTimersByTime(201);
    expect(((await c) as PoolError).kind).toBe("queue_timeout");
    ok(s.made[1]!, 0, "b");
    await b;
    vi.advanceTimersByTime(300);
    expect(((await a) as PoolError).kind).toBe("timeout");
    vi.advanceTimersByTime(1001);
    expect(new Set(ticks)).toEqual(new Set(["tick.pool.queueWait", "tick.pool.timeout", "tick.pool.idle"]));
  });

  it("reports how many jobs it ran, how long they waited, crashes and timeouts", async () => {
    const s = spawner();
    const pool = new WorkerPool({ spawn: s.spawn, max: 1 });
    const a = pool.run("q", 1);
    ok(s.made[0]!, 0, 1);
    await a;
    expect(pool.stats()).toMatchObject({ workers: 1, busy: 0, queued: 0, done: 1, crashed: 0, timedOut: 0, spawned: 1 });
  });
});

describe("defaultMaxWorkers", () => {
  it("is cores − 2, at least 1", () => {
    expect(defaultMaxWorkers(14)).toBe(12);
    expect(defaultMaxWorkers(4)).toBe(2);
    expect(defaultMaxWorkers(3)).toBe(1);
    expect(defaultMaxWorkers(2)).toBe(1);
    expect(defaultMaxWorkers(1)).toBe(1);
    expect(defaultMaxWorkers(0)).toBe(1);
  });
});
