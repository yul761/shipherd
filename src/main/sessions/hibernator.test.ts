import { describe, expect, it } from "vitest";
import type { HibernateReason, Session } from "../../shared/types";
import type { MonitorSample } from "../procs/memory-monitor";
import { parsePsTable, type ProcTable } from "../procs/proc-table";
import type { HibernateCandidate, WaitInput } from "./hibernation";
import { Hibernator, PRESSURE_WAKE_HOLD_MS, WAKE_RETRY_MS, type HibernatorDeps } from "./hibernator";
import { MemoryAdmission } from "./memory-admission";
import { WakeQueue } from "./wake-queue";

const MIN = 60_000;
const L = {
  claude: "  110   100 300000 Mon Nov 17 09:01:00 2026 claude --resume h",
  mcp: "  111   110  80000 Mon Nov 17 09:01:01 2026 node /x/statecore-mcp.cjs",
  shell: "  112   110   3000 Mon Nov 17 09:01:02 2026 /bin/zsh -c pnpm dev",
  vite: "  113   112  90000 Mon Nov 17 09:01:03 2026 node /r/node_modules/.bin/vite",
  esbuild: "  114   113  20000 Mon Nov 17 09:01:04 2026 /r/node_modules/esbuild/bin/esbuild --service",
};
const table = (...lines: string[]): ProcTable => parsePsTable(lines.join("\n"));
const FULL = table(L.claude, L.mcp, L.shell, L.vite, L.esbuild);

const session = (over: Partial<Session> = {}): Session => ({
  id: "h", ticketKey: "T-1", cwd: "/w", origin: "shipherd", gitBranch: null, firstPrompt: "hi", lastActivityAt: 0, waitingForInput: true, replacedBy: null,
  dismissed: false, createdAt: 0, repoId: 1, coordinator: false, spawnedBy: null, featureId: null, fixesSession: null, model: null, shipherd: false,
  lessonRunId: null, hibernatedAt: null, hibernateReason: null, pinned: false, wakeError: null, wakeErrorAt: null, ...over,
});

function setup(o: { tables?: ProcTable[]; settings?: Partial<Record<string, unknown>>; open?: HibernatorDeps["open"]; queue?: (now: () => number, log: (m: string) => void) => WakeQueue } = {}) {
  let now = 100 * MIN;
  const rows = new Map<string, Session>([["h", session()]]);
  const open = new Set(["h"]);
  const started = new Set<string>();
  const events: string[] = [];
  const kills: [number, boolean][] = [];
  const spared: [string, number[]][] = [];
  const released: string[] = [];
  const logs: string[] = [];
  const cand: Record<string, Partial<HibernateCandidate>> = {};
  const wait: Record<string, Partial<WaitInput>> = {};
  let reserved = 0;
  let notified = 0;
  const tables = o.tables ?? [FULL, table()];
  let ti = 0;
  const settings = { enabled: true, endWatchers: true, pressureOn: false, line: 10, minutes: { you: 30, ci: 20, review: 30, idle: 60 }, ...o.settings };
  const opens: string[] = [];
  /** 每次 open 带的 admitted（false：没问过内存，打开时要记一笔）。 */
  const admittedFlags: boolean[] = [];
  const d: HibernatorDeps = {
    enabled: () => settings.enabled as boolean,
    minutes: (s) => (settings.minutes as Record<string, number>)[s],
    endWatchers: () => settings.endWatchers as boolean,
    pressureOn: () => settings.pressureOn as boolean,
    pressureLine: () => settings.line as number,
    terminals: () => [...open].flatMap((termId) => (rows.get(termId) ? [{ termId, head: rows.get(termId)! }] : [])),
    candidate: (t) => ({
      head: t.head, termId: t.termId, pinned: !!t.head.pinned, transcript: "present", activity: { working: false, background: false }, screenNeedsUser: false,
      draft: false, typing: false, autoInput: reserved > 0, refreshing: false, visible: false, childrenWorking: false, openedAt: 1, idleSince: 0, ...cand[t.head.id],
    }),
    waitInput: (h) => ({ needsYou: false, ciPending: false, reviewPending: false, ...wait[h.id] }),
    sessions: {
      head: (id) => rows.get(id) ?? null,
      setHibernated: (id, at, reason: HibernateReason, memKb) => {
        events.push(`hibernated:${reason}`);
        rows.set(id, { ...rows.get(id)!, hibernatedAt: at, hibernateReason: reason, memKb });
      },
      clearHibernated: (id) => rows.set(id, { ...rows.get(id)!, hibernatedAt: null, hibernateReason: null }),
      setWakeError: (id, error, at) => rows.set(id, { ...rows.get(id)!, wakeError: error, wakeErrorAt: at }),
    },
    readTable: async () => tables[Math.min(ti++, tables.length - 1)],
    pid: (termId) => (open.has(termId) ? 110 : null),
    isOpen: (termId) => open.has(termId),
    started: (termId) => started.has(termId),
    reserve: () => {
      reserved++;
      events.push("reserve");
      return () => {
        reserved--;
        events.push("release-reserve");
      };
    },
    endTerminal: (termId) => {
      events.push("end");
      open.delete(termId);
    },
    kill: (pid, force) => void kills.push([pid, force]),
    spare: (owner, procs) => void spared.push([owner, procs.map((p) => p.pid)]),
    release: (owner) => void released.push(owner),
    open:
      o.open ??
      (async (head, oo) => {
        opens.push(head.id);
        admittedFlags.push(oo.admitted);
        open.add(head.id);
        h.opened(head.id);
        started.add(head.id);
        return { ok: true, termId: head.id };
      }),
    notify: () => void notified++,
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    log: (m) => void logs.push(m),
    ...(o.queue && { queue: o.queue(() => now, (m) => void logs.push(m)) }),
  };
  const h = new Hibernator(d);
  return {
    h, rows, open, started, events, kills, spared, released, logs, cand, wait, opens, settings, admittedFlags,
    advance: (ms: number) => (now += ms),
    now: () => now,
    notified: () => notified,
    reserved: () => reserved,
  };
}

