import { describe, expect, it, vi } from "vitest";
import type { Session } from "../../shared/types";
import type { SessionMessage } from "../db/session-messages-repo";
import { WakeQueue } from "./wake-queue";
import { MAX_RESUME_ATTEMPTS, MEMORY_RETRY_MS, RESUME_RETRY_MS, Resumer, controllerMailSince, crashResumable, restartOrder, resumable, resumeStartOfWake, wakeStateFor, type ResumerDeps, type WakeState } from "./resumer";

const session = (over: Partial<Session> = {}): Session => ({
  id: "s1", ticketKey: "ABC-1", cwd: "/w", origin: "shipherd", gitBranch: null, firstPrompt: null, lastActivityAt: null, waitingForInput: false,
  replacedBy: null, dismissed: false, createdAt: 1, repoId: 1, coordinator: false, spawnedBy: "coord", featureId: null, fixesSession: null,
  model: null, shipherd: false, lessonRunId: null, ...over,
});

const ctx = { ticketArchived: () => false, epicArchived: () => false };
const CAP = { availableMb: null, reserveMb: 0, sessionMb: 0, estimate: "setting" as const, pending: 0, canStart: null, running: 0, maxRunning: null, pressure: null, source: null };

describe("resumable", () => {
  it("takes a ticket session a coordinator started", () => {
    expect(resumable(session(), ctx)).toBe(true);
  });
  it("takes an epic coordinator and a fix session", () => {
    expect(resumable(session({ ticketKey: null, featureId: 3, coordinator: true, spawnedBy: null }), ctx)).toBe(true);
    expect(resumable(session({ ticketKey: null, featureId: 3, fixesSession: "x", spawnedBy: null }), ctx)).toBe(true);
  });
  it("takes the Shipherd coordinator to be continued, but not older ones (BTL-279 review: a crashed global coordinator gets its reports)", () => {
    const g = session({ id: "g2", ticketKey: null, shipherd: true, spawnedBy: null });
    expect(resumable(g, { ...ctx, latestShipherd: () => "g2" })).toBe(true);
    expect(resumable(g, { ...ctx, latestShipherd: () => "g1" })).toBe(false);
    expect(resumable(g, { ...ctx, latestShipherd: () => null })).toBe(false);
    expect(resumable(g, ctx)).toBe(false);
    expect(resumable({ ...g, dismissed: true }, { ...ctx, latestShipherd: () => "g2" })).toBe(false);
    expect(resumable({ ...g, ticketKey: "ABC-1" }, { ...ctx, latestShipherd: () => "g2" })).toBe(false);
  });
  it("leaves out sessions the user opened, the Shipherd coordinator, lesson sessions, hidden and outside ones", () => {
    expect(resumable(session({ spawnedBy: null }), ctx)).toBe(false);
    expect(resumable(session({ ticketKey: null, shipherd: true, spawnedBy: null }), ctx)).toBe(false);
    expect(resumable(session({ ticketKey: null, lessonRunId: 4 }), ctx)).toBe(false);
    expect(resumable(session({ dismissed: true }), ctx)).toBe(false);
    expect(resumable(session({ origin: "discovered" as Session["origin"] }), ctx)).toBe(false);
    expect(resumable(session({ replacedBy: "s2" }), ctx)).toBe(false);
  });
  it("takes a ticket session the user opened when its coordinator insists, but still not hidden, archived or outside ones (BTL-279)", () => {
    expect(resumable(session({ spawnedBy: null }), ctx, true)).toBe(true);
    expect(resumable(session({ spawnedBy: null, dismissed: true }), ctx, true)).toBe(false);
    expect(resumable(session({ spawnedBy: null }), { ...ctx, ticketArchived: () => true }, true)).toBe(false);
    expect(resumable(session({ ticketKey: null, shipherd: true, spawnedBy: null }), ctx, true)).toBe(false);
    expect(resumable(session({ origin: "discovered" as Session["origin"] }), ctx, true)).toBe(false);
  });
  it("leaves out archived tickets and epics", () => {
    expect(resumable(session(), { ...ctx, ticketArchived: () => true })).toBe(false);
    expect(resumable(session({ ticketKey: null, featureId: 3, coordinator: true }), { ...ctx, epicArchived: () => true })).toBe(false);
  });
});

