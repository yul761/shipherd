import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { noteScroll, SCROLL_MAX_DEFER_MS, SCROLL_QUIET_MS, whenScrollQuiet } from "./scroll-quiet";

beforeEach(() => vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance", "Date"] }));
afterEach(() => vi.useRealTimers());

describe("whenScrollQuiet (BTL-298)", () => {
  it("runs at once when nobody is scrolling", () => {
    noteScroll(performance.now() - 10_000);
    const fn = vi.fn();
    // 当场调过了：没有要取消的（`deferred ??= whenScrollQuiet(...)` 之后 deferred 还是空的）。
    expect(whenScrollQuiet(fn)).toBeNull();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("waits until the wheel has been still for the quiet time", () => {
    noteScroll();
    const fn = vi.fn();
    whenScrollQuiet(fn);
    expect(fn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(200);
    noteScroll();
    vi.advanceTimersByTime(SCROLL_QUIET_MS - 1);
    expect(fn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("never waits longer than the cap while the user keeps scrolling", () => {
    const fn = vi.fn();
    noteScroll();
    whenScrollQuiet(fn);
    for (let t = 0; t < SCROLL_MAX_DEFER_MS - 100; t += 100) {
      vi.advanceTimersByTime(100);
      noteScroll();
    }
    expect(fn).not.toHaveBeenCalled();
    vi.advanceTimersByTime(100);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("does not run after it was cancelled", () => {
    noteScroll();
    const fn = vi.fn();
    whenScrollQuiet(fn)!();
    vi.advanceTimersByTime(SCROLL_MAX_DEFER_MS * 2);
    expect(fn).not.toHaveBeenCalled();
  });
});
