import { afterEach, describe, expect, it, vi } from "vitest";
import { NativeTableWorker, serveProcTable, WORKER_GIVE_UP, type TableReply, type TableRequest, type TableWorkerLike } from "./native-worker";
import { readProcTable, useProcTableWorker, type ProcTable } from "./proc-table";
import { setCmdlineScope, type ProcReadOptions, type WinNative } from "./win-native";

afterEach(() => {
  vi.useRealTimers();
  useProcTableWorker(null);
  setCmdlineScope(null);
});

const TABLE: ProcTable = new Map([[10, { pid: 10, ppid: 1, rssKb: 4, start: "1", args: "Shipherd.exe" }]]);

/** 一个替身 worker：请求交给 serveProcTable（和真 worker 里一样），回复异步送回来。 */
const fakeWorker = (procTable: (o: ProcReadOptions) => ProcTable, opts: { answer?: boolean; loadError?: string } = {}) => {
  const handlers: Record<string, ((x: never) => void)[]> = {};
  const fire = (ev: string, x: unknown) => (handlers[ev] ?? []).forEach((fn) => fn(x as never));
  const requests: TableRequest[] = [];
  let workerSide: ((m: TableRequest) => void) | null = null;
  serveProcTable(
    {
      on: (_ev, fn) => void (workerSide = fn),
      postMessage: (m: TableReply) => void queueMicrotask(() => fire("message", m)),
    },
    () => {
      if (opts.loadError) throw new Error(opts.loadError);
      return { procTable: procTable, setEcoQos: () => false } as WinNative;
    },
  );
  const w: TableWorkerLike & { fire: typeof fire; requests: TableRequest[]; terminated: number } = {
    requests,
    terminated: 0,
    postMessage: (m) => {
      requests.push(m);
      if (opts.answer !== false) workerSide!(m);
    },
    on: ((ev: string, fn: (x: never) => void) => {
      (handlers[ev] ??= []).push(fn);
      return w;
    }) as TableWorkerLike["on"],
    unref: () => undefined,
    terminate: async () => {
      w.terminated += 1;
      return 0;
    },
    fire,
  };
  return w;
};