describe("crashResumable (BTL-300: the terminal host took it down)", () => {
  it("takes every kind that can be reopened, whoever opened it", () => {
    expect(crashResumable(session({ spawnedBy: null }))).toBe(true);
    expect(crashResumable(session({ origin: "discovered" as Session["origin"], spawnedBy: null }))).toBe(true);
    expect(crashResumable(session({ id: "g1", ticketKey: null, shipherd: true, spawnedBy: null }))).toBe(true);
    expect(crashResumable(session({ ticketKey: null, featureId: 3, coordinator: true, spawnedBy: null }))).toBe(true);
  });
  it("still leaves out lesson sessions, hidden, replaced ones and ones with no kind to open", () => {
    expect(crashResumable(session({ ticketKey: null, lessonRunId: 4 }))).toBe(false);
    expect(crashResumable(session({ dismissed: true }))).toBe(false);
    expect(crashResumable(session({ replacedBy: "s2" }))).toBe(false);
    expect(crashResumable(session({ ticketKey: null, featureId: null, shipherd: false }))).toBe(false);
  });
});

describe("restartOrder", () => {
  it("puts unread mail first, then open PRs, then the most recently active", () => {
    const a = session({ id: "a", lastActivityAt: 30 });
    const b = session({ id: "b", lastActivityAt: 10, ticketKey: "ABC-2" });
    const c = session({ id: "c", lastActivityAt: 20, ticketKey: "ABC-3" });
    const d = session({ id: "d", lastActivityAt: 40, ticketKey: "ABC-4" });
    const order = restartOrder([a, b, c, d], (id) => id === "c", (h) => h.ticketKey === "ABC-2");
    expect(order.map((x) => x.id)).toEqual(["c", "b", "d", "a"]);
  });
});

type Opened = { ok: true; termId: string; alreadyOpen: boolean } | { ok: false; reason: string };

function setup(over: Partial<ResumerDeps> = {}) {
  let now = 1_000_000;
  const heads = new Map<string, Session>([["s1", session()]]);
  const running = new Set<string>();
  const started = new Set<string>();
  const receipts: { to: string; body: string }[] = [];
  const release = vi.fn();
  const d: ResumerDeps = {
    head: (id) => heads.get(id) ?? null,
    running: (id) => running.has(id),
    resumable: (h, insisted) => resumable(h, ctx, insisted),
    transcript: () => "present",
    admit: vi.fn(async () => ({ ok: true as const, release })),
    open: vi.fn(async (h: Session): Promise<Opened> => {
      running.add(h.id);
      started.add(h.id);
      return { ok: true, termId: h.id, alreadyOpen: false };
    }),
    started: (t) => started.has(t),
    isOpen: (t) => running.has(t),
    setWakeError: vi.fn((id: string, error: string | null, at: number | null) => {
      const h = heads.get(id);
      if (h) heads.set(id, { ...h, wakeError: error, wakeErrorAt: at });
    }),
    waitingSenders: () => [{ id: "m1", from: "coord", featureId: 7 }],
    receipt: (to, _f, body) => receipts.push({ to, body }),
    nameOf: (id) => id ?? "Shipherd",
    notify: () => undefined,
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
    log: () => undefined,
    startTimeoutMs: 1000,
    ...over,
  };
  return { r: new Resumer(d), d, heads, running, started, receipts, release, tick: (ms: number) => (now += ms) };
}

const msg = (over: Partial<SessionMessage> = {}): SessionMessage => ({
  id: "m1", kind: "instruction", fromSession: "coord", toSession: "s1", featureId: 7, body: "hi", queuedAt: 1, interrupt: false, ref: null, meta: null,
  expectsReply: true, status: "delivered", via: "input", deliveredAt: 2, baseReplyId: null, replyText: null, repliedAt: null, ...over,
} as SessionMessage);

