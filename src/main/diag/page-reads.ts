// 页面读了哪些表（BTL-298 后续 7）。没缓存的页面（infoflow、信箱、prStages……）跟着 data 重取；
// 写了它们读过的表就推 data，不靠每条写入路径记得 notify，以后新加的写入也一样。
// 每个 IPC 通道处理时读到的表都记下来（register 的 handle 外壳调 run，TableWatch.trackReads 跨 await 记），
// 处理函数里用到的缓存视图也算（页面照样依赖那些表）。缓存视图自己的通道（VIEW_CHANNELS）不记：它们的表写了推 views 就够了。
// 只记读通道（register 的 handle 外壳看 isReadChannel）：写通道写之前读的表记进来的话，那张表以后每次写都推 data。
// 处理函数返回（或 promise 落定）以后，它起的定时器、后台任务再读的不算（TableWatch.trackReads）。
import type { TableWatch } from "../db/table-watch";
import { VIEW_CHANNELS } from "./view-scopes";

export class PageReads {
  private readonly byChannel = new Map<string, Set<string>>();

  constructor(private readonly watch: Pick<TableWatch, "trackReads">) {}

  /** 处理一次 channel 的调用：fn 读到的表记到这个通道上。 */
  run<T>(channel: string, fn: () => T): T {
    if (VIEW_CHANNELS.has(channel)) return fn();
    let tables = this.byChannel.get(channel);
    if (!tables) {
      tables = new Set();
      this.byChannel.set(channel, tables);
    }
    return this.watch.trackReads(tables, fn);
  }

  /** 写了的这些表有没有哪个页面读过。 */
  readAny(written: ReadonlySet<string>): boolean {
    for (const tables of this.byChannel.values()) for (const t of tables) if (written.has(t)) return true;
    return false;
  }

  /** 诊断：每个通道读过的表。 */
  snapshot(): Record<string, string[]> {
    return Object.fromEntries([...this.byChannel].map(([c, t]) => [c, [...t]]));
  }
}