describe("NativeTableWorker (BTL-299)", () => {
  it("reads the table in the worker, passing the main thread's cmdline scope and the extra pids", async () => {
    const seen: ProcReadOptions[] = [];
    const w = fakeWorker((o) => (seen.push(o), TABLE));
    const client = new NativeTableWorker({ spawn: () => w, log: () => undefined });
    expect(await client.read({ extraPids: [30] }, [20])).toEqual(TABLE);
    expect(await client.read({ full: true }, [])).toEqual(TABLE);
    expect(seen).toEqual([{ full: false, extraPids: [20, 30] }, { full: true, extraPids: [] }]);
  });

  it("an error inside the worker rejects that read (the caller falls back to PowerShell) and keeps the worker", async () => {
    let n = 0;
    const spawned: TableWorkerLike[] = [];
    const client = new NativeTableWorker({
      spawn: () => {
        const w = fakeWorker(() => {
          if (n++ === 0) throw new Error("NtQuerySystemInformation: NTSTATUS 0xc0000017");
          return TABLE;
        });
        spawned.push(w);
        return w;
      },
      log: () => undefined,
    });
    await expect(client.read({}, [])).rejects.toThrow("0xc0000017");
    expect(await client.read({}, [])).toEqual(TABLE);
    expect(spawned).toHaveLength(1);
  });

  it("a worker that crashes fails the reads waiting on it, and the next read starts a new one", async () => {
    const lines: string[] = [];
    const spawned: ReturnType<typeof fakeWorker>[] = [];
    const client = new NativeTableWorker({
      spawn: () => {
        const w = fakeWorker(() => TABLE, { answer: spawned.length > 0 });
        spawned.push(w);
        return w;
      },
      log: (l) => void lines.push(l),
    });
    const first = client.read({}, []);
    spawned[0].fire("error", new Error("boom"));
    spawned[0].fire("exit", 1);
    await expect(first).rejects.toThrow("the process table worker stopped: it failed: boom");
    expect(await client.read({}, [])).toEqual(TABLE);
    expect(spawned).toHaveLength(2);
    expect(lines).toEqual(["process table worker: it failed: boom; will start a new one"]);
  });

  it("a read the worker never answers times out (counts as not read), and that worker is stopped", async () => {
    vi.useFakeTimers();
    const spawned: ReturnType<typeof fakeWorker>[] = [];
    const client = new NativeTableWorker({
      spawn: () => {
        const w = fakeWorker(() => TABLE, { answer: spawned.length > 0 });
        spawned.push(w);
        return w;
      },
      log: () => undefined,
      timeoutMs: 1000,
    });
    const first = client.read({}, []);
    const check = expect(first).rejects.toThrow("did not answer in 1s");
    await vi.advanceTimersByTimeAsync(1000);
    await check;
    expect(spawned[0].terminated).toBe(1);
    vi.useRealTimers();
    expect(await client.read({}, [])).toEqual(TABLE);
  });

  it("while a timed-out worker is still stuck (has not exited), reads fail fast to PowerShell instead of piling up new workers", async () => {
    vi.useFakeTimers();
    const spawned: ReturnType<typeof fakeWorker>[] = [];
    let exited!: () => void;
    const client = new NativeTableWorker({
      spawn: () => {
        const w = fakeWorker(() => TABLE, { answer: spawned.length > 0 });
        if (spawned.length === 0) w.terminate = () => new Promise<number>((r) => (exited = () => r(1)));
        spawned.push(w);
        return w;
      },
      log: () => undefined,
      timeoutMs: 1000,
    });
    const first = client.read({}, []);
    const check = expect(first).rejects.toThrow("did not answer");
    await vi.advanceTimersByTimeAsync(1000);
    await check;
    for (let k = 0; k < 5; k++) await expect(client.read({}, [])).rejects.toThrow("still stuck");
    expect(spawned).toHaveLength(1);
    exited();
    await vi.advanceTimersByTimeAsync(0);
    vi.useRealTimers();
    expect(await client.read({}, [])).toEqual(TABLE);
    expect(spawned).toHaveLength(2);
  });

  it("gives up (read returns null: read on the main thread) when it cannot start, or keeps dying without ever answering", async () => {
    const lines: string[] = [];
    const cannot = new NativeTableWorker({
      spawn: () => {
        throw new Error("no workers");
      },
      log: (l) => void lines.push(l),
    });
    for (let i = 0; i < WORKER_GIVE_UP; i++) expect(cannot.read({}, [])).toBeNull();
    expect(lines.at(-1)).toBe(`process table worker: could not start it: no workers; giving up after ${WORKER_GIVE_UP} failures, reading on the main thread`);
    expect(cannot.read({}, [])).toBeNull();

    const spawned: ReturnType<typeof fakeWorker>[] = [];
    const dying = new NativeTableWorker({ spawn: () => (spawned.push(fakeWorker(() => TABLE, { answer: false })), spawned.at(-1)!), log: () => undefined });
    for (let i = 0; i < WORKER_GIVE_UP; i++) {
      const p = dying.read({}, []);
      spawned.at(-1)!.fire("exit", 3);
      await expect(p).rejects.toThrow("exited (code 3)");
    }
    expect(dying.read({}, [])).toBeNull();
  });

  it("a worker that cannot load the native reader counts as broken: after WORKER_GIVE_UP it reads on the main thread instead of PowerShell every time (BTL-299 review)", async () => {
    const lines: string[] = [];
    const spawned: ReturnType<typeof fakeWorker>[] = [];
    const client = new NativeTableWorker({
      spawn: () => (spawned.push(fakeWorker(() => TABLE, { loadError: "could not load the native process reader: no koffi" })), spawned.at(-1)!),
      log: (l) => void lines.push(l),
    });
    for (let i = 0; i < WORKER_GIVE_UP; i++) await expect(client.read({}, [])).rejects.toThrow("no koffi");
    expect(spawned).toHaveLength(WORKER_GIVE_UP);
    expect(spawned.every((w) => w.terminated === 1)).toBe(true);
    expect(client.read({}, [])).toBeNull();
    expect(lines.at(-1)).toBe(
      `process table worker: it could not load the native reader: could not load the native process reader: no koffi; giving up after ${WORKER_GIVE_UP} failures, reading on the main thread`,
    );
  });

  it("reads that fail before the worker ever read a table count as broken; once it has read one, failures are this moment's (stay with PowerShell)", async () => {
    const failing = (fail: () => boolean) => {
      const spawned: ReturnType<typeof fakeWorker>[] = [];
      const client = new NativeTableWorker({
        spawn: () => (spawned.push(fakeWorker(() => {
          if (fail()) throw new Error("NTSTATUS 0xc0000022");
          return TABLE;
        })), spawned.at(-1)!),
        log: () => undefined,
      });
      return { client, spawned };
    };
    const never = failing(() => true);
    for (let i = 0; i < WORKER_GIVE_UP; i++) await expect(never.client.read({}, [])).rejects.toThrow("0xc0000022");
    expect(never.client.read({}, [])).toBeNull();
    expect(never.spawned[0].terminated).toBe(1);

    let n = 0;
    const once = failing(() => n++ > 0);
    expect(await once.client.read({}, [])).toEqual(TABLE);
    for (let i = 0; i < WORKER_GIVE_UP + 2; i++) await expect(once.client.read({}, [])).rejects.toThrow("0xc0000022");
    const still = once.client.read({}, []);
    expect(still).not.toBeNull();
    await expect(still).rejects.toThrow("0xc0000022");
    expect(once.spawned).toHaveLength(1);
  });

  it("times only the request the worker is working on: one queued behind a slow full read is not killed by its wait (BTL-299 review)", async () => {
    vi.useFakeTimers();
    const w = fakeWorker(() => TABLE, { answer: false });
    const client = new NativeTableWorker({ spawn: () => w, log: () => undefined, timeoutMs: 1000 });
    const reply = (id: number) => w.fire("message", { id, ok: true, table: TABLE, ms: 0 } satisfies TableReply);
    const slow = client.read({ full: true }, []);
    const queued = client.read({}, []);
    await vi.advanceTimersByTimeAsync(900);
    reply(w.requests[0].id);
    expect(await slow).toEqual(TABLE);
    // 从发出算已经 1300ms；从 worker 开始处理它算才 400ms。
    await vi.advanceTimersByTimeAsync(400);
    reply(w.requests[1].id);
    expect(await queued).toEqual(TABLE);
    expect(w.terminated).toBe(0);
    // 正在处理的那个超时了照样停掉 worker，排在后面的一起算没读成。
    const stuck = client.read({}, []);
    const behind = client.read({}, []);
    const c1 = expect(stuck).rejects.toThrow("did not answer in 1s");
    const c2 = expect(behind).rejects.toThrow("the process table worker stopped");
    await vi.advanceTimersByTimeAsync(1000);
    await c1;
    await c2;
    expect(w.terminated).toBe(1);
  });

  it("stop fails what is waiting and does not count as a failure", async () => {
    const lines: string[] = [];
    const w = fakeWorker(() => TABLE, { answer: false });
    const client = new NativeTableWorker({ spawn: () => w, log: (l) => void lines.push(l) });
    const p = client.read({}, []);
    client.stop();
    w.fire("exit", 1);
    await expect(p).rejects.toThrow("the process table worker stopped");
    expect(w.terminated).toBe(1);
    expect(lines).toEqual([]);
    // 退出途中还来的读：不回到主线程同步读（null），这一次算没读成。
    await expect(client.read({}, [])).rejects.toThrow("stopped (quitting)");
  });
});

