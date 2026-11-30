import { describe, expect, it } from "vitest";
import type { Admission } from "./memory-admission";
import { MAX_AUTO_WAKES, WAKE_MEMORY_HOLD_MS, WakeQueue, type WakeGrant } from "./wake-queue";

const cap = { availableMb: 0, reserveMb: 0, sessionMb: 0, estimate: "setting" as const, pending: 0, canStart: 0, running: 0, maxRunning: null, pressure: null, source: null };
const flush = () => new Promise((r) => setImmediate(r));

/** 内存只够 room 个：之后的 admit 都拒（memory）。released 记下还回去的。 */
function setup(o: { room?: number; max?: number; pressured?: () => string | null } = {}) {
  let now = 1_000_000;
  let room = o.room ?? 99;
  const asked: string[] = [];
  const released: string[] = [];
  const logs: string[] = [];
  const q = new WakeQueue({
    admit: async (what): Promise<Admission> => {
      asked.push(what);
      if (room <= 0) return { ok: false, reason: "memory", capacity: cap };
      room--;
      return { ok: true, capacity: cap, release: () => void released.push(what) };
    },
    describe: (a) => `refused: ${a.reason}`,
    now: () => now,
    log: (m) => void logs.push(m),
    ...(o.max !== undefined && { max: () => o.max! }),
    ...(o.pressured && { pressured: o.pressured }),
  });
  return { q, asked, released, logs, advance: (ms: number) => (now += ms), setRoom: (n: number) => (room = n) };
}