const flush = () => new Promise((r) => setImmediate(r));

describe("Hibernator.tick (WS-M B)", () => {
  it("hibernates a session idle past its state's minutes", async () => {
    const t = setup();
    t.cand.h = { idleSince: t.now() - 59 * MIN };
    t.h.tick();
    await flush();
    expect(t.rows.get("h")?.hibernatedAt ?? null).toBeNull();
    t.cand.h = { idleSince: t.now() - 60 * MIN };
    t.h.tick();
    await flush();
    await flush();
    expect(t.rows.get("h")).toMatchObject({ hibernateReason: "idle" });
  });

  it("uses the CI minutes while CI runs", async () => {
    const t = setup();
    t.cand.h = { idleSince: t.now() - 20 * MIN };
    t.wait.h = { ciPending: true };
    t.h.tick();
    await flush();
    await flush();
    expect(t.rows.get("h")).toMatchObject({ hibernateReason: "ci" });
  });

  it("does nothing when the switch is off, the minutes are 0, or a rule blocks it", async () => {
    const off = setup({ settings: { enabled: false } });
    off.h.tick();
    const zero = setup({ settings: { minutes: { you: 0, ci: 0, review: 0, idle: 0 } } });
    zero.h.tick();
    const pinned = setup();
    pinned.rows.set("h", session({ pinned: true }));
    pinned.h.tick();
    await flush();
    await flush();
    for (const t of [off, zero, pinned]) expect(t.events).toEqual([]);
  });
});

describe("Hibernator.hibernate", () => {
  it("marks the row before ending the tree, ends every descendant, forces survivors, and releases the reservation", async () => {
    // 5 秒后 MCP 还在：强制结束。
    const t = setup({ tables: [FULL, table(L.mcp)] });
    expect(await t.h.hibernate("h", "you")).toBe("hibernated");
    expect(t.events).toEqual(["reserve", "hibernated:you", "end", "release-reserve"]);
    expect(t.kills).toEqual([[111, false], [112, false], [113, false], [114, false], [111, true]]);
    expect(t.rows.get("h")?.memKb).toBe(300000 + 80000 + 3000 + 90000 + 20000);
    expect(t.reserved()).toBe(0);
    expect(t.logs[0]).toMatch(/hibernate h \(you\): idle \d+ min, freed ~\d+ MB/);
    expect(t.notified()).toBeGreaterThan(0);
  });

  it("keeps watchers and dev servers (and what they started) when hibernateEndWatchers is off", async () => {
    const t = setup({ settings: { endWatchers: false } });
    expect(await t.h.hibernate("h", "idle")).toBe("hibernated");
    expect(t.kills.map((k) => k[0])).toEqual([111, 112]);
    expect(t.spared).toEqual([["h", [113, 114]]]);
  });

  it("re-checks after reading the process table and stops if the session started working", async () => {
    const t = setup();
    const p = t.h.hibernate("h", "idle");
    t.cand.h = { activity: { working: true, background: false } };
    expect(await p).toBe("working");
    expect(t.events).toEqual([]);
    expect(t.kills).toEqual([]);
  });

  it("returns closed for a session without a terminal, and runs once when asked twice", async () => {
    const t = setup();
    t.open.clear();
    expect(await t.h.hibernate("h", "idle")).toBe("closed");
    const u = setup();
    const [a, b] = [u.h.hibernate("h", "idle"), u.h.hibernate("h", "idle")];
    expect(a).toBe(b);
    await a;
    expect(u.events.filter((e) => e === "end")).toHaveLength(1);
  });
});

