// 「落到 PR 那一节」的一次性请求：PR 在 ticket 概况页的下半部分，从卡片、提醒、「看 PR 详情」进来时要滚过去。
export type PrTarget = "pr" | "comments";

/** 没人接的请求过这么久作废：免得很久以后切回概况时突然滚一下。 */
const TTL_MS = 5000;
/** 滚过去以后继续对齐这么久：上面的内容是陆续取到的，会把这一节往下推。 */
const PIN_MS = 3000;

let wanted: { ticketKey: string; target: PrTarget; at: number } | null = null;
const listeners = new Set<() => void>();

export function showPr(ticketKey: string, target: PrTarget = "pr"): void {
  wanted = { ticketKey, target, at: Date.now() };
  for (const f of listeners) f();
}

export function takePrFocus(ticketKey: string): PrTarget | null {
  if (wanted === null || wanted.ticketKey !== ticketKey) return null;
  const { target, at } = wanted;
  wanted = null;
  return Date.now() - at < TTL_MS ? target : null;
}

export function onPrFocus(f: () => void): () => void {
  listeners.add(f);
  return () => void listeners.delete(f);
}

/** 把 el 顶到页签面板的最上面；用户一动（滚轮、点击、按键）就不再管。返回取消函数。 */
export function pinInPanel(el: HTMLElement): () => void {
  const panel = el.closest<HTMLElement>(".page-tabs-panel");
  if (panel === null) return () => {};
  const align = () => { panel.scrollTop += el.getBoundingClientRect().top - panel.getBoundingClientRect().top; };
  const observer = new ResizeObserver(align);
  const events = ["wheel", "pointerdown", "keydown"] as const;
  const stop = () => {
    observer.disconnect();
    clearTimeout(timer);
    for (const e of events) panel.removeEventListener(e, stop);
  };
  const timer = setTimeout(stop, PIN_MS);
  for (const e of events) panel.addEventListener(e, stop, { passive: true });
  observer.observe(panel.firstElementChild ?? panel);
  align();
  return stop;
}
