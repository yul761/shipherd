// 写了数据库以后怎么告诉界面（BTL-298）：只作废读过这些表的视图；有视图读它们（界面上的东西变了）才推。
// 安静的写（QUIET_WRITE：每分钟的内存读数、PR 轮询只更新了 checked_at）既不作废也不推（BTL-298 后续 2）：
// 界面不显示它们改的列（mem_kb、mem_at、checked_at；table-push.test 盯着渲染进程不读 memKb、checkedAt），
// 原来照样作废，下一次随便一个推送就把最贵的 turn.prs、tickets.all 重拼一遍。内存读数自己发 procs，「现在」页跟着它。
// 推的范围是 views（BTL-298 后续 3）：只有用缓存视图的 live store 和看板重取；原来推 data，所有听 data 的页面（没有缓存的 infoflow、信箱……）
// 每次写都跟着重取一遍。那些页面照旧跟着显式的 notify 走，和 BTL-298 之前一样。
// 推送一秒最多一次（TABLE_PUSH_MS）：PR 轮询各个 PR 的读取先后回来、一个个写，不节流的话一轮能推十几次（每次渲染进程都重取一遍）。
// 按表计数进诊断（views.write.<表>、views.write.quiet.<表>）。
import type { StateScope } from "../../shared/state-scope";
import type { WriteInfo } from "../db/table-watch";
import type { ViewCache } from "./view-cache";
import { throttle, type ThrottleTimers } from "./throttle";

/** 只是写了数据库（没 notify）引起的推送，最多这么久一次。 */
export const TABLE_PUSH_MS = 1000;

export function tableChangePusher(d: {
  cache: Pick<ViewCache, "invalidateTables">;
  push: (scope: StateScope) => void;
  stat?: () => { op: (name: string, ms: number) => void } | null | undefined;
  timers?: ThrottleTimers;
}): (tables: ReadonlySet<string>, info: WriteInfo) => void {
  const push = throttle(() => d.push("views"), TABLE_PUSH_MS, d.timers);
  return (tables, info) => {
    const stats = d.stat?.();
    if (!info.loud) {
      if (stats) for (const t of tables) stats.op(`views.write.quiet.${t}`, 0);
      return;
    }
    if (d.cache.invalidateTables(tables).length === 0) return;
    if (stats) for (const t of tables) stats.op(`views.write.${t}`, 0);
    push();
  };
}
