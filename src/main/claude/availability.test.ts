import { describe, expect, it } from "vitest";
import { memDb } from "../test-utils";
import { AvailabilityRepo } from "../db/availability-repo";
import { BACKOFF_MINUTES, ClaudeAvailability, HIT_DEDUPE_MS, RESUME_SLACK_MS } from "./availability";

const MIN = 60_000;
const T0 = 1_000_000_000;

function setup(db = memDb(), t0 = T0) {
  const clock = { t: t0 };
  const timers: { fn: () => void; ms: number; live: boolean }[] = [];
  const repo = new AvailabilityRepo(db);
  let saves = 0;
  const save = repo.save.bind(repo);
  repo.save = (s, n) => { saves += 1; save(s, n); };
  let changes = 0;
  const make = () =>
    new ClaudeAvailability({
      repo, now: () => clock.t, onChange: () => { changes += 1; },
      setTimer: (fn, ms) => { const t = { fn: () => { t.live = false; fn(); }, ms, live: true }; timers.push(t); return t; },
      clearTimer: (t) => { (t as { live: boolean }).live = false; },
    });
  const a = make();
  const live = () => timers.filter((t) => t.live);
  return { a, make, db, clock, timers, live, saves: () => saves, changes: () => changes };
}
const usage = (over: Record<string, unknown> = {}) =>
  ({ kind: "usage_limit" as const, resetsAt: null, message: "limit", source: "headless" as const, job: "judge", sessionId: null, ...over });

