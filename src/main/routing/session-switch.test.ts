import { describe, expect, it } from "vitest";
import type { Session } from "../../shared/types";
import { SessionModelSwitcher, SESSION_LIMIT_TTL_MS, type SessionSwitchDeps } from "./session-switch";

/** 只用到 id 和 model。 */
const session = (): Session => ({ id: "s1", model: "H1", ticketKey: "T-1" }) as unknown as Session;

function setup(over: Partial<SessionSwitchDeps> = {}) {
  let row: Session = { ...session(), model: "H1" };
  const open = new Set(["s1"]);
  const calls: string[] = [];
  let now = 1_000;
  const sw = new SessionModelSwitcher({
    head: (id) => (id === row.id ? row : null),
    setModel: (_id, m) => {
      calls.push(`set ${m}`);
      row = { ...row, model: m };
    },
    termIdOf: (id) => (open.has(id) ? id : null),
    kill: (t) => {
      calls.push(`kill ${t}`);
      open.delete(t);
    },
    running: (t) => open.has(t),
    reopen: async (h) => {
      calls.push(`reopen ${h.id} ${h.model}`);
      open.add(h.id);
      return { ok: true, termId: h.id, alreadyOpen: false };
    },
    nextModel: (m) => (m === "H1" ? "M1" : null),
    autoSwitch: () => false,
    now: () => now,
    sleep: async () => undefined,
    onSwitched: (id, from, to) => calls.push(`switched ${id} ${from} ${to}`),
    continueWork: (t, from, to) => calls.push(`continue ${t} ${from}>${to}`),
    ...over,
  });
  return { sw, calls, row: () => row, tick: (ms: number) => void (now += ms) };
}

