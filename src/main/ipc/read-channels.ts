// 只读的 invoke 通道（BTL-242）：按通道名的最后一段认（list、view、get……）。其余的都当写操作：
// 调之前和调完都作废视图缓存。认错成写只是少用一次缓存；所以拿不准的一律不算只读。
const READ_LAST = new Set([
  "list", "view", "get", "status", "state", "summary", "snapshot", "since", "history", "limits", "hits", "rules", "search", "batches", "runs",
  "pending", "stats", "archived", "glance", "unclaimed", "unclaimedCount", "messages", "breakers", "violations", "queue", "events", "language", "why", "board",
  "assessment", "reports", "turn",
]);

/**
 * 名字认不出、但不该当写的通道。views:refresh（换了页面）自己作废视图、一秒最多一次（Invalidator.invalidateAll）；
 * 当成写的话调之前、调完各把整个缓存清一遍，那个一秒的限制就白设了（BTL-298 后续，审查 1）。
 * 其余是页面跟着推送重取的只读通道（BTL-298 后续 7）：当成写的话每次重取都清两遍缓存，读了哪些表也不记（写了不推 data）。
 * page-reads.test 盯着 useStateRefetch 取的都是读通道。
 */
const READ_CHANNELS = new Set([
  "views:refresh",
  "loop:effect", "review:effect", "intake:effect", "admission:calibration-stats",
  "lessons:run", "lessons:batch", "workflow:ticket", "workflow:feature",
  "settings:featurePolicy",
]);

export function isReadChannel(channel: string): boolean {
  if (READ_CHANNELS.has(channel)) return true;
  const last = channel.slice(channel.lastIndexOf(":") + 1);
  return READ_LAST.has(last) || /^[a-z]+Get$/.test(last);
}