describe("Resumer", () => {
  it("resumes a closed managed session in the background after admission", async () => {
    const { r, d } = setup();
    await expect(r.request("s1", "mail")).resolves.toEqual({ state: "resuming" });
    expect(d.admit).toHaveBeenCalledTimes(1);
    expect(d.open).toHaveBeenCalledTimes(1);
    await r.idle();
    expect(r.status("s1")).toBe("running");
  });

  it("opens only once for several messages arriving together", async () => {
    const { r, d } = setup();
    const all = await Promise.all([r.request("s1", "mail"), r.request("s1", "mail"), r.request("s1", "mail")]);
    expect(all.every((x) => x.state === "resuming")).toBe(true);
    expect(d.open).toHaveBeenCalledTimes(1);
    await r.idle();
    await expect(r.request("s1", "mail")).resolves.toEqual({ state: "running" });
    expect(d.open).toHaveBeenCalledTimes(1);
  });

  it("keeps the message queued when memory is short and does not ask again within a minute", async () => {
    const admit = vi.fn(async () => ({ ok: false as const, error: "only 1 GB free" }));
    const { r, d, tick } = setup({ admit });
    await expect(r.request("s1", "mail")).resolves.toEqual({ state: "waiting_memory", error: "only 1 GB free" });
    await expect(r.request("s1", "mail")).resolves.toEqual({ state: "waiting_memory", error: "only 1 GB free" });
    expect(admit).toHaveBeenCalledTimes(1);
    expect(r.status("s1")).toBe("waiting_memory");
    expect(d.open).not.toHaveBeenCalled();
    tick(MEMORY_RETRY_MS);
    await r.request("s1", "mail");
    expect(admit).toHaveBeenCalledTimes(2);
  });

  it("resumes the global coordinator that crashed or did not come back after a restart, but not one the user closed with × (BTL-279 review)", async () => {
    const g = session({ id: "g", ticketKey: null, shipherd: true, spawnedBy: null });
    const { r, d, heads } = setup({ resumable: (h, insisted) => resumable(h, { ...ctx, latestShipherd: () => "g" }, insisted) });
    heads.set("g", g);
    await expect(r.request("g", "mail")).resolves.toEqual({ state: "resuming" });
    expect(d.open).toHaveBeenCalledTimes(1);
    const closed = setup({ resumable: (h, insisted) => resumable(h, { ...ctx, latestShipherd: () => "g" }, insisted), controllerMailSince: () => 99 });
    closed.heads.set("g", { ...g, userEndedAt: 5 });
    await expect(closed.r.request("g", "mail")).resolves.toEqual({ state: "ended_by_user" });
    expect(closed.d.admit).not.toHaveBeenCalled();
  });

  it("does not resume a session the user ended", async () => {
    const { r, d, heads } = setup();
    heads.set("s1", session({ userEndedAt: 5 }));
    await expect(r.request("s1", "mail")).resolves.toEqual({ state: "ended_by_user" });
    expect(r.status("s1")).toBe("ended_by_user");
    expect(d.admit).not.toHaveBeenCalled();
  });

  it("resumes a session the user ended when its coordinator sends an instruction after that, not for one queued before (BTL-279)", async () => {
    let since: number | null = 3;
    const { r, d, heads } = setup({ controllerMailSince: () => since });
    heads.set("s1", session({ userEndedAt: 5 }));
    // 用户点 × 之前就排着的：不因为它又拉起来。
    await expect(r.request("s1", "mail")).resolves.toEqual({ state: "ended_by_user" });
    expect(d.admit).not.toHaveBeenCalled();
    // 总控在那之后又发了一条：打开。
    since = 7;
    expect(r.status("s1")).toBe("resumes");
    await expect(r.request("s1", "mail")).resolves.toEqual({ state: "resuming" });
    expect(d.open).toHaveBeenCalledTimes(1);
  });

  it("list_sessions (asked by the coordinator) says a session the user ended or opened resumes when it sends (BTL-279)", () => {
    const { r, heads } = setup();
    heads.set("s1", session({ userEndedAt: 5 }));
    expect(r.status("s1")).toBe("ended_by_user");
    expect(r.status("s1", { asController: true })).toBe("resumes");
    heads.set("s1", session({ spawnedBy: null }));
    expect(r.status("s1")).toBe("not_managed");
    expect(r.status("s1", { asController: true })).toBe("resumes");
    // 隐藏了的、归档的照样不恢复。
    heads.set("s1", session({ dismissed: true }));
    expect(r.status("s1", { asController: true })).toBe("not_managed");
  });

  it("resumes a ticket session the user opened when its coordinator's instruction waits; Shipherd's own notices do not (BTL-279)", async () => {
    let since: number | null = null;
    const { r, d, heads } = setup({ controllerMailSince: () => since, resumable: (h, insisted) => resumable(h, ctx, insisted) });
    heads.set("s1", session({ spawnedBy: null }));
    await expect(r.request("s1", "mail")).resolves.toEqual({ state: "not_managed" });
    since = 10;
    await expect(r.request("s1", "mail")).resolves.toEqual({ state: "resuming" });
    expect(d.open).toHaveBeenCalledTimes(1);
  });

  it("an ended session resumed for its coordinator that exits before starting counts as a failure, unless the user ends it again (BTL-279)", async () => {
    const a = setup({ controllerMailSince: () => 10, started: () => false, isOpen: () => false, running: () => false });
    a.heads.set("s1", session({ userEndedAt: 5 }));
    await a.r.request("s1", "mail");
    await a.r.idle();
    expect(a.r.status("s1")).toBe("resume_failed");
    const b = setup({ controllerMailSince: () => 10, started: () => false, isOpen: () => false, running: () => false });
    b.heads.set("s1", session({ userEndedAt: 5 }));
    b.d.open = vi.fn(async (h: Session): Promise<Opened> => {
      b.heads.set(h.id, session({ userEndedAt: 20 }));
      return { ok: true, termId: h.id, alreadyOpen: false };
    });
    await b.r.request("s1", "mail");
    await b.r.idle();
    expect(b.receipts).toEqual([]);
    expect(b.r.status("s1")).toBe("ended_by_user");
  });

  it("does not resume sessions it does not manage", async () => {
    const { r, d, heads } = setup();
    heads.set("s1", session({ spawnedBy: null }));
    await expect(r.request("s1", "mail")).resolves.toEqual({ state: "not_managed" });
    expect(d.admit).not.toHaveBeenCalled();
  });

  it("gives up for good when the transcript is gone, and tells the sender", async () => {
    const { r, d, receipts, heads } = setup({ transcript: () => "absent" });
    heads.set("s1", session({ firstPrompt: "build it" }));
    const got = await r.request("s1", "mail");
    expect(got.state).toBe("resume_failed");
    expect(d.open).not.toHaveBeenCalled();
    expect(d.setWakeError).toHaveBeenCalled();
    expect(receipts).toHaveLength(1);
    expect(receipts[0].to).toBe("coord");
    await r.request("s1", "mail");
    expect(receipts).toHaveLength(1);
  });

  it("opens a session that never said anything even without a transcript (its first message becomes the first input)", async () => {
    const { r, d } = setup({ transcript: () => "absent" });
    await expect(r.request("s1", "mail")).resolves.toEqual({ state: "resuming" });
    expect(d.open).toHaveBeenCalledTimes(1);
  });

  it("keeps counting tries when claude exits right after its own open (sessionService.opened fires inside open)", async () => {
    const ref: { r?: Resumer } = {};
    const open = vi.fn(async (h: Session): Promise<Opened> => {
      ref.r!.opened(h.id);
      return { ok: true, termId: h.id, alreadyOpen: false };
    });
    const s = setup({ open, isOpen: () => false, started: () => false });
    const r = (ref.r = s.r);
    for (let i = 0; i < MAX_RESUME_ATTEMPTS + 3; i++) {
      await r.request("s1", "mail");
      await r.idle();
      s.tick(RESUME_RETRY_MS);
    }
    expect(open).toHaveBeenCalledTimes(MAX_RESUME_ATTEMPTS);
    expect(s.receipts).toHaveLength(MAX_RESUME_ATTEMPTS);
    expect(r.status("s1")).toBe("resume_failed");
  });

  it("does not report a failure when it is still open after the timeout, nor when the user ended it while starting", async () => {
    const a = setup({ started: () => false, isOpen: () => true });
    await a.r.request("s1", "mail");
    await a.r.idle();
    expect(a.receipts).toEqual([]);
    expect(a.d.setWakeError).not.toHaveBeenCalled();
    const b = setup({ started: () => false, isOpen: () => false });
    b.heads.set("s1", session());
    b.d.open = vi.fn(async (h: Session): Promise<Opened> => {
      b.heads.set(h.id, session({ userEndedAt: 9 }));
      return { ok: true, termId: h.id, alreadyOpen: false };
    });
    await b.r.request("s1", "mail");
    await b.r.idle();
    expect(b.receipts).toEqual([]);
    expect(b.r.status("s1")).toBe("ended_by_user");
  });

  it("does nothing once Shipherd is quitting", async () => {
    const { r, d, receipts } = setup({ started: () => false, isOpen: () => false });
    r.stop();
    await expect(r.request("s1", "mail")).resolves.toEqual({ state: "not_managed" });
    expect(d.open).not.toHaveBeenCalled();
    expect(receipts).toEqual([]);
  });

  it("returns the admission slot and backs off when claude does not start, at most a few tries", async () => {
    const open = vi.fn(async (): Promise<Opened> => ({ ok: false, reason: "claude_missing" }));
    const { r, release, receipts, tick, heads } = setup({ open });
    for (let i = 0; i < MAX_RESUME_ATTEMPTS + 2; i++) {
      await r.request("s1", "mail");
      await r.idle();
      tick(RESUME_RETRY_MS);
    }
    expect(open).toHaveBeenCalledTimes(MAX_RESUME_ATTEMPTS);
    expect(release).toHaveBeenCalledTimes(MAX_RESUME_ATTEMPTS);
    expect(receipts).toHaveLength(MAX_RESUME_ATTEMPTS);
    expect(heads.get("s1")?.wakeError).toContain("claude_missing");
    expect(r.status("s1")).toBe("resume_failed");
  });

  it("waits out the retry delay after a failure", async () => {
    const open = vi.fn(async (): Promise<Opened> => ({ ok: false, reason: "error" }));
    const { r } = setup({ open });
    await r.request("s1", "mail");
    await expect(r.request("s1", "mail")).resolves.toMatchObject({ state: "resume_failed" });
    expect(open).toHaveBeenCalledTimes(1);
  });

  it("counts claude exiting before SessionStart as a failure", async () => {
    const { r, d, running, receipts } = setup();
    d.open = vi.fn(async (h: Session): Promise<Opened> => ({ ok: true, termId: h.id, alreadyOpen: false }));
    running.delete("s1");
    await expect(r.request("s1", "mail")).resolves.toEqual({ state: "resuming" });
    await r.idle();
    expect(r.status("s1")).toBe("resume_failed");
    expect(receipts).toHaveLength(1);
  });

  it("forgets failures once the session is opened some other way", async () => {
    const open = vi.fn(async (): Promise<Opened> => ({ ok: false, reason: "error" }));
    const { r } = setup({ open });
    await r.request("s1", "mail");
    r.opened("s1");
    await r.request("s1", "mail");
    expect(open).toHaveBeenCalledTimes(2);
  });

  it("sends one receipt per sender when the resumed session gets its messages", async () => {
    const { r, receipts } = setup();
    await r.request("s1", "mail");
    await r.idle();
    r.delivered(msg({ id: "m1" }));
    r.delivered(msg({ id: "m2" }));
    r.delivered(msg({ id: "m3", fromSession: null, kind: "ci" }));
    await Promise.resolve();
    expect(receipts).toHaveLength(1);
    expect(receipts[0].body).toContain("m1");
    expect(receipts[0].body).toContain("m2");
    // 之后再送到的不再发回执。
    r.delivered(msg({ id: "m4" }));
    await Promise.resolve();
    expect(receipts).toHaveLength(1);
  });

  it("sends no delivery receipt when the first delivery after the resume is not from a coordinator, nor later", async () => {
    const { r, receipts } = setup();
    await r.request("s1", "mail");
    await r.idle();
    r.delivered(msg({ id: "c1", fromSession: null, kind: "ci" }));
    await Promise.resolve();
    r.delivered(msg({ id: "m9" }));
    await Promise.resolve();
    expect(receipts).toEqual([]);
  });

  it("finds the resumed session when claude came back under a new id", async () => {
    const { r, receipts, heads } = setup();
    await r.request("s1", "mail");
    await r.idle();
    heads.set("s1", session({ replacedBy: "s2" }));
    heads.set("s2", session({ id: "s2" }));
    const head = (id: string) => (id === "s1" ? heads.get("s2")! : (heads.get(id) ?? null));
    (r as unknown as { d: ResumerDeps }).d.head = head;
    r.delivered(msg({ id: "m1", toSession: "s2" }));
    await Promise.resolve();
    expect(receipts).toHaveLength(1);
  });

  it("does not send delivery receipts for sessions it did not resume", async () => {
    const { r, receipts } = setup();
    r.delivered(msg());
    await Promise.resolve();
    expect(receipts).toEqual([]);
  });

  it("releases the slot when the terminal was already open", async () => {
    const { r, d, release } = setup();
    d.open = vi.fn(async (h: Session): Promise<Opened> => ({ ok: true, termId: h.id, alreadyOpen: true }));
    await expect(r.request("s1", "mail")).resolves.toEqual({ state: "running" });
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("resumes after a restart in order and stops at the first memory refusal", async () => {
    const heads = ["a", "b", "c"].map((id) => session({ id }));
    let n = 0;
    const admit = vi.fn(async () => (++n <= 1 ? { ok: true as const, release: () => undefined } : { ok: false as const, error: "no memory" }));
    const { r, d } = setup({ admit, head: (id) => heads.find((h) => h.id === id) ?? null });
    const done = await r.resumeAll(heads);
    expect(done).toEqual({ resumed: ["a"], waitingMemory: ["b", "c"] });
    expect(admit).toHaveBeenCalledTimes(2);
    expect(d.open).toHaveBeenCalledTimes(1);
  });
});

describe("Resumer after a terminal host crash (BTL-300)", () => {
  it("reopens a ticket session the user opened, which a restart leaves closed", async () => {
    const mine = session({ spawnedBy: null });
    const { r, d } = setup({ head: () => mine });
    await expect(r.resumeAll([mine])).resolves.toEqual({ resumed: [], waitingMemory: [] });
    expect(d.open).not.toHaveBeenCalled();
    await expect(r.resumeAll([mine], "hostCrash")).resolves.toEqual({ resumed: ["s1"], waitingMemory: [] });
    expect(d.open).toHaveBeenCalledTimes(1);
  });
  it("checks the crash rule again after queueing (cost breaker in index.ts)", async () => {
    const mine = session({ spawnedBy: null });
    let paused = false;
    const admit = vi.fn(async () => {
      paused = true;
      return { ok: true as const, release: () => undefined };
    });
    const { r, d } = setup({ head: () => mine, admit, crashResumable: (h) => !paused && crashResumable(h) });
    await expect(r.request("s1", "hostCrash")).resolves.toEqual({ state: "not_managed" });
    expect(d.open).not.toHaveBeenCalled();
  });
  it("does not reopen what the user ended", async () => {
    const mine = session({ spawnedBy: null, userEndedAt: 5 });
    const { r, d } = setup({ head: () => mine });
    await expect(r.request("s1", "hostCrash")).resolves.toEqual({ state: "ended_by_user" });
    expect(d.open).not.toHaveBeenCalled();
  });
});

describe("Resumer with the shared wake queue (BTL-290)", () => {
  it("holds the slot until the session started, so a second resume waits for it", async () => {
    let first!: () => void;
    // 时间不往前走：s1 一直在等 SessionStart，直到 first()。
    const { r, d, heads, started, running } = setup({ sleep: () => new Promise((x) => setTimeout(x, 1)) });
    heads.set("s2", session({ id: "s2" }));
    const queue = new WakeQueue({ admit: async () => ({ ok: true, release: () => {}, capacity: CAP }), describe: () => "", now: () => 0, log: () => {}, max: () => 1 });
    d.admit = (what, headId) => queue.acquire(headId, what);
    d.open = vi.fn(async (h: Session): Promise<Opened> => {
      running.add(h.id);
      if (h.id === "s1") first = () => void started.add("s1");
      else started.add(h.id);
      return { ok: true, termId: h.id, alreadyOpen: false };
    });
    await expect(r.request("s1", "mail")).resolves.toEqual({ state: "resuming" });
    const second = r.request("s2", "mail");
    await new Promise((x) => setImmediate(x));
    expect(d.open).toHaveBeenCalledTimes(1);
    expect(r.status("s2")).toBe("resuming");
    first();
    await expect(second).resolves.toEqual({ state: "resuming" });
    expect(d.open).toHaveBeenCalledTimes(2);
    await r.idle();
  });

  it("does not open one that got opened while it waited for its turn, and hands the memory back", async () => {
    const release = vi.fn();
    const done = vi.fn();
    let go!: () => void;
    const { r, d, running } = setup();
    d.admit = () => new Promise((x) => (go = () => x({ ok: true, release, done })));
    const p = r.request("s1", "mail");
    await new Promise((x) => setImmediate(x));
    running.add("s1");
    go();
    await expect(p).resolves.toEqual({ state: "running" });
    expect(d.open).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
    expect(done).toHaveBeenCalledTimes(1);
  });

  it("one taken out of the line (the user opened it) is not a memory refusal, and the restart resume goes on with the rest", async () => {
    const { r, d, heads, running } = setup();
    heads.set("s2", session({ id: "s2" }));
    d.admit = vi.fn(async (_w: string, headId: string) => {
      if (headId === "s1") {
        running.add("s1");
        return { ok: false as const, reason: "cancelled", error: "cancelled" };
      }
      return { ok: true as const, release: vi.fn() };
    });
    await expect(r.resumeAll([heads.get("s1")!, heads.get("s2")!])).resolves.toEqual({ resumed: ["s2"], waitingMemory: [] });
    expect(r.status("s1")).not.toBe("waiting_memory");
    await r.idle();
  });

  it("looks again at everything after waiting its turn: hidden, ended by the user, or a newer segment is not resumed", async () => {
    for (const change of [
      (h: Session) => ({ ...h, dismissed: true }),
      (h: Session) => ({ ...h, userEndedAt: 5 }),
    ]) {
      const release = vi.fn();
      let go!: () => void;
      const { r, d, heads } = setup();
      d.admit = () => new Promise((x) => (go = () => x({ ok: true, release })));
      const p = r.request("s1", "mail");
      await new Promise((x) => setImmediate(x));
      heads.set("s1", change(heads.get("s1")!));
      go();
      expect((await p).state).not.toBe("resuming");
      expect(d.open).not.toHaveBeenCalled();
      expect(release).toHaveBeenCalledTimes(1);
    }
    // 等的时候链往后接了一段：不 --resume 旧的那段。
    const release = vi.fn();
    let go!: () => void;
    const { r, d, heads } = setup();
    d.head = (id) => heads.get(id === "s1" && heads.has("s1b") ? "s1b" : id) ?? null;
    d.admit = () => new Promise((x) => (go = () => x({ ok: true, release })));
    const p = r.request("s1", "mail");
    await new Promise((x) => setImmediate(x));
    heads.set("s1b", session({ id: "s1b" }));
    go();
    expect((await p).state).not.toBe("resuming");
    expect(d.open).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("frees the slot when the open fails or claude exits before starting", async () => {
    const done = vi.fn();
    const { r, d } = setup();
    d.admit = vi.fn(async () => ({ ok: true as const, release: vi.fn(), done }));
    d.open = vi.fn(async (): Promise<Opened> => ({ ok: false, reason: "ticket_busy" }));
    await r.request("s1", "mail");
    expect(done).toHaveBeenCalledTimes(1);
  });
});

describe("controllerMailSince (BTL-279)", () => {
  const m = (over: Partial<SessionMessage>) => msg({ kind: "shipherd", fromSession: "bt", toSession: "ec", queuedAt: 10, ...over });
  const headOf = (id: string) => (id === "ec-old" ? "ec" : id);
  const controls = (from: string | null, head: string) => from === "bt" && head === "ec";

  it("takes the latest instruction from its own controller, following the chain to the head", () => {
    expect(controllerMailSince([m({ queuedAt: 10 }), m({ toSession: "ec-old", queuedAt: 30 }), m({ kind: "instruction", queuedAt: 20 })], "ec", headOf, controls)).toBe(30);
  });

  it("ignores other kinds, other heads and senders that are not its controller", () => {
    expect(controllerMailSince([m({ kind: "reply" as SessionMessage["kind"] }), m({ toSession: "other" }), m({ fromSession: "x" }), m({ fromSession: null })], "ec", headOf, controls)).toBeNull();
  });

  it("a send made in the patrol turn does not count, so it does not reopen what the user closed (review suggestion 3)", () => {
    expect(controllerMailSince([m({ queuedAt: 50, meta: { auto: "patrol" } })], "ec", headOf, controls)).toBeNull();
    expect(controllerMailSince([m({ queuedAt: 10 }), m({ queuedAt: 50, meta: { auto: "patrol", answers: 3 } })], "ec", headOf, controls)).toBe(10);
    // 别的 meta 照常算。
    expect(controllerMailSince([m({ queuedAt: 40, meta: { answers: 3 } })], "ec", headOf, controls)).toBe(40);
  });

  it("with the Resumer: a patrol send after the user closed the epic coordinator leaves it ended_by_user; an explicit send after that reopens it", async () => {
    const queued = [m({ toSession: "s1", queuedAt: 1_000_100, meta: { auto: "patrol" } })];
    const { r, d, heads } = setup({ controllerMailSince: (h) => controllerMailSince(queued, h, (id) => id, (from) => from === "bt") });
    heads.set("s1", session({ ticketKey: null, coordinator: true, featureId: 7, spawnedBy: null, userEndedAt: 1_000_000 }));
    await expect(r.request("s1", "mail")).resolves.toEqual({ state: "ended_by_user" });
    expect(d.admit).not.toHaveBeenCalled();
    queued.push(m({ toSession: "s1", queuedAt: 1_000_200 }));
    await expect(r.request("s1", "mail")).resolves.toEqual({ state: "resuming" });
    expect(d.open).toHaveBeenCalledTimes(1);
  });
});

describe("wakeStateFor (list_sessions wake, BTL-279 fourth review)", () => {
  /** 记下 status 被问时 asController 是什么；用户点 × 关掉的：总控发的会打开，别的不打开。 */
  const deps = (o: { hibernated?: boolean; controls?: boolean; patrolling?: string[]; resumer?: boolean } = {}) => {
    const asked: { id: string; asController: boolean }[] = [];
    const patrolled: string[] = [];
    return {
      asked, patrolled,
      d: {
        hibernated: () => o.hibernated ?? false,
        controls: (caller: string | null) => (o.controls ?? true) && caller !== null,
        patrolling: (c: string) => (patrolled.push(c), (o.patrolling ?? []).includes(c)),
        status: o.resumer === false ? null : (id: string, x: { asController: boolean }): WakeState => (asked.push({ id, ...x }), x.asController ? "resumes" : "ended_by_user"),
      },
    };
  };

  it("asks as the controller when the caller controls it and is not on its patrol turn", () => {
    const x = deps();
    expect(wakeStateFor("epic", "bt", x.d)).toBe("resumes");
    expect(x.asked).toEqual([{ id: "epic", asController: true }]);
    expect(x.patrolled).toEqual(["bt"]);
  });

  it("a caller on its patrol turn is not asked as the controller: the epic coordinator the user closed stays closed", () => {
    const x = deps({ patrolling: ["bt"] });
    expect(wakeStateFor("epic", "bt", x.d)).toBe("ended_by_user");
    expect(x.asked).toEqual([{ id: "epic", asController: false }]);
    // 别的调用方在巡检不影响这一个。
    expect(wakeStateFor("epic", "other", deps({ patrolling: ["bt"] }).d)).toBe("resumes");
  });

  it("a caller that does not control it, or no caller, is not asked as the controller", () => {
    const x = deps({ controls: false });
    expect(wakeStateFor("epic", "bt", x.d)).toBe("ended_by_user");
    const y = deps();
    expect(wakeStateFor("epic", null, y.d)).toBe("ended_by_user");
    expect(y.asked).toEqual([{ id: "epic", asController: false }]);
    expect(y.patrolled).toEqual([]);
  });

  it("hibernated wins over everything; no resumer means not_managed", () => {
    const x = deps({ hibernated: true });
    expect(wakeStateFor("epic", "bt", x.d)).toBe("hibernated");
    expect(x.asked).toEqual([]);
    expect(wakeStateFor("epic", "bt", deps({ resumer: false }).d)).toBe("not_managed");
    expect(wakeStateFor("epic", "bt", deps({ resumer: false, hibernated: true }).d)).toBe("hibernated");
  });
});

// 总控复核 3：休眠着的这次叫醒的去向，换成 send_message 回的 ResumeStart。
describe("resumeStartOfWake", () => {
  it("maps waking, queued, held (with the reason) and failed", () => {
    expect(resumeStartOfWake({ state: "waking" })).toEqual({ state: "hibernated" });
    expect(resumeStartOfWake({ state: "queued" })).toEqual({ state: "wake_queued" });
    expect(resumeStartOfWake({ state: "not_hibernated" })).toEqual({ state: "running" });
    expect(resumeStartOfWake({ state: "held", hold: "pressure_recent" })).toEqual({ state: "wake_held", error: "它刚因为内存紧张休眠，普通消息先不叫醒它" });
    expect(resumeStartOfWake({ state: "held", hold: "memory", error: "only 1 GB free" })).toEqual({ state: "wake_held", error: "内存不够再开一个 session: only 1 GB free" });
    expect(resumeStartOfWake({ state: "held", hold: null })).toMatchObject({ state: "wake_held" });
    expect(resumeStartOfWake({ state: "failed", error: "boom" })).toEqual({ state: "resume_failed", error: "boom" });
  });
});