describe("Hibernator.wake", () => {
  it("resumes through open, waits for SessionStart, and a second call shares the first", async () => {
    const t = setup();
    await t.h.hibernate("h", "ci");
    expect(t.h.isHibernated("h")).toBe(true);
    expect(t.h.isWaking("h")).toBe(false);
    const [a, b] = [t.h.wake("h", "delivery"), t.h.wake("h", "delivery")];
    expect(a).toBe(b);
    // 正在叫醒（BTL-296 follow-up：预审闸门算它送得到）
    expect(t.h.isWaking("h")).toBe(true);
    expect(await a).toBe("woken");
    expect(t.h.isWaking("h")).toBe(false);
    expect(t.opens).toEqual(["h"]);
    expect(t.rows.get("h")?.hibernatedAt).toBeNull();
    expect(t.released).toEqual(["h"]);
    expect(t.h.isHibernated("h")).toBe(false);
  });

  it("a session that isn't hibernated is left alone", async () => {
    const t = setup();
    expect(await t.h.wake("h", "delivery")).toBe("not_hibernated");
    expect(t.opens).toEqual([]);
  });

  it("falls back to a closed session with a wake error when claude exits before it starts, and holds off automatic wakes", async () => {
    const opens: string[] = [];
    const t = setup({
      open: async (head) => {
        opens.push(head.id);
        return { ok: true, termId: head.id }; // 终端没开起来（马上退出了）
      },
    });
    await t.h.hibernate("h", "ci");
    expect(await t.h.wake("h", "delivery")).toBe("failed");
    expect(t.rows.get("h")).toMatchObject({ hibernatedAt: null, wakeError: "claude --resume exited before it started" });
    expect(t.released).toEqual(["h"]);
    // 唤醒失败以后它就是普通的关着的 session：不再算休眠。
    expect(await t.h.wake("h", "delivery")).toBe("not_hibernated");
    t.rows.set("h", { ...t.rows.get("h")!, hibernatedAt: 1 });
    expect(await t.h.wake("h", "delivery")).toBe("cooldown");
    expect(await t.h.wake("h", "user")).toBe("failed");
    t.advance(WAKE_RETRY_MS);
    t.rows.set("h", { ...t.rows.get("h")!, hibernatedAt: 1 });
    expect(await t.h.wake("h", "delivery")).toBe("failed");
    expect(opens).toHaveLength(3);
  });

  it("gives up after 60 s without SessionStart, and when open refuses", async () => {
    const t = setup({
      open: async (head) => {
        t.open.add(head.id);
        return { ok: true, termId: head.id };
      },
    });
    await t.h.hibernate("h", "ci");
    expect(await t.h.wake("h", "delivery")).toBe("failed");
    expect(t.rows.get("h")?.wakeError).toBe("claude --resume did not start within 60 s");

    const u = setup({ open: async () => ({ ok: false, reason: "no_session" }) });
    await u.h.hibernate("h", "ci");
    expect(await u.h.wake("h", "delivery")).toBe("failed");
    expect(u.rows.get("h")).toMatchObject({ hibernatedAt: null, wakeError: "open failed: no_session" });
  });

  it("a passing reason (ticket busy, claude missing, wrong branch, a throw) keeps it hibernated and retries after the cooldown", async () => {
    let reason = "ticket_busy";
    const tries: string[] = [];
    const t = setup({
      open: async (head) => {
        tries.push(head.id);
        if (reason === "throw") throw new Error("boom");
        return { ok: false, reason };
      },
    });
    await t.h.hibernate("h", "ci");
    expect(await t.h.wake("h", "delivery")).toBe("failed");
    expect(t.rows.get("h")).toMatchObject({ wakeError: "open failed: ticket_busy" });
    expect(t.rows.get("h")?.hibernatedAt).not.toBeNull();
    expect(t.released).toEqual([]);
    expect(t.h.isHibernated("h")).toBe(true);
    // 冷却期内投递不再去开；用户点开照样试。
    expect(await t.h.wake("h", "delivery")).toBe("cooldown");
    reason = "throw";
    expect(await t.h.wake("h", "user")).toBe("failed");
    expect(t.rows.get("h")?.wakeError).toBe("open failed: error");
    t.advance(WAKE_RETRY_MS);
    reason = "claude_missing";
    expect(await t.h.wake("h", "delivery")).toBe("failed");
    expect(tries).toHaveLength(3);
    expect(t.rows.get("h")?.hibernatedAt).not.toBeNull();
  });

  it("opening a different session (another Shipherd control is running) counts as a failed wake, so deliveries stop waking it", async () => {
    const t = setup({
      open: async () => {
        t.open.add("b");
        t.started.add("b");
        return { ok: true, termId: "b" };
      },
    });
    t.rows.set("b", session({ id: "b", ticketKey: null, shipherd: true }));
    await t.h.hibernate("h", "idle");
    expect(await t.h.wake("h", "delivery")).toBe("failed");
    expect(t.rows.get("h")).toMatchObject({ hibernatedAt: null, wakeError: "another session (b) was opened instead" });
    expect(t.h.isHibernated("h")).toBe(false);
  });

  it("a woken session isn't hibernated again for 10 minutes", async () => {
    const t = setup();
    await t.h.hibernate("h", "idle");
    await t.h.wake("h", "delivery");
    t.cand.h = { idleSince: 0 };
    t.h.tick();
    await flush();
    expect(t.events.filter((e) => e.startsWith("hibernated"))).toHaveLength(1);
    t.advance(10 * MIN);
    t.h.tick();
    await flush();
    await flush();
    expect(t.events.filter((e) => e.startsWith("hibernated"))).toHaveLength(2);
  });
});

