// 写了数据库以后怎么告诉界面（BTL-298）：只作废读过这些表的视图；有视图读它们（界面上的东西变了）才推。
// 安静的写（QUIET_WRITE：每分钟的内存读数、PR 轮询只更新了 checked_at）既不作废也不推（BTL-298 后续 2）：
// 界面不显示它们改的列（mem_kb、mem_at、checked_at；table-push.test 盯着渲染进程不读 memKb、checkedAt），
// 原来照样作废，下一次随便一个推送就把最贵的 turn.prs、tickets.all 重拼一遍。内存读数自己发 procs，「现在」页跟着它。
// 推的范围按表定（BTL-298 后续 3、7）：写了哪个页面（没缓存的 infoflow、信箱、prStages……，见 page-reads.ts）读过的表，推 data，
// 听 data 的都重取；只写了缓存视图读的表，推 views，只有 live store 和看板重取（原来一律推 data，所有听 data 的页面每次都跟着重取）。
// 推送一秒最多一次（TABLE_PUSH_MS）：PR 轮询各个 PR 的读取先后回来、一个个写，不节流的话一轮能推十几次（每次渲染进程都重取一遍）。
// 按表计数进诊断（views.write.<表>、views.write.quiet.<表>）。
import type { StateScope } from "../../shared/state-scope";
import type { WriteInfo } from "../db/table-watch";
import type { PageReads } from "./page-reads";
import type { ViewCache } from "./view-cache";
import { throttle, type ThrottleTimers } from "./throttle";

/** 只是写了数据库（没 notify）引起的推送，最多这么久一次。 */
export const TABLE_PUSH_MS = 1000;

export function tableChangePusher(d: {
  cache: Pick<ViewCache, "invalidateTables">;
  /** 没缓存的页面读过哪些表；没有时只看缓存视图。 */
  pages?: Pick<PageReads, "readAny">;
  push: (scope: StateScope) => void;
  stat?: () => { op: (name: string, ms: number) => void } | null | undefined;
  timers?: ThrottleTimers;
}): (tables: ReadonlySet<string>, info: WriteInfo) => void {
  // 这个节流窗口里要推的范围：有 data 就只推 data（听 views 的也听 data）。
  let due: StateScope | null = null;
  const push = throttle(() => {
    const scope = due;
    due = null;
    if (scope) d.push(scope);
  }, TABLE_PUSH_MS, d.timers);
  return (tables, info) => {
    const stats = d.stat?.();
    if (!info.loud) {
      if (stats) for (const t of tables) stats.op(`views.write.quiet.${t}`, 0);
      return;
    }
    const views = d.cache.invalidateTables(tables).length > 0;
    const pages = d.pages?.readAny(tables) ?? false;
    if (!views && !pages) return;
    if (stats) for (const t of tables) stats.op(`views.write.${t}`, 0);
    due = pages || due === "data" ? "data" : "views";
    push();
  };
}
