// 视图缓存按范围作废（BTL-265）：哪种 notify 作废 ViewCache 里的哪些 key。
// 原来每次 notify 都整个作废，在干活的 session 一分钟三十多次活动变化，每次首页、看板都要从头拼一遍。
//
//   data      存下来的东西变了：全部作废。
//   messages  信箱的尝试次数变了（BTL-279）：只有消息列表看它（自己订阅 messages），缓存的视图都不读信箱，只作废 now。
//   activity  ActivityMonitor 内存里的「在做什么、卡住、撞限」变了：
//             features（FeatureView.activity 读它）和 turn.input（sessionTurn 读它）作废；
//             turn.prs（看板的 PR 部分，BTL-298）留着：PR 的 turn 只看 pusher 在不在干活、什么时候停的，turn.input 拼的时候现读；
//             tickets 和 tickets.all 不读活动（session 的 waiting 存在库里，终端开关、改 waiting 的写入都要发 data：hook 事件、终端退出、end_session、onTurnEnd），留着：
//             features 重拼时直接用缓存的 tickets.all。
//   procs     一次内存采样：只作废「现在」页（now，它带内存读数），别的视图里没有内存读数。
//   output    在跑的 session 只是又有了输出：只作废 now（它带最近的活动），别的视图只看 visible 的活动（quiet 的输出、工具调用界面从 activity:event 拿）。
//   views     缓存的视图变了（BTL-298 后续 3）：全部作废，和 data 一样；只是渲染进程那边只有 live store 和看板重取。
//             写数据库的推送（table-push.ts）不走这里：它已经按表作废了，只推不作废（Invalidator.push）。
//   mobile    手机桥的连接状态变了（BTL-302 审查 2）：什么都不作废，只有设置 → 手机重取。
//   now（BTL-275）除了 mobile 每种都作废：缓存只省掉同一批变化之间的重复 now:view（窗口切回来、几个地方同时取），任何 state:changed 之后取的都是新拼的。
//
// 依赖：tickets、features、turn.prs 用 tickets.all 拼，turn.input 用 tickets、features、turn.prs 拼。作废了下面的范围一定也作废上面的（view-scopes.test 检查）。
// 数据库的写入另外按表作废（BTL-298，db/table-watch.ts）：哪个视图拼的时候读过写到的表，就作废哪个，不用等 notify。
// 只在内存里的状态（终端开关、合并排队、CI 等着递）漏了 notify 时，还有 ViewCache 的 60 秒上限（VIEW_TTL_MS）兜底。
import { IPC } from "../../shared/ipc";
import type { StateScope } from "../../shared/state-scope";

export const VIEW_KEYS = { ticketsAll: "tickets.all", tickets: "tickets", features: "features", turnPrs: "turn.prs", turnInput: "turn.input", now: "now" } as const;

/** 每个 key 是用哪些 key 拼的。 */
export const VIEW_DEPENDS: Record<string, readonly string[]> = {
  [VIEW_KEYS.tickets]: [VIEW_KEYS.ticketsAll],
  [VIEW_KEYS.features]: [VIEW_KEYS.ticketsAll],
  [VIEW_KEYS.turnPrs]: [VIEW_KEYS.ticketsAll],
  [VIEW_KEYS.turnInput]: [VIEW_KEYS.tickets, VIEW_KEYS.features, VIEW_KEYS.turnPrs],
  [VIEW_KEYS.now]: [VIEW_KEYS.tickets, VIEW_KEYS.features],
};

/** undefined：全部作废。 */
export const SCOPE_INVALIDATES: Record<StateScope, readonly string[] | undefined> = {
  data: undefined,
  messages: [VIEW_KEYS.now],
  activity: [VIEW_KEYS.features, VIEW_KEYS.turnInput, VIEW_KEYS.now],
  procs: [VIEW_KEYS.now],
  output: [VIEW_KEYS.now],
  views: undefined,
  // 手机桥自己的状态：没有缓存的视图读它（BTL-302 审查 2）。
  mobile: [],
};

/**
 * 由视图缓存供数、渲染进程里只有 live store（听 CACHED_VIEW_SCOPES）和看板（听 turn:changed）取的通道（BTL-298 后续 7）。
 * 它们的表写了只推 views；别的通道读过的表写了推 data（见 page-reads.ts）。page-reads.test 盯着渲染进程别的地方不取它们。
 * sessions:unclaimedCount 不在里面：它直接读 sessions、settings，不走视图缓存，照别的页面一样记它读的表（审查 2-3）。
 */
export const VIEW_CHANNELS: ReadonlySet<string> = new Set([IPC.ticketsList, IPC.featuresList, IPC.nowView, IPC.turnBoard, IPC.dailyBrief]);

/** 这一次推送要不要让看板（turn:board）重取：看板读 tickets、features、PR 和活动，内存读数、输出、信箱次数都不读。 */
export function turnChangedBy(scopes: readonly StateScope[]): boolean {
  return scopes.some((s) => s === "data" || s === "activity" || s === "views");
}
