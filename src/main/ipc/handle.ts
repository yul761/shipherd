// 每个 IPC 通道的处理外壳（register 的 handle 用它挂到 ipcMain.handle 上；抽出来是为了能整条测）。
// - 写操作（不是只读通道）调之前和调完都作废视图缓存（BTL-242）：handler 里先写后读、或者写了没 notify 的，都不会读到旧的。
// - 计时的是 handler 同步跑的那一段（BTL-242）：它占着主进程的事件循环；异步等待（headless claude 等）不算。
// - BTL-299：看门狗要知道主线程卡住时在跑哪个 handler（perfActivity）。
// - 记下读通道读了哪些表（BTL-298 后续 7）：写了它们就推 data，页面跟着重取。
//   写通道不记：它写之前读的表（tickets:setStatus 读 tickets）记进来的话，那张表以后每次写都推 data。
// - 读通道不交 onInvoked（BTL-298 后续 7 审查）：onInvoked 记手动触发要写 metrics_events，
//   读通道是页面跟着推送重取的；它一写库，读 metrics_events 的效果页就让写入推 data，页面重取又写一行，每秒转一圈。
//   读通道本来就不是手动触发（interventions.test 守着两边不交叉），这里再从结构上断掉。
import type { IpcResult } from "../../shared/ipc";
import type { DiagService } from "../diag/diag-service";
import { perfActivity } from "../diag/perf-stats";
import { isReadChannel } from "./read-channels";
import { meteredIpcResult } from "./result";

export interface IpcHandlerDeps {
  /** 写操作的 invoke 前后调（作废视图缓存）。 */
  onWrite?: () => void;
  /** 读通道读了哪些表（BTL-298 后续 7）。 */
  pageReads?: { run<T>(channel: string, fn: () => T): T };
  diag?: Pick<DiagService, "invoke">;
  /** 度量（ws-h）：一次成功的写通道 invoke 和它的返回值（手动触发在这里记）。 */
  onInvoked?: (channel: string, args: readonly unknown[], result: unknown) => void;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function ipcHandler(channel: string, fn: (...args: any[]) => unknown, d: IpcHandlerDeps): (...args: unknown[]) => Promise<IpcResult<unknown>> {
  const write = !isReadChannel(channel);
  return async (...args: unknown[]) => {
    if (write) d.onWrite?.();
    try {
      return await meteredIpcResult(
        channel,
        args,
        () => {
          const t0 = performance.now();
          try {
            const run = () => fn(...args);
            return perfActivity(`ipc ${channel}`, () => (!write && d.pageReads ? d.pageReads.run(channel, run) : run()));
          } finally {
            d.diag?.invoke(channel, performance.now() - t0);
          }
        },
        write ? d.onInvoked : undefined,
      );
    } finally {
      if (write) d.onWrite?.();
    }
  };
}
