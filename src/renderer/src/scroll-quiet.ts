// 用户在滚动时，推送触发的重取往后放一放。
// 鼠标、触控板的滚轮事件要经 Electron 主进程的 UI 线程转给渲染进程；重取会让主进程同步拼视图（turn:board、now:view，
// 真实数据上一次几十毫秒），这期间滚轮事件排着队，终端滚动就顿一下。滚动停下 QUIET_MS 以后再取，最多拖 MAX_DEFER_MS。

export const SCROLL_QUIET_MS = 300;
export const SCROLL_MAX_DEFER_MS = 5000;

let lastWheel = Number.NEGATIVE_INFINITY;
let installed = false;

const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

/** 在窗口上听滚轮（捕获、passive，不影响别的处理）。没有 window（node 里的测试）时什么都不做，等于永远「没在滚」。 */
export function watchScrolling(): void {
  if (installed || typeof window === "undefined") return;
  installed = true;
  window.addEventListener("wheel", () => (lastWheel = now()), { capture: true, passive: true });
}

/** 测试用：当作刚滚过一下。 */
export function noteScroll(at: number = now()): void {
  lastWheel = at;
}

/**
 * 没在滚就马上调 fn；在滚就等滚动停下 SCROLL_QUIET_MS 再调，从现在起最多等 SCROLL_MAX_DEFER_MS。
 * 返回取消的函数；已经当场调过了返回 null（调用方常写 `deferred ??= whenScrollQuiet(...)`，fn 里清 deferred：
 * 当场调完再把取消函数赋给 deferred 的话，它就一直不空，之后的推送都被当成「已经在等了」丢掉）。
 */
export function whenScrollQuiet(fn: () => void): (() => void) | null {
  const start = now();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const check = (): boolean => {
    timer = null;
    const t = now();
    const wait = Math.min(lastWheel + SCROLL_QUIET_MS - t, start + SCROLL_MAX_DEFER_MS - t);
    if (wait > 0) {
      timer = setTimeout(check, wait);
      return false;
    }
    fn();
    return true;
  };
  if (check()) return null;
  return () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
}
