import { describe, expect, it } from "vitest";
import { ELD_SAMPLE_MS, setXtermRenderer, startLongTaskReporter, type LongTaskTotals } from "./diag";

function harness(o: { hidden?: () => boolean } = {}) {
  let task: ((ms: number) => void) | null = null;
  let visibility: (() => void) | null = null;
  const timers = new Map<number, () => void>();
  let now = 0;
  const sent: LongTaskTotals[] = [];
  const stop = startLongTaskReporter({
    observe: (cb) => {
      task = cb;
      return () => (task = null);
    },
    send: (t) => sent.push(t),
    setInterval: (fn, ms) => (timers.set(ms, fn), ms),
    clearInterval: (h) => timers.delete(h as number),
    now: () => now,
    hidden: o.hidden,
    onVisibilityChange: (fn) => {
      visibility = fn;
      return () => (visibility = null);
    },
  });
  return {
    sent, stop, task: (ms: number) => task?.(ms), visibilityChanged: () => visibility?.(), watchingVisibility: () => visibility !== null, tick: () => timers.get(60_000)?.(), hasTick: () => timers.size > 0, hasTask: () => task !== null,
    /** 采样定时器在 at 时刻才跑到。 */
    sample: (at: number) => {
      now = at;
      timers.get(ELD_SAMPLE_MS)?.();
    },
  };
}

describe("startLongTaskReporter", () => {
  it("sums long tasks per interval and resets", () => {
    const h = harness();
    h.task(60);
    h.task(120.4);
    h.tick();
    h.task(70);
    h.tick();
    expect(h.sent.map((s) => [s.longTasks, s.totalMs, s.maxMs])).toEqual([[2, 180, 120], [1, 70, 70]]);
    h.stop();
  });

  // BTL-309：采样定时器晚了多久就是事件循环被占了多久；每分钟的 p50 / p99 / max 跟着报告走（导出诊断里 perf.eventLoop.renderer）。
  it("measures how late its sampling timer runs and sends the minute's p50 / p99 / max", () => {
    setXtermRenderer(null);
    const h = harness();
    let t = 0;
    // 第一次只是起点；之后 198 次晚 2ms、两次晚 40ms、一次晚 300ms。
    for (let i = 0; i < 199; i++) h.sample((t += ELD_SAMPLE_MS + 2));
    h.sample((t += ELD_SAMPLE_MS + 40));
    h.sample((t += ELD_SAMPLE_MS + 300));
    h.sample(t + ELD_SAMPLE_MS + 40);
    h.tick();
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0].eld).toEqual({ p50: 2, p99: 40, max: 300 });
    h.tick();
    expect(h.sent).toHaveLength(1);
    h.stop();
  });

  it("does not count the time the window was hidden (timers are throttled there)", () => {
    setXtermRenderer(null);
    let hidden = false;
    const h = harness({ hidden: () => hidden });
    h.sample(ELD_SAMPLE_MS);
    hidden = true;
    h.sample(60_000);
    hidden = false;
    h.sample(61_000);
    h.sample(61_000 + ELD_SAMPLE_MS + 5);
    h.tick();
    expect(h.sent[0].eld).toEqual({ p50: 5, p99: 5, max: 5 });
    h.stop();
  });

  it("sends nothing when there were no long tasks and no terminal", () => {
    setXtermRenderer(null);
    const h = harness();
    h.tick();
    expect(h.sent).toEqual([]);
    h.stop();
    expect(h.hasTick()).toBe(false);
    expect(h.hasTask()).toBe(false);
  });

  it("carries the xterm renderer", () => {
    const h = harness();
    setXtermRenderer("webgl");
    h.tick();
    expect(h.sent[0].xterm).toBe("webgl");
    h.stop();
  });

  it("a quick hide and show with no sample in between does not count the throttled gap as lateness", () => {
    const h = harness();
    h.sample(0);
    h.sample(100);
    h.visibilityChanged(); // 藏起来
    h.visibilityChanged(); // 很快又露出来，中间没有采样跑到
    h.sample(1_100); // 被压慢的定时器晚了一秒才跑
    h.sample(1_200);
    h.tick();
    expect(h.sent[0].eld).toEqual({ p50: 0, p99: 0, max: 0 });
    h.stop();
    expect(h.watchingVisibility()).toBe(false);
  });
});
