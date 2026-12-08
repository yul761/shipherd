import { HOST_LOST_EXIT_CODE } from "./client";

/** 要用到的 SessionsRepo 那一部分。 */
export interface TermOpenMarks {
  clearTermOpen(id: string): void;
}

/**
 * 终端宿主崩了带走的终端（BTL-300，设计 §8.3）：等宿主重启后用 --resume 开回来。
 *
 * 待恢复的不只记在内存里：库里的「终端开着」标记（BTL-256 的 term_open_at）留着，等宿主真的重启、交出去恢复时才清。
 * 这样宿主崩太多次放弃了、用户没点「重新启动」就退出 Shipherd，下次启动时 takeTermOpen 还能看到它们，
 * 和退出时开着的终端一样处理（预审 S1）。恢复回来的终端开起来时会重新标上。
 */
export class LostTerminals {
  private lost: string[] = [];

  constructor(private readonly marks: TermOpenMarks) {}

  /** 终端退出（Shipherd 运行时）。退出 Shipherd 时什么都不做：开着的标记要留到下次启动。 */
  exited(id: string, code: number, o: { quitting: boolean }): void {
    if (o.quitting) return;
    if (code === HOST_LOST_EXIT_CODE) {
      if (!this.lost.includes(id)) this.lost.push(id);
      return;
    }
    this.marks.clearTermOpen(id);
  }

  /** 宿主重启了：交出所有待恢复的（两次崩溃之间攒下的也在），清掉它们的标记；交一次就没了。 */
  take(): string[] {
    const ids = this.lost;
    this.lost = [];
    for (const id of ids) this.marks.clearTermOpen(id);
    return ids;
  }
}