describe("Hibernator.opened", () => {
  it("any open of the chain clears hibernation and the last wake error", async () => {
    const t = setup();
    await t.h.hibernate("h", "idle");
    t.rows.set("h", { ...t.rows.get("h")!, wakeError: "x", wakeErrorAt: 1 });
    t.h.opened("h");
    expect(t.rows.get("h")).toMatchObject({ hibernatedAt: null, wakeError: null, wakeErrorAt: null });
    expect(t.released).toEqual(["h"]);
  });
});

describe("Hibernator.hibernate when the terminal does not exit", () => {
  it("forces the root once more and, if the terminal is still open, rolls the hibernation back", async () => {
    const t = setup({ tables: [FULL, FULL] });
    let exits = false;
    // pty.kill 没让终端退出（信号没送到）。
    const d = (t.h as unknown as { d: HibernatorDeps }).d;
    d.endTerminal = () => void t.events.push("end");
    d.kill = (pid, force) => {
      t.kills.push([pid, force]);
      if (exits && pid === 110 && force) t.open.delete("h");
    };
    expect(await t.h.hibernate("h", "idle")).toBe("busy");
    expect(t.rows.get("h")?.hibernatedAt).toBeNull();
    expect(t.released).toEqual(["h"]);
    expect(t.logs.some((l) => l.includes("did not exit"))).toBe(true);

    exits = true;
    expect(await t.h.hibernate("h", "idle")).toBe("hibernated");
    expect(t.rows.get("h")?.hibernatedAt).not.toBeNull();
  });
});

describe("Hibernator.forget", () => {
  it("a hidden hibernated session is no longer hibernated and its watchers are released", async () => {
    const t = setup();
    await t.h.hibernate("h", "idle");
    t.h.forget("h");
    expect(t.rows.get("h")?.hibernatedAt).toBeNull();
    expect(t.released).toEqual(["h"]);
    expect(await t.h.wake("h", "delivery")).toBe("not_hibernated");
  });
});

describe("Hibernator.restart (WS-M G)", () => {
  it("hibernates for memory and wakes right away", async () => {
    const t = setup();
    expect(await t.h.restart("h")).toBe("woken");
    expect(t.events).toContain("hibernated:memory");
    expect(t.opens).toEqual(["h"]);
  });
});

describe("memory pressure (WS-M C)", () => {
  const sample = (freePercent: number): MonitorSample =>
    ({ at: 0, table: new Map(), children: new Map(), terms: [], system: { totalKb: 100, freeKb: freePercent, freePercent, source: "os" }, snapshot: null }) as unknown as MonitorSample;

  it("hibernates one session per sample while under the line, with hysteresis, even with B off", async () => {
    const t = setup({ settings: { enabled: false, pressureOn: true } });
    t.cand.h = { idleSince: t.now() - 6 * MIN };
    t.h.onSample(sample(12));
    await flush();
    expect(t.events).toEqual([]);
    t.h.onSample(sample(8));
    await flush();
    await flush();
    expect(t.rows.get("h")?.hibernateReason).toBe("pressure");
  });

  it("stays under pressure until 5 points above the line", async () => {
    const t = setup({ settings: { pressureOn: true } });
    t.cand.h = { idleSince: t.now() - 6 * MIN };
    t.open.clear();
    t.h.onSample(sample(8));
    t.open.add("h");
    t.h.onSample(sample(13));
    await flush();
    await flush();
    expect(t.rows.get("h")?.hibernateReason).toBe("pressure");
    const u = setup({ settings: { pressureOn: true } });
    u.cand.h = { idleSince: u.now() - 6 * MIN };
    u.open.clear();
    u.h.onSample(sample(8));
    u.open.add("h");
    u.h.onSample(sample(15));
    await flush();
    expect(u.events).toEqual([]);
  });
});

