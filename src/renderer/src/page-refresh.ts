// 换了页面就让主进程马上把缓存的视图全部作废（BTL-298）：主进程只在数据变了时推，内存里的状态变了却漏了 notify 的，
// 最晚在用户换页或者 45 秒的兜底刷新时对上。
// 不再让主进程推 data（后续 4）：新页面挂上时自己取一次，原来再推一次，新页面的东西都取了两遍。
// 作废的请求要在新页面挂上取数之前发出去（App 在 useLayoutEffect 里调：它比子组件的 useEffect 早跑，同一条 IPC 通道按顺序处理），
// 作废完再重取全局的 store（ticket、feature 列表、「现在」页、App 的看板），它们不跟着页面重新挂。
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

/** 换了页面：先作废主进程缓存的视图，作废完再重取全局的 store。作废不了（主进程在退出）就什么都不取。 */
export function refreshForPage(d: { invalidate: () => Promise<void>; reload: readonly (() => void)[] }): Promise<void> {
  return d.invalidate().then(
    () => {
      for (const r of d.reload) r();
    },
    () => undefined,
  );
}