describe("ClaudeAvailability", () => {
  it("a usage limit with a reset is limited until reset plus 60s", () => {
    const s = setup();
    s.a.report(usage({ resetsAt: T0 + 30 * MIN }));
    const v = s.a.view();
    expect(v.state).toBe("limited");
    expect(v.retryAt).toBe(T0 + 30 * MIN + RESUME_SLACK_MS);
    expect(s.live()[0]!.ms).toBe(30 * MIN + RESUME_SLACK_MS);
  });

  it("without a reset the backoff runs 10, 20, 40, 80, 120, 120 minutes", () => {
    const s = setup();
    const got: number[] = [];
    for (let i = 0; i < 6; i++) {
      s.a.report(usage());
      got.push((s.a.view().retryAt! - s.clock.t) / MIN);
      s.clock.t += 2 * HIT_DEDUPE_MS;
    }
    expect(got).toEqual([10, 20, 40, 80, 120, 120]);
    expect(BACKOFF_MINUTES).toEqual([10, 20, 40, 80, 120]);
  });

  it("two hits within 60s advance the backoff once", () => {
    const s = setup();
    s.a.report(usage());
    s.clock.t += 10_000;
    s.a.report(usage());
    expect((s.a.view().retryAt! - T0) / MIN).toBe(10);
    s.clock.t += 2 * HIT_DEDUPE_MS;
    s.a.report(usage());
    expect((s.a.view().retryAt! - s.clock.t) / MIN).toBe(20);
  });

  it("a session usage limit counts; a past reset falls back to backoff", () => {
    const s = setup();
    s.a.report(usage({ source: "session", job: null, sessionId: "s1", resetsAt: T0 - 5 * MIN }));
    expect(s.a.view().retryAt).toBe(T0 + 10 * MIN);
    expect(s.a.view().current?.sessionId).toBe("s1");
  });

  it("model_unavailable only records lastHit", () => {
    const s = setup();
    s.a.report(usage({ kind: "model_unavailable", job: "stuck judge" }));
    expect(s.a.view()).toMatchObject({ state: "ok", current: null, retryAt: null });
    expect(s.a.view().lastHit?.job).toBe("stuck judge");
  });

  it("the timer clears the limit and emits", () => {
    const s = setup();
    s.a.report(usage());
    const before = s.changes();
    s.clock.t += 10 * MIN;
    s.live()[0]!.fn();
    expect(s.a.view()).toMatchObject({ state: "ok", current: null, retryAt: null });
    expect(s.a.view().lastHit).not.toBeNull();
    expect(s.changes()).toBe(before + 1);
    expect(s.live()).toHaveLength(0);
  });

  it("noteSuccess clears a limit and resets the backoff", () => {
    const s = setup();
    s.a.report(usage());
    s.clock.t += 2 * HIT_DEDUPE_MS;
    s.a.report(usage());
    s.a.noteSuccess(s.clock.t);
    expect(s.a.view()).toMatchObject({ state: "ok", current: null, retryAt: null });
    expect(s.live()).toHaveLength(0);
    s.clock.t += 2 * HIT_DEDUPE_MS;
    s.a.report(usage());
    expect((s.a.view().retryAt! - s.clock.t) / MIN).toBe(10);
  });

  it("a success does not clear a limit whose reset time is still ahead; after it, it does", () => {
    const s = setup();
    s.a.report(usage({ resetsAt: T0 + 30 * MIN }));
    const before = s.a.view();
    const [saves, changes] = [s.saves(), s.changes()];
    s.clock.t += MIN;
    s.a.noteSuccess(s.clock.t);
    expect(s.a.view()).toEqual(before);
    expect([s.saves(), s.changes()]).toEqual([saves, changes]);
    // 到了重置时间、还在 60 秒的余量里：仍然不清。
    s.clock.t = T0 + 30 * MIN + 1;
    s.a.noteSuccess(s.clock.t);
    expect(s.a.view()).toEqual(before);
    // 过了 retryAt：清。
    s.clock.t = before.retryAt! + 1;
    s.a.noteSuccess(s.clock.t);
    expect(s.a.view()).toMatchObject({ state: "ok", current: null, retryAt: null });
  });

  it("a success clears a limit that has no reset time", () => {
    const s = setup();
    s.a.report(usage());
    s.clock.t += MIN;
    s.a.noteSuccess(s.clock.t);
    expect(s.a.view()).toMatchObject({ state: "ok", current: null, retryAt: null });
  });

  it("a success from a run that started before the hit changes nothing; one that started after clears the limit", () => {
    const s = setup(memDb(), 100);
    s.a.report(usage());
    const before = s.a.view();
    const [saves, changes] = [s.saves(), s.changes()];
    s.a.noteSuccess(50);
    expect(s.a.view()).toEqual(before);
    expect([s.saves(), s.changes()]).toEqual([saves, changes]);
    s.a.noteSuccess(150);
    expect(s.a.view()).toMatchObject({ state: "ok", current: null, retryAt: null });
  });

  it("noteSuccess with nothing to clear does not save or emit", () => {
    const s = setup();
    const [saves, changes] = [s.saves(), s.changes()];
    s.a.noteSuccess(T0);
    expect([s.saves(), s.changes()]).toEqual([saves, changes]);
  });

  it("an expired persisted limit is cleared at construction", () => {
    const s = setup();
    s.a.report(usage());
    s.clock.t += 11 * MIN;
    const b = s.make();
    expect(b.view()).toMatchObject({ state: "ok", current: null, retryAt: null });
    expect(new AvailabilityRepo(s.db).load()?.retryAt).toBeNull();
  });

  it("an unexpired persisted limit resumes on its timer", () => {
    const s = setup();
    s.a.report(usage());
    s.clock.t += 4 * MIN;
    const b = s.make();
    expect(b.view().state).toBe("limited");
    const t = s.live().at(-1)!;
    expect(t.ms).toBe(6 * MIN);
    s.clock.t += 6 * MIN;
    t.fn();
    expect(b.view().state).toBe("ok");
  });

  it("a throwing subscriber does not stop the others", () => {
    const s = setup();
    let seen = 0;
    s.a.subscribe(() => { throw new Error("boom"); });
    s.a.subscribe(() => { seen += 1; });
    s.a.report(usage());
    expect(seen).toBe(1);
  });

  it("dispose clears the timer", () => {
    const s = setup();
    s.a.report(usage());
    s.a.dispose();
    expect(s.live()).toHaveLength(0);
  });

  it("an old stored model-unavailable state and lessons pause are dropped", () => {
    const s = setup();
    const hit = { kind: "model_unavailable", resetsAt: null, message: "m", at: 1, source: "headless", job: "lessons", sessionId: null };
    s.db.prepare(`INSERT INTO claude_availability (id, state, updated_at) VALUES (1, ?, 1)`).run(JSON.stringify({ current: hit, lastHit: hit, retryAt: null, lessonsPause: { reason: "manual", since: 1, until: null } }));
    expect(s.make().view()).toEqual({ state: "ok", current: null, lastHit: hit, retryAt: null });
  });

  it("a partial stored row loads with nulls", () => {
    const s = setup();
    s.db.prepare(`INSERT INTO claude_availability (id, state, updated_at) VALUES (1, '{"backoffStep":99}', 1)`).run();
    const b = s.make();
    expect(b.view()).toEqual({ state: "ok", current: null, lastHit: null, retryAt: null });
  });

  it("a far-future reset clamps the timer and an early fire keeps the limit", () => {
    const s = setup();
    s.a.report(usage({ resetsAt: T0 + 40 * 86_400_000 }));
    const t = s.live()[0]!;
    expect(t.ms).toBe(2 ** 31 - 1);
    s.clock.t += t.ms;
    t.fn();
    expect(s.a.view().state).toBe("limited");
    expect(s.live()).toHaveLength(1);
  });
});