describe("SessionModelSwitcher", () => {
  it("a failed reopen puts the stored model back", async () => {
    const { sw, calls, row } = setup({ reopen: async () => ({ ok: false, reason: "no_repo" as const }) });
    sw.noteLimit("s1", { kind: "usage_limit", resetsAt: null, message: "limit reached" }, 1_000);
    expect(await sw.switch("s1")).toMatchObject({ ok: false, reason: "open_failed" });
    expect(calls).toEqual(["kill s1", "set M1", "set H1"]);
    expect(row().model).toBe("H1");
    expect(sw.views()).toHaveLength(1);
  });

  it("shows the limit on the row with the next model, then switches with --resume on it", async () => {
    const { sw, calls, row, tick } = setup();
    sw.noteLimit("s1", { kind: "usage_limit", resetsAt: null, message: "limit reached" }, 1_000);
    expect(sw.views()).toEqual([expect.objectContaining({ sessionId: "s1", model: "H1", next: "M1", switching: false })]);
    expect(calls).toEqual([]);
    expect(await sw.switch("s1")).toEqual({ ok: true, model: "M1", termId: "s1" });
    expect(calls).toEqual(["kill s1", "set M1", "reopen s1 M1", "switched s1 H1 M1", "continue s1 H1>M1"]);
    expect(row().model).toBe("M1");
    // 换完在 session 行上留一条记录，不再有撞限提示。
    expect(sw.views()).toEqual([expect.objectContaining({ sessionId: "s1", model: "H1", switched: { to: "M1", at: 1_000 } })]);
    // 恢复后又读到换之前那条报错：不算 M1 撞限。之后的新报错照常提示。
    expect(sw.staleHit("s1", 1_000)).toBe(true);
    sw.noteLimit("s1", { kind: "usage_limit", resetsAt: null, message: "limit reached" }, 1_000);
    expect(sw.views().filter((v) => !v.switched)).toEqual([]);
    tick(5_000);
    sw.noteLimit("s1", { kind: "rate_limit", resetsAt: null, message: "again" }, 6_000);
    expect(sw.views()).toEqual([expect.objectContaining({ model: "M1", kind: "rate_limit" })]);
  });

  const opusLimit = { kind: "usage_limit" as const, resetsAt: null, message: "You've hit your Opus limit" };
  it("after a switch, a failure naming no model belongs to the new one, not the transcript's last reply", async () => {
    const { sw } = setup();
    expect(sw.hitModel("s1", "model unavailable", "claude-opus-5-6")).toBe("claude-opus-5-6");
    await sw.switch("s1", "sonnet");
    expect(sw.hitModel("s1", "model unavailable", "claude-opus-5-6")).toBe("sonnet");
    expect(sw.hitModel("s1", opusLimit.message, "claude-opus-5-6")).toBe("opus");
  });

  it("a cost downgrade does not claim a usage limit or start work", async () => {
    const { sw, calls } = setup();
    expect(await sw.switch("s1", "M1", undefined, "cost")).toMatchObject({ ok: true });
    expect(calls).toEqual(["kill s1", "set M1", "reopen s1 M1", "switched s1 H1 M1"]);
    expect(sw.views()).toEqual([]);
  });

  it("only a model the user named counts as the user's pick", async () => {
    const picks: boolean[] = [];
    const setModel = (_id: string, _m: string | null, byUser: boolean) => void picks.push(byUser);
    await setup({ setModel }).sw.switch("s1", "M1");
    await setup({ setModel }).sw.switch("s1");
    await setup({ setModel }).sw.switch("s1", "M1", undefined, "cost");
    await setup({ setModel, autoSwitch: () => true }).sw.noteLimit("s1", opusLimit, 1_000);
    expect(picks).toEqual([true, false, false, false]);
  });

  it("marks the model named in the message, not the stored one", async () => {
    const { sw } = setup();
    expect(await sw.noteLimit("s1", opusLimit, 1_000, "claude-sonnet-5-6")).toMatchObject({ kind: "blocked", model: "opus" });
  });

  it("a limit that names no model steps down only once", async () => {
    const { sw, tick } = setup({ autoSwitch: () => true, nextModel: (m) => (m === "H1" ? "M1" : "L1") });
    const credits = { kind: "usage_limit" as const, resetsAt: null, message: "You're out of usage credits." };
    expect(await sw.noteLimit("s1", credits, 1_000)).toMatchObject({ kind: "switched", to: "M1" });
    tick(5_000);
    expect(await sw.noteLimit("s1", credits, 6_000)).toMatchObject({ kind: "blocked", model: "M1" });
  });

  const weekly = { kind: "usage_limit" as const, resetsAt: null, message: "You've hit your weekly limit" };

  it("a model limit switches right away, then tells the session to carry on", async () => {
    const { sw, calls } = setup({ autoSwitch: () => true });
    expect(await sw.noteLimit("s1", opusLimit, 1_000)).toEqual({ kind: "switched", from: "H1", to: "M1" });
    expect(calls).toEqual(["kill s1", "set M1", "reopen s1 M1", "switched s1 H1 M1", "continue s1 H1>M1"]);
  });

  it("the whole account is limited: switching would not help, so it is blocked", async () => {
    const { sw, calls } = setup({ autoSwitch: () => true });
    expect(await sw.noteLimit("s1", weekly, 1_000)).toEqual({ kind: "blocked", model: "H1", scope: "account" });
    expect(calls).toEqual([]);
  });

  it("a transient rate limit or overload never switches models", async () => {
    const { sw, calls } = setup({ autoSwitch: () => true });
    expect(await sw.noteLimit("s1", { kind: "rate_limit", resetsAt: null, message: "x" }, 1_000)).toEqual({ kind: "ignored" });
    expect(await sw.noteLimit("s1", { kind: "overloaded", resetsAt: null, message: "x" }, 1_000)).toEqual({ kind: "ignored" });
    expect(calls).toEqual([]);
  });

  it("no stored model: the transcript's model decides the next one", async () => {
    const asked: (string | null)[] = [];
    const { sw } = setup({ autoSwitch: () => true, nextModel: (m) => (asked.push(m), "M1") });
    const row = { id: "s1", model: null } as unknown as Session;
    const b = setup({ head: () => row, autoSwitch: () => true, nextModel: (m) => (asked.push(m), "sonnet") });
    expect(await b.sw.noteLimit("s1", opusLimit, 1_000, "claude-opus-5-6")).toEqual({ kind: "switched", from: "claude-opus-5-6", to: "sonnet" });
    expect(asked[0]).toBe("claude-opus-5-6");
    expect(await sw.noteLimit("missing", opusLimit, 1_000)).toEqual({ kind: "ignored" });
  });

  it("nothing left to switch to, auto-switch off, or the reopen fails: blocked", async () => {
    const blocked = { kind: "blocked", model: "H1", scope: "model" };
    expect(await setup({ autoSwitch: () => true, nextModel: () => null }).sw.noteLimit("s1", opusLimit, 1_000)).toEqual(blocked);
    expect(await setup().sw.noteLimit("s1", opusLimit, 1_000)).toEqual(blocked);
    expect(await setup({ autoSwitch: () => true, reopen: async () => ({ ok: false, reason: "no_repo" as const }) }).sw.noteLimit("s1", opusLimit, 1_000)).toEqual(blocked);
  });

  it("keeps a record of each switch for a day, until dismissed", async () => {
    const a = setup();
    await a.sw.switch("s1");
    expect(a.sw.switches()).toEqual([{ sessionId: "s1", from: "H1", to: "M1", at: 1_000 }]);
    a.tick(24 * 3_600_000);
    expect(a.sw.switches()).toEqual([]);
    const b = setup();
    await b.sw.switch("s1");
    b.sw.dismiss("s1");
    expect([b.sw.switches(), b.sw.views()]).toEqual([[], []]);
  });

  it("no next model, a terminal that will not exit, an expired hint", async () => {
    const a = setup({ nextModel: () => null });
    expect(await a.sw.switch("s1")).toEqual({ ok: false, reason: "no_next" });
    let clock = 0;
    const b = setup({ kill: () => undefined, now: () => (clock += 5_000) });
    expect(await b.sw.switch("s1")).toEqual({ ok: false, reason: "still_running" });
    expect(b.row().model).toBe("H1");
    const c = setup();
    c.sw.noteLimit("s1", { kind: "usage_limit", resetsAt: null, message: "x" }, 1_000);
    c.tick(SESSION_LIMIT_TTL_MS);
    expect(c.sw.views()).toEqual([]);
  });
});