describe("readProcTable with the worker installed (BTL-299)", () => {
  it("on Windows the default native reader goes through the worker, with the registered cmdline scope", async () => {
    const seen: ProcReadOptions[] = [];
    useProcTableWorker(new NativeTableWorker({ spawn: () => fakeWorker((o) => (seen.push(o), TABLE)), log: () => undefined }));
    setCmdlineScope(() => [40, 41]);
    const noRun = () => Promise.reject(new Error("PowerShell should not run"));
    expect(await readProcTable("win32", noRun, undefined, { read: { extraPids: [7] } })).toEqual(TABLE);
    expect(seen).toEqual([{ full: false, extraPids: [40, 41, 7] }]);
  });

  it("an error from the worker falls back to PowerShell for this read, like an error on the main thread did", async () => {
    useProcTableWorker(new NativeTableWorker({ spawn: () => fakeWorker(() => {
      throw new Error("access denied");
    }), log: () => undefined }));
    const fellBack: string[] = [];
    const ps = "10\t1\t4\t130000000000000000\tShipherd.exe\tShipherd.exe --x";
    const t = await readProcTable("win32", async () => ps, undefined, { fallback: (r) => void fellBack.push(r) });
    expect(fellBack).toEqual(["access denied"]);
    expect(t?.size).toBeGreaterThan(0);
  });
});