describe("delivery wakes wait their turn and ask memory (BTL-290)", () => {
  /** 内存够开 room 个（每个 1000 MB，留 1000 MB）。 */
  const memoryFor = (room: number) => (now: () => number, log: (m: string) => void) => {
    const admission = new MemoryAdmission({
      read: async () => ({ totalKb: 32 * 1024 * 1024, availableKb: (room + 1) * 1000 * 1024, source: "os", pressure: "normal" }),
      settings: () => ({ reserveMb: 1000, sessionMb: 1000, maxRunning: 0 }),
      running: () => 0,
      now,
      log,
    });
    return new WakeQueue({ admit: (w) => admission.admit(w), describe: (a) => `no room (${a.reason})`, now, log });
  };
  const hibernate = (t: ReturnType<typeof setup>, ids: string[], reason: HibernateReason = "idle", at = t.now() - 30 * MIN) => {
    for (const id of ids) t.rows.set(id, session({ id, hibernatedAt: at, hibernateReason: reason }));
  };
  const ten = Array.from({ length: 10 }, (_, i) => `s${i}`);
  const CAP = { availableMb: null, reserveMb: 0, sessionMb: 0, estimate: "setting" as const, pending: 0, canStart: null, running: 0, maxRunning: null, pressure: null, source: null };

  it("ten hibernated sessions get waking mail with memory for two: two start, the other eight stay hibernated with their mail", async () => {
    const t = setup({ queue: memoryFor(2) });
    hibernate(t, ten);
    const results = await Promise.all(ten.map((id) => t.h.wake(id, "delivery")));
    expect(t.opens).toEqual(["s0", "s1"]);
    expect(results.filter((r) => r === "woken")).toHaveLength(2);
    expect(results.filter((r) => r === "held")).toHaveLength(8);
    for (const id of ten.slice(2)) {
      const row = t.rows.get(id)!;
      expect(row.hibernatedAt).not.toBeNull();
      expect(row.wakeError ?? null).toBeNull();
      expect(t.h.holdOf(id)).toBe("memory");
    }
    expect(t.logs.filter((l) => l.startsWith("wake ") && l.endsWith("(delivery)"))).toHaveLength(2);
    expect(t.logs.some((l) => /wake s2 not started: no room \(memory\); its messages stay in the mailbox/.test(l))).toBe(true);
    expect(t.logs.some((l) => /wake s3 not woken: not enough memory to open another session .*; its messages stay in the mailbox/.test(l))).toBe(true);
  });

  it("at most two open at once; the next opens when one has started", async () => {
    const gates = new Map<string, () => void>();
    const t: ReturnType<typeof setup> = setup({
      queue: memoryFor(10),
      open: (head) =>
        new Promise((resolve) => {
          t.opens.push(head.id);
          gates.set(head.id, () => {
            t.open.add(head.id);
            t.h.opened(head.id);
            t.started.add(head.id);
            resolve({ ok: true, termId: head.id });
          });
        }),
    });
    hibernate(t, ten.slice(0, 4));
    const all = ten.slice(0, 4).map((id) => t.h.wake(id, "delivery"));
    await flush();
    expect(t.opens).toEqual(["s0", "s1"]);
    expect(t.h.holdOf("s2")).toBe("queued");
    expect(t.h.isHibernated("s2")).toBe(true);
    expect(t.logs.some((l) => l.includes("wake s2 waits for a free slot"))).toBe(true);
    gates.get("s0")!();
    await flush();
    await flush();
    expect(t.opens).toEqual(["s0", "s1", "s2"]);
    gates.get("s1")!();
    gates.get("s2")!();
    await flush();
    await flush();
    gates.get("s3")!();
    expect(await Promise.all(all)).toEqual(["woken", "woken", "woken", "woken"]);
  });

  it("the user opening one that is waiting in the line opens it right away", async () => {
    const gates = new Map<string, () => void>();
    const t: ReturnType<typeof setup> = setup({
      queue: memoryFor(10),
      open: (head) =>
        new Promise((resolve) => {
          t.opens.push(head.id);
          gates.set(head.id, () => {
            t.open.add(head.id);
            t.h.opened(head.id);
            t.started.add(head.id);
            resolve({ ok: true, termId: head.id });
          });
        }),
    });
    hibernate(t, ["s0", "s1", "s2"]);
    void t.h.wake("s0", "delivery");
    void t.h.wake("s1", "delivery");
    const queued = t.h.wake("s2", "delivery");
    await flush();
    expect(t.opens).toEqual(["s0", "s1"]);
    const user = t.h.wake("s2", "user");
    await flush();
    expect(t.opens).toEqual(["s0", "s1", "s2"]);
    gates.get("s2")!();
    expect(await user).toBe("woken");
    expect(await queued).toBe("held");
    expect(t.h.holdOf("s2")).toBeNull();
  });

  it("one the user opened while it waited in the line leaves the line without asking memory", async () => {
    const gates = new Map<string, () => void>();
    const asked: string[] = [];
    const t: ReturnType<typeof setup> = setup({
      queue: (now, log) =>
        new WakeQueue({ admit: async (w) => (asked.push(w), { ok: true, release: () => {}, capacity: CAP }), describe: () => "", now, log, max: () => 1 }),
      open: (head) =>
        new Promise((resolve) => {
          t.opens.push(head.id);
          gates.set(head.id, () => {
            t.open.add(head.id);
            t.h.opened(head.id);
            t.started.add(head.id);
            resolve({ ok: true, termId: head.id });
          });
        }),
    });
    hibernate(t, ["s0", "s1"]);
    void t.h.wake("s0", "delivery");
    const s1 = t.h.wake("s1", "delivery");
    await flush();
    expect(t.h.holdOf("s1")).toBe("queued");
    // 用户直接点开了 s1（SessionService 打开终端，不经 wake）。
    t.h.opened("s1");
    expect(await s1).toBe("not_hibernated");
    gates.get("s0")!();
    await flush();
    expect(t.opens).toEqual(["s0"]);
    expect(asked).toEqual(["wake s0"]);
  });

  it("one the user opened while memory was being asked is not opened again, and its memory is handed back", async () => {
    const released: string[] = [];
    let answer!: () => void;
    const t: ReturnType<typeof setup> = setup({
      queue: (now, log) =>
        new WakeQueue({
          admit: (w) => new Promise((resolve) => (answer = () => resolve({ ok: true, release: () => void released.push(w), capacity: CAP }))),
          describe: () => "",
          now,
          log,
        }),
    });
    hibernate(t, ["s0"]);
    const s0 = t.h.wake("s0", "delivery");
    await flush();
    t.h.opened("s0");
    answer();
    expect(await s0).toBe("not_hibernated");
    expect(t.opens).toEqual([]);
    expect(released).toEqual(["wake s0"]);
  });

  it("an open that fails hands the memory back and lets the next one start; a failed wake is not a hold", async () => {
    const released: string[] = [];
    const t: ReturnType<typeof setup> = setup({
      queue: (now, log) => new WakeQueue({ admit: async (w) => ({ ok: true, release: () => void released.push(w), capacity: CAP }), describe: () => "", now, log, max: () => 1 }),
      open: async (head) => {
        t.opens.push(head.id);
        if (head.id === "s0") return { ok: false, reason: "no_session" };
        t.open.add(head.id);
        t.h.opened(head.id);
        t.started.add(head.id);
        return { ok: true, termId: head.id };
      },
    });
    hibernate(t, ["s0", "s1"]);
    const r = await Promise.all([t.h.wake("s0", "delivery"), t.h.wake("s1", "delivery")]);
    expect(r).toEqual(["failed", "woken"]);
    expect(released).toEqual(["wake s0"]);
    expect(t.h.holdOf("s0")).toBeNull();
  });

  it("one hibernated for memory pressure is not woken for ordinary mail for a while; a direct instruction, the user, or time lets it", async () => {
    const t = setup({ queue: memoryFor(10) });
    hibernate(t, ["p"], "pressure", t.now() - 2 * MIN);
    expect(await t.h.wake("p", "delivery")).toBe("held");
    expect(t.h.holdOf("p")).toBe("pressure_recent");
    // 压着不叫：不算在叫醒（预审闸门按送不到算）
    expect(t.h.isWaking("p")).toBe(false);
    expect(t.logs.filter((l) => /wake p not woken: hibernated for memory pressure/.test(l))).toHaveLength(1);
    // 每个 tick 再来要：不重复写日志。
    expect(await t.h.wake("p", "delivery")).toBe("held");
    expect(t.logs.filter((l) => /wake p not woken/.test(l))).toHaveLength(1);
    expect(t.opens).toEqual([]);
    expect(await t.h.wake("p", "delivery", { urgent: true })).toBe("woken");
    hibernate(t, ["q"], "pressure", t.now() - 2 * MIN);
    expect(await t.h.wake("q", "user")).toBe("woken");
    hibernate(t, ["r"], "pressure", t.now() - PRESSURE_WAKE_HOLD_MS);
    expect(await t.h.wake("r", "delivery")).toBe("woken");
    // 别的原因休眠的不受影响。
    hibernate(t, ["s"], "ci", t.now() - 2 * MIN);
    expect(await t.h.wake("s", "delivery")).toBe("woken");
  });

  it("while memory is under the pressure line ordinary mail wakes nothing; urgent mail (an answer, a direct instruction) and the user still do", async () => {
    const t = setup({ queue: memoryFor(10), settings: { pressureOn: true, line: 10 } });
    t.open.clear();
    t.h.onSample({ system: { freePercent: 7 } } as MonitorSample);
    hibernate(t, ["a", "b", "c"]);
    expect(await t.h.wake("a", "delivery")).toBe("held");
    expect(t.h.holdOf("a")).toBe("pressure");
    expect(t.logs.some((l) => /wake a not woken: memory is under the pressure line/.test(l))).toBe(true);
    expect(await t.h.wake("b", "user")).toBe("woken");
    // 总控复核 1：急的不因为压力线被拒，照样占名额，没问内存（打开时记一笔）。
    expect(await t.h.wake("c", "delivery", { urgent: true })).toBe("woken");
    expect(t.admittedFlags).toEqual([false, false]);
    t.h.onSample({ system: { freePercent: 30 } } as MonitorSample);
    expect(await t.h.wake("a", "delivery")).toBe("woken");
    expect(t.h.holdOf("a")).toBeNull();
  });

  it("urgent mail wakes one even when memory says no (an 8 GB machine stuck near the line), every time, without a minute's hold", async () => {
    const t = setup({ queue: memoryFor(0) });
    hibernate(t, ["a", "b", "c"]);
    expect(await t.h.wake("a", "delivery")).toBe("held");
    expect(t.h.holdOf("a")).toBe("memory");
    expect(await t.h.wake("b", "delivery", { urgent: true })).toBe("woken");
    expect(await t.h.wake("c", "delivery", { urgent: true })).toBe("woken");
    expect(t.opens).toEqual(["b", "c"]);
    expect(t.admittedFlags).toEqual([false, false]);
    expect(t.rows.get("a")?.hibernatedAt).not.toBeNull();
  });

  it("urgent mail for one already waiting in the line, or already asking memory, still opens it", async () => {
    const gates = new Map<string, () => void>();
    let answer: ((ok: boolean) => void) | null = null;
    const t: ReturnType<typeof setup> = setup({
      queue: (now, log) =>
        new WakeQueue({
          admit: (w) =>
            w === "wake s0" || w === "wake s1"
              ? Promise.resolve({ ok: true, release: () => {}, capacity: CAP })
              : new Promise((resolve) => (answer = (ok) => resolve(ok ? { ok: true, release: () => {}, capacity: CAP } : { ok: false, reason: "memory", capacity: CAP }))),
          describe: () => "no room",
          now,
          log,
        }),
      open: (head, oo) =>
        new Promise((resolve) => {
          t.opens.push(head.id);
          t.admittedFlags.push(oo.admitted);
          gates.set(head.id, () => {
            t.open.add(head.id);
            t.h.opened(head.id);
            t.started.add(head.id);
            resolve({ ok: true, termId: head.id });
          });
        }),
    });
    hibernate(t, ten.slice(0, 4));
    const all = ten.slice(0, 4).map((id) => t.h.wake(id, "delivery"));
    await flush();
    expect(t.opens).toEqual(["s0", "s1"]);
    // s3 排着，来了急的：挪到 s2 前面。
    expect(t.h.wake("s3", "delivery", { urgent: true })).toBe(all[3]);
    gates.get("s0")!();
    await flush();
    await flush();
    expect(t.opens).toEqual(["s0", "s1", "s3"]);
    expect(t.admittedFlags).toEqual([true, true, false]);
    // s2 在问内存时来了急的：内存说不行也开。
    gates.get("s1")!();
    await flush();
    await flush();
    expect(answer).not.toBeNull();
    t.h.wake("s2", "delivery", { urgent: true });
    answer!(false);
    await flush();
    await flush();
    expect(t.opens).toEqual(["s0", "s1", "s3", "s2"]);
    expect(t.admittedFlags.at(-1)).toBe(false);
    gates.get("s3")!();
    gates.get("s2")!();
    expect(await Promise.all(all)).toEqual(["woken", "woken", "woken", "woken"]);
  });

  it("turning pressure hibernation off (or losing the system reading) under the line does not hold mail forever", async () => {
    const t = setup({ queue: memoryFor(10), settings: { pressureOn: true, line: 10 } });
    t.open.clear();
    t.h.onSample({ system: { freePercent: 7 } } as MonitorSample);
    expect(t.h.underPressure()).toBe(true);
    hibernate(t, ["a", "b"]);
    expect(await t.h.wake("a", "delivery")).toBe("held");
    // 用户关掉了内存紧张时休眠：不再采样，旧的「压力线以下」不算数。
    t.settings.pressureOn = false;
    expect(t.h.underPressure()).toBe(false);
    expect(t.h.holdOf("a")).toBeNull();
    expect(await t.h.wake("a", "delivery")).toBe("woken");
    // 开着，但这次采样没有系统内存：同样不算压力线以下。
    t.settings.pressureOn = true;
    t.h.onSample({ system: { freePercent: 7 } } as MonitorSample);
    t.h.onSample({} as MonitorSample);
    expect(t.h.underPressure()).toBe(false);
    expect(await t.h.wake("b", "delivery")).toBe("woken");
  });

  it("a second pressure episode logs again why mail does not wake a session", async () => {
    const t = setup({ queue: memoryFor(10), settings: { pressureOn: true, line: 10 } });
    t.open.clear();
    hibernate(t, ["a"]);
    t.h.onSample({ system: { freePercent: 7 } } as MonitorSample);
    expect(await t.h.wake("a", "delivery")).toBe("held");
    t.h.onSample({ system: { freePercent: 30 } } as MonitorSample);
    t.h.onSample({ system: { freePercent: 7 } } as MonitorSample);
    expect(await t.h.wake("a", "delivery")).toBe("held");
    expect(t.logs.filter((l) => /wake a not woken: memory is under the pressure line/.test(l))).toHaveLength(2);
  });

  it("the user opening one whose mail wake is already asking memory opens it even if memory says no", async () => {
    let answer!: (ok: boolean) => void;
    const t: ReturnType<typeof setup> = setup({
      queue: (now, log) =>
        new WakeQueue({
          admit: () => new Promise((resolve) => (answer = (ok) => resolve(ok ? { ok: true, release: () => {}, capacity: CAP } : { ok: false, reason: "memory", capacity: CAP }))),
          describe: () => "no room",
          now,
          log,
        }),
    });
    hibernate(t, ["s0"]);
    const mail = t.h.wake("s0", "delivery");
    await flush();
    const user = t.h.wake("s0", "user");
    answer(false);
    expect(await user).toBe("woken");
    expect(await mail).toBe("woken");
    expect(t.opens).toEqual(["s0"]);
  });

  // 总控复核 3：send_message 要照实说是在叫醒、在排队，还是因为什么没叫醒（不能一律「正在叫醒」）。
  it("wakeStart says whether it is waking, waiting in the line, or held and why", async () => {
    const gates = new Map<string, () => void>();
    const t: ReturnType<typeof setup> = setup({
      queue: memoryFor(2),
      open: (head) =>
        new Promise((resolve) => {
          t.opens.push(head.id);
          gates.set(head.id, () => {
            t.open.add(head.id);
            t.h.opened(head.id);
            t.started.add(head.id);
            resolve({ ok: true, termId: head.id });
          });
        }),
    });
    hibernate(t, ten.slice(0, 4));
    hibernate(t, ["p"], "pressure", t.now() - 2 * MIN);
    expect(await t.h.wakeStart("s0", {})).toEqual({ state: "waking" });
    expect(await t.h.wakeStart("s1", {})).toEqual({ state: "waking" });
    expect(await t.h.wakeStart("s2", {})).toEqual({ state: "queued" });
    expect(await t.h.wakeStart("p", {})).toMatchObject({ state: "held", hold: "pressure_recent" });
    gates.get("s0")!();
    await flush();
    await flush();
    // s2 轮到时内存只够两个：没叫醒，原因是内存。
    hibernate(t, ["s3"]);
    gates.get("s1")!();
    expect(await t.h.wakeStart("s3", {})).toMatchObject({ state: "held", hold: "memory" });
    expect(await t.h.wakeStart("nobody", {})).toEqual({ state: "not_hibernated" });
  });

  it("without a queue (older wiring) delivery wakes open as before", async () => {
    const t = setup();
    hibernate(t, ["a"]);
    expect(await t.h.wake("a", "delivery")).toBe("woken");
  });
});
