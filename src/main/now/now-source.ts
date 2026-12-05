// 「现在」视图从哪来（BTL-302 审查 1）：界面的 now:view 和手机桥的 state 共用同一个缓存 key（VIEW_KEYS.now），
// 所以要用同一份合并记录、同一个签名去取；不然两边轮流取，每次都把对方的缓存挤掉、整份重拼。
import type { MergeEvent, NowView } from "../../shared/types";

/** 「现在」页显示的合并记录：最近 7 天、最多 20 条（now:view 和 merge:events 共用）。 */
export const MERGE_WINDOW_MS = 7 * 24 * 3600 * 1000;
export const MERGE_LIMIT = 20;

export function recentMerges(repo: { recentEvents(since: number, limit: number): MergeEvent[] }, now: number): MergeEvent[] {
  return repo.recentEvents(now - MERGE_WINDOW_MS, MERGE_LIMIT);
}

export interface NowSourceDeps {
  merges(): MergeEvent[];
  /** 视图缓存：签名一样就用缓存的那份。 */
  cached(sig: string, build: () => NowView): NowView;
  build(merges: MergeEvent[]): NowView;
}

/** 取当前的「现在」视图：谁来取（界面、手机桥）都走这一个。 */
export function nowSource(d: NowSourceDeps): () => NowView {
  return () => {
    const merges = d.merges();
    return d.cached(JSON.stringify(merges), () => d.build(merges));
  };
}