describe("WakeQueue (BTL-290)", () => {
  it("lets at most MAX_AUTO_WAKES start at once; the next one starts when one is done", async () => {
    const t = setup();
    expect(MAX_AUTO_WAKES).toBe(2);
    const got: Record<string, WakeGrant> = {};
    const all = ["a", "b", "c", "d"].map((h) => t.q.acquire(h, `wake ${h}`).then((g) => {
      if (g.ok) got[h] = g;
      return g;
    }));
    await flush();
    expect(Object.keys(got)).toEqual(["a", "b"]);
    expect(t.q.isQueued("c")).toBe(true);
    expect(t.q.isQueued("d")).toBe(true);
    expect(t.logs.some((l) => l.includes("wake c waits for a free slot"))).toBe(true);
    got.a.done();
    await flush();
    expect(Object.keys(got)).toEqual(["a", "b", "c"]);
    // done 调两次只放一次：d 还得等 b 或 c。
    got.a.done();
    await flush();
    expect(Object.keys(got)).toEqual(["a", "b", "c"]);
    got.b.done();
    await flush();
    expect(Object.keys(got)).toEqual(["a", "b", "c", "d"]);
    await Promise.all(all);
  });

  it("asks memory for each one when its turn comes; a refusal refuses the ones waiting behind it and holds later asks for a minute", async () => {
    const t = setup({ room: 1, max: 1 });
    const a = t.q.acquire("a", "wake a");
    const b = t.q.acquire("b", "wake b");
    const c = t.q.acquire("c", "wake c");
    const ga = await a;
    expect(ga.ok).toBe(true);
    expect(t.asked).toEqual(["wake a"]);
    if (ga.ok) ga.done();
    const [gb, gc] = await Promise.all([b, c]);
    expect(gb).toEqual({ ok: false, reason: "memory", error: "refused: memory" });
    // c 没再问一次内存：同样不够。
    expect(gc).toMatchObject({ ok: false, reason: "memory" });
    expect(t.asked).toEqual(["wake a", "wake b"]);
    expect(t.logs.some((l) => /wake b not started: refused: memory; its messages stay in the mailbox/.test(l))).toBe(true);
    expect(t.q.hold()).toMatchObject({ reason: "memory" });
    // 一分钟之内不再问。
    t.setRoom(5);
    expect(await t.q.acquire("d", "wake d")).toMatchObject({ ok: false, reason: "memory" });
    expect(t.asked).toHaveLength(2);
    t.advance(WAKE_MEMORY_HOLD_MS);
    expect((await t.q.acquire("d", "wake d")).ok).toBe(true);
    expect(t.q.hold()).toBeNull();
  });

  it("release hands the memory back (the open failed); cancel takes one out of the line", async () => {
    const t = setup({ max: 1 });
    const ga = await t.q.acquire("a", "wake a");
    const b = t.q.acquire("b", "wake b");
    await flush();
    expect(t.q.cancel("b")).toBe(true);
    expect(await b).toMatchObject({ ok: false, reason: "cancelled" });
    expect(t.q.cancel("b")).toBe(false);
    if (ga.ok) {
      ga.release();
      ga.done();
    }
    expect(t.released).toEqual(["wake a"]);
    expect(t.asked).toEqual(["wake a"]);
  });

  it("the same head asking twice while waiting shares one place in the line", async () => {
    const t = setup({ max: 1 });
    const ga = await t.q.acquire("a", "wake a");
    const b1 = t.q.acquire("b", "wake b");
    const b2 = t.q.acquire("b", "wake b");
    expect(b1).toBe(b2);
    expect(t.q.waitingHeads()).toEqual(["b"]);
    if (ga.ok) ga.done();
    expect((await b1).ok).toBe(true);
  });

  it("after stop nothing starts; the waiting ones are told so", async () => {
    const t = setup({ max: 1 });
    await t.q.acquire("a", "wake a");
    const b = t.q.acquire("b", "wake b");
    t.q.stop();
    expect(await b).toMatchObject({ ok: false, reason: "stopped" });
    expect(await t.q.acquire("c", "wake c")).toMatchObject({ ok: false, reason: "stopped" });
  });

  it("while memory is under the pressure line nothing starts, without asking memory; the ones already waiting are refused when their turn comes", async () => {
    let pressure: string | null = null;
    const t = setup({ max: 1, pressured: () => pressure });
    const ga = await t.q.acquire("a", "wake a");
    const b = t.q.acquire("b", "wake b");
    pressure = "under the line";
    expect(await t.q.acquire("c", "wake c")).toEqual({ ok: false, reason: "pressure", error: "under the line" });
    if (ga.ok) ga.done();
    expect(await b).toMatchObject({ ok: false, reason: "pressure" });
    expect(t.asked).toEqual(["wake a"]);
    pressure = null;
    expect((await t.q.acquire("c", "wake c")).ok).toBe(true);
  });

  // 总控复核 1：急的（用户的回答、总控直接的指示）照样占名额，但不因为内存被拒：不问内存，打开时记一笔（note）。
  it("an urgent one takes a slot but is never refused for memory: it skips the hold, the pressure line and the memory question", async () => {
    let pressure: string | null = null;
    const t = setup({ room: 0, max: 1, pressured: () => pressure });
    expect(await t.q.acquire("a", "wake a")).toMatchObject({ ok: false, reason: "memory" });
    expect(t.q.hold()).toMatchObject({ reason: "memory" });
    pressure = "under the line";
    const g = await t.q.acquire("u", "wake u", { urgent: true });
    expect(g).toMatchObject({ ok: true, admitted: false });
    expect(t.asked).toEqual(["wake a"]);
    // 名额照样占着：下一个急的等它起来。
    const g2 = t.q.acquire("v", "wake v", { urgent: true });
    await flush();
    expect(t.q.isQueued("v")).toBe(true);
    if (g.ok) {
      g.release();
      g.done();
    }
    expect(await g2).toMatchObject({ ok: true, admitted: false });
    expect(t.released).toEqual([]);
  });

  it("an urgent one goes ahead of the ordinary ones waiting; an ordinary one already waiting is made urgent when urgent mail comes", async () => {
    const t = setup({ max: 1 });
    const ga = await t.q.acquire("a", "wake a");
    const b = t.q.acquire("b", "wake b");
    const c = t.q.acquire("c", "wake c");
    const u = t.q.acquire("u", "wake u", { urgent: true });
    expect(t.q.waitingHeads()).toEqual(["u", "b", "c"]);
    expect(t.q.acquire("c", "wake c", { urgent: true })).toBe(c);
    expect(t.q.waitingHeads()).toEqual(["u", "c", "b"]);
    expect(t.q.urge("b")).toBe(true);
    expect(t.q.urge("zz")).toBe(false);
    expect(t.q.waitingHeads()).toEqual(["u", "c", "b"]);
    t.setRoom(0);
    if (ga.ok) ga.done();
    const gu = await u;
    expect(gu).toMatchObject({ ok: true, admitted: false });
    if (gu.ok) gu.done();
    const gc = await c;
    expect(gc).toMatchObject({ ok: true, admitted: false });
    if (gc.ok) gc.done();
    expect(await b).toMatchObject({ ok: true, admitted: false });
    expect(t.asked).toEqual(["wake a"]);
  });

  it("an ordinary one that is admitted says so", async () => {
    const t = setup();
    expect(await t.q.acquire("a", "wake a")).toMatchObject({ ok: true, admitted: true });
  });
});
