import type { AutoChoice } from "../../shared/interrupts";
import type { AutoChoicesRepo } from "../db/interrupts-repo";

export interface ChoiceServiceDeps {
  choices: AutoChoicesRepo;
  now(): number;
  /** 记下一条选择、用户看过以后调。 */
  notify?(): void;
}

/**
 * 选择（ws-j 设计 3）：session 自己在几个选项里选了一个（report kind choice），存进 auto_choices 等用户事后看，
 * 记一条 interrupt_auto_resolved（不算人介入）。
 */
export class ChoiceService {
  constructor(private readonly d: ChoiceServiceDeps) {}

  /** session 自己做了选择。 */
  recordRule(s: { sessionId: string; ticketKey: string | null }, text: string): number {
    const at = this.d.now();
    const id = this.d.choices.add({ source: "rule", sessionId: s.sessionId, ticketKey: s.ticketKey, text, at });
    this.d.notify?.();
    return id;
  }

  list(): AutoChoice[] {
    return this.d.choices.list();
  }

  unreviewed(): number {
    return this.d.choices.unreviewed();
  }

  review(ids: readonly number[] | null): number {
    const n = this.d.choices.review(ids, this.d.now());
    if (n > 0) this.d.notify?.();
    return n;
  }
}
