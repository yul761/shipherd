import { describe, expect, it } from "vitest";
import { BACKSTOP_REFRESH_MS, changeWatcher, minuteRefresh } from "./change-watch";

describe("changeWatcher (BTL-275: the per-minute check that replaces the stack tick's unconditional notify)", () => {
  it("takes the baseline when created, so a notice that appears before the first check still notifies", () => {
    let value: unknown = [];
    let notified = 0;
    const check = changeWatcher(() => value, () => notified++);
    value = [{ kind: "comment_undelivered", key: "A-1" }];
    check();
    expect(notified).toBe(1);
    check();
    expect(notified).toBe(1);
  });

  it("falls back to the first check for the baseline when the read at creation fails", () => {
    let fail = true;
    let notified = 0;
    const check = changeWatcher(() => {
      if (fail) throw new Error("not ready");
      return [1];
    }, () => notified++);
    fail = false;
    check();
    expect(notified).toBe(0);
  });

  it("records a baseline first, notifies only when the value changes, and treats a failed read as no change", () => {
    let value: unknown = [{ kind: "comment_undelivered", key: "A-1" }];
    let fail = false;
    let notified = 0;
    const check = changeWatcher(() => {
      if (fail) throw new Error("boom");
      return value;
    }, () => notified++);
    check();
    check();
    expect(notified).toBe(0);
    value = [];
    check();
    expect(notified).toBe(1);
    fail = true;
    check();
    expect(notified).toBe(1);
    fail = false;
    check();
    expect(notified).toBe(1);
    value = [{ kind: "x" }];
    check();
    expect(notified).toBe(2);
  });
});

describe("minuteRefresh (BTL-275 review: what the stack tick's per-minute notify used to cover)", () => {
  // 提醒、日期的测试把兜底放长，免得每分钟的兜底盖住它们。
  function setup(backstopMs = 10 * 60_000) {
    const s = { notices: [] as unknown[], day: "2026-11-27", t: 0, sent: 0 };
    const tick = minuteRefresh({ notices: () => s.notices, day: () => s.day, now: () => s.t, notify: () => s.sent++, backstopMs });
    const minute = () => {
      s.t += 60_000;
      tick();
    };
    return { s, minute };
  }

  it("notifies once when the local date changes (today's merges roll over at midnight)", () => {
    const { s, minute } = setup();
    minute();
    expect(s.sent).toBe(0);
    s.day = "2026-11-28";
    minute();
    expect(s.sent).toBe(1);
    minute();
    expect(s.sent).toBe(1);
  });

  it("notifies once per check even when the notices and the date change together", () => {
    const { s, minute } = setup();
    s.day = "2026-11-28";
    s.notices = [{ kind: "x" }];
    minute();
    expect(s.sent).toBe(1);
  });

  it("a check that comes a little early still sends the backstop: the timer and the backstop share one period, so a skip would double it to 90 s (BTL-298 follow-up 6)", () => {
    const s = { t: 0, sent: 0 };
    const tick = minuteRefresh({ notices: () => [], day: () => "d", now: () => s.t, notify: () => s.sent++ });
    s.t += BACKSTOP_REFRESH_MS - 20;
    tick();
    expect(s.sent).toBe(1);
    s.t += BACKSTOP_REFRESH_MS - 900;
    tick();
    expect(s.sent).toBe(2);
    // 真的没到点（离上次不到一半）的检查不发。
    s.t += BACKSTOP_REFRESH_MS / 3;
    tick();
    expect(s.sent).toBe(2);
  });

  it("sends a backstop refresh on every check at the backstop interval when nothing else changed (BTL-298: was 10 minutes)", () => {
    const s0 = { notices: [] as unknown[], t: 0, sent: 0 };
    const tick = minuteRefresh({ notices: () => s0.notices, day: () => "d", now: () => s0.t, notify: () => s0.sent++ });
    const s = s0;
    // index.ts 每 BACKSTOP_REFRESH_MS 检查一次。
    const minute = () => ((s.t += BACKSTOP_REFRESH_MS), tick());
    expect(BACKSTOP_REFRESH_MS).toBeGreaterThanOrEqual(30_000);
    expect(BACKSTOP_REFRESH_MS).toBeLessThan(60_000);
    // 每次检查都到了兜底的点，各发一次（一次检查不会发两次）。
    for (let i = 0; i < 5; i++) minute();
    expect(s.sent).toBe(5);
    s.notices = [{ kind: "y" }];
    minute();
    expect(s.sent).toBe(6);
  });

  it("counts the backstop from the last send", () => {
    const s = { t: 0, sent: 0, notices: [] as unknown[] };
    const tick = minuteRefresh({ notices: () => s.notices, day: () => "d", now: () => s.t, notify: () => s.sent++, backstopMs: 10 * 60_000 });
    for (let i = 0; i < 9; i++) {
      s.t += 60_000;
      tick();
    }
    expect(s.sent).toBe(0);
    s.notices = [{ kind: "y" }];
    s.t += 60_000;
    tick();
    expect(s.sent).toBe(1);
    for (let i = 0; i < 9; i++) {
      s.t += 60_000;
      tick();
    }
    expect(s.sent).toBe(1);
    s.t += 60_000;
    tick();
    expect(s.sent).toBe(2);
  });

  it("a short backstop is not cut short by the full second of slack: 2 s fires after about 1.8 s, not 1 s (follow-up review 5)", () => {
    const s = { t: 0, sent: 0 };
    const tick = minuteRefresh({ notices: () => [], day: () => "d", now: () => s.t, notify: () => s.sent++, backstopMs: 2000 });
    s.t = 1500;
    tick();
    expect(s.sent).toBe(0);
    s.t = 1850;
    tick();
    expect(s.sent).toBe(1);
  });
});
