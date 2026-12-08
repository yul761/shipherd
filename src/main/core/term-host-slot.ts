// 核心进程这边接终端宿主 port 的地方（BTL-310）。主进程每次起核心、每次（重新）起宿主时交一条 term-host-port，
// 它可能比 bootstrapCore 建好 PtyHostClient 先到（init 之后紧跟着发）：先记着最后一条，接上 connect 时再交出去。
// 记着的期间又来了一条：只留新的（旧的那条宿主已经不认了），但「宿主重启过」不能丢，崩时带走的终端还要恢复。
import type { PortLike } from "../../shared/rpc";

export type TermHostConnect = (port: PortLike, restarted: boolean) => void;

export class TermHostSlot {
  private connect: TermHostConnect | null = null;
  private pending: { port: PortLike; restarted: boolean } | null = null;

  /** 主进程交来一条 port。 */
  offer(port: PortLike, restarted: boolean): void {
    if (this.connect) {
      this.connect(port, restarted);
      return;
    }
    const prev = this.pending;
    if (prev) {
      try {
        prev.port.close();
      } catch {
        /* 已经关了 */
      }
    }
    this.pending = { port, restarted: restarted || (prev?.restarted ?? false) };
  }

  /** PtyHostClient 建好了：之后来的直接交给它；之前记着的现在交。 */
  bind(connect: TermHostConnect): void {
    this.connect = connect;
    const p = this.pending;
    this.pending = null;
    if (p) connect(p.port, p.restarted);
  }
}
