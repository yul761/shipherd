// BTL-309：阻塞（心跳晚了 BLOCK_MS 以上）的汇总：每个 perf 窗口一份，主进程和别的进程（核心进程、终端宿主、worker）都用这一份。
// 有上限：最长的 BLOCK_TOP 次、按在做什么累加最多 BLOCK_KEYS 种，再多的并进 (other)。
import type { BlockSummary, Timing } from "../../shared/diag";

export type { BlockSummary };

export const BLOCK_TOP = 5;
export const BLOCK_KEYS = 20;
/** 没有 perfTick、perfOp、IPC 计时包着的活。 */
export const UNTIMED = "(untimed)";
const OTHER = "(other)";
const DOING_MAX = 200;

export interface BlockEvent {
  /** 墙钟毫秒。 */
  at: number;
  ms: number;
  doing: string | null;
}

export const emptyBlocks = (): BlockSummary => ({ n: 0, totalMs: 0, maxMs: 0, top: [], by: {} });

const clip = (s: string | null): string | null => (s === null ? null : s.length > DOING_MAX ? `${s.slice(0, DOING_MAX - 1)}…` : s);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : 0);

/**
 * 键来自别的进程或任意的「在做什么」文字（可能是 __proto__、constructor）：只认自己的属性，写也写成自己的数据属性，
 * 不然 by["__proto__"] 拿到的是 Object.prototype，往上加数就污染了所有对象。
 */
export function ownValue<T>(o: Record<string, T>, k: string): T | undefined {
  return Object.hasOwn(o, k) ? o[k] : undefined;
}

export function putOwn<T>(o: Record<string, T>, k: string, v: T): T {
  Object.defineProperty(o, k, { value: v, enumerable: true, writable: true, configurable: true });
  return v;
}

function addTiming(by: Record<string, Timing>, key: string, t: Timing): void {
  const k = Object.hasOwn(by, key) || Object.keys(by).length < BLOCK_KEYS ? key : OTHER;
  const cur = ownValue(by, k) ?? putOwn(by, k, { n: 0, totalMs: 0, maxMs: 0 });
  cur.n += t.n;
  cur.totalMs += t.totalMs;
  cur.maxMs = Math.max(cur.maxMs, t.maxMs);
}

function keepTop(b: BlockSummary): void {
  b.top.sort((x, y) => y.ms - x.ms);
  if (b.top.length > BLOCK_TOP) b.top.length = BLOCK_TOP;
}

export function addBlock(b: BlockSummary, e: BlockEvent): void {
  const ms = num(e.ms);
  const doing = clip(e.doing || null);
  b.n += 1;
  b.totalMs += ms;
  b.maxMs = Math.max(b.maxMs, ms);
  b.top.push({ at: num(e.at), ms, doing });
  keepTop(b);
  addTiming(b.by, doing ?? UNTIMED, { n: 1, totalMs: ms, maxMs: ms });
}

/** 把 from 加进 into（from 可能是别的进程报上来的：不信它的形状）。 */
export function mergeBlocks(into: BlockSummary, from: BlockSummary | null | undefined): void {
  if (!from || typeof from !== "object" || typeof from.n !== "number") return;
  into.n += num(from.n);
  into.totalMs += num(from.totalMs);
  into.maxMs = Math.max(into.maxMs, num(from.maxMs));
  if (Array.isArray(from.top)) {
    for (const t of from.top.slice(0, BLOCK_TOP)) {
      if (t && typeof t === "object") into.top.push({ at: num(t.at), ms: num(t.ms), doing: clip(typeof t.doing === "string" ? t.doing : null) });
    }
    keepTop(into);
  }
  if (from.by && typeof from.by === "object") {
    for (const [k, t] of Object.entries(from.by).slice(0, BLOCK_KEYS + 1)) {
      if (t && typeof t === "object") addTiming(into.by, clip(k) ?? UNTIMED, { n: num(t.n), totalMs: num(t.totalMs), maxMs: num(t.maxMs) });
    }
  }
}
