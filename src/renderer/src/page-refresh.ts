// 换了页面就让主进程马上全部重算、推一次（BTL-298）：主进程只在数据变了时推，内存里的状态变了却漏了 notify 的，
// 最晚在用户换页、切回窗口（主进程自己接 focus）或者每分钟兜底时对上。
import type { Route } from "./App";

/** 页面是哪一页：页面种类加它显示的对象（ticket、feature）。落地页签、nonce 这些不算换页。 */
export function pageIdentity(route: Route): string {
  if (route.page === "ticket") return `ticket:${route.key}`;
  if (route.page === "feature") return `feature:${route.id}`;
  return route.page;
}

/** 和上一次看到的页面不一样时为 true；第一次（启动时）不算，那时的数据本来就是新取的。StrictMode 多跑一遍也不会发两次。 */
export function pageChangedSignal(): { observe: (page: string) => boolean } {
  let last: string | null = null;
  return {
    observe(page) {
      const changed = last !== null && page !== last;
      last = page;
      return changed;
    },
  };
}
