import type { AvailabilityHit, AvailabilityView } from "../../shared/availability";
import type { AvailabilityRepo, StoredAvailability } from "../db/availability-repo";
import { isPauseKind } from "./limits";

export const RESUME_SLACK_MS = 60_000;
export const BACKOFF_MINUTES = [10, 20, 40, 80, 120];
export const HIT_DEDUPE_MS = 60_000;
/** setTimeout 的上限：更大的延时会溢出并立刻触发。 */
const MAX_TIMER_MS = 2 ** 31 - 1;

export interface ClaudeAvailabilityDeps {
  repo: AvailabilityRepo;
  now: () => number;
  onChange: () => void;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
  log?: (msg: string, err?: unknown) => void;
}

/** 模型不可用以后过多久再试它（路由的健康状态用）。 */
export const MODEL_RETRY_MS = 3_600_000;

/** Claude 账号的可用状态：限流和模型不可用的记录、到点自动恢复。模型不可用只记成最近一次，不当作账号受限。 */
export class ClaudeAvailability {
  private s: StoredAvailability = { current: null, lastHit: null, retryAt: null, backoffStep: 0 };
  private timer: unknown = null;
  private subs = new Set<() => void>();
  private setTimer: (fn: () => void, ms: number) => unknown;
  private clearTimer: (t: unknown) => void;
  private log: (msg: string, err?: unknown) => void;

  constructor(private d: ClaudeAvailabilityDeps) {
    this.setTimer = d.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = d.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
    this.log = d.log ?? (() => undefined);
    const stored = d.repo.load();
    if (stored) this.s = stored;
    if (this.s.retryAt !== null && this.s.retryAt <= d.now()) {
      this.clearAuto();
      this.persist(false);
    }
    this.arm();
  }

  report(hit: Omit<AvailabilityHit, "at"> & { at?: number }): void {
    const now = this.d.now();
    const at = hit.at ?? now;
    const h: AvailabilityHit = { ...hit, at };
    if (isPauseKind(h.kind)) {
      const prev = this.s.current;
      const dup = prev !== null && prev.kind === h.kind && Math.abs(at - prev.at) < HIT_DEDUPE_MS;
      let retryAt: number;
      if (h.resetsAt !== null && h.resetsAt > now) {
        retryAt = h.resetsAt + RESUME_SLACK_MS;
      } else if (dup && this.s.retryAt !== null) {
        retryAt = this.s.retryAt;
      } else {
        const step = Math.min(this.s.backoffStep, BACKOFF_MINUTES.length - 1);
        retryAt = now + BACKOFF_MINUTES[step]! * 60_000;
        this.s.backoffStep = Math.min(step + 1, BACKOFF_MINUTES.length - 1);
      }
      this.s.current = h;
      this.s.lastHit = h;
      this.s.retryAt = retryAt;
    } else {
      this.s.lastHit = h;
    }
    this.commit();
  }

  /**
   * 一次成功：清掉限流。运行开始得比当前这次撞限还早（startedAt < current.at）时，它的成功说明不了现在，什么都不改。
   * 撞限时给了重置时间、还没到（resetsAt 或 retryAt 在将来）：不清（这次成功用的可能是别的模型 / 额度）。
   */
  noteSuccess(startedAt: number): void {
    const s = this.s;
    if (s.current !== null && startedAt < s.current.at) return;
    const resetsAt = s.current?.resetsAt ?? null;
    if (resetsAt !== null && Math.max(resetsAt, s.retryAt ?? 0) > this.d.now()) return;
    if (s.current === null && s.retryAt === null && s.backoffStep === 0) return;
    this.s = { ...s, current: null, retryAt: null, backoffStep: 0 };
    this.commit();
  }

  view(): AvailabilityView {
    const c = this.s.current;
    return { state: c === null ? "ok" : "limited", current: c, lastHit: this.s.lastHit, retryAt: this.s.retryAt };
  }

  subscribe(fn: () => void): () => void {
    this.subs.add(fn);
    return () => void this.subs.delete(fn);
  }

  dispose(): void {
    this.disarm();
  }

  private clearAuto(): void {
    this.s.current = null;
    this.s.retryAt = null;
  }

  private disarm(): void {
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
  }

  private arm(): void {
    this.disarm();
    if (this.s.retryAt === null) return;
    this.timer = this.setTimer(() => this.fire(), Math.min(MAX_TIMER_MS, Math.max(0, this.s.retryAt - this.d.now())));
  }

  private fire(): void {
    this.timer = null;
    if (this.s.retryAt !== null && this.s.retryAt > this.d.now()) {
      this.arm();
      return;
    }
    this.clearAuto();
    this.commit();
  }

  private persist(emit: boolean): void {
    try {
      this.d.repo.save(this.s, this.d.now());
    } catch (e) {
      this.log("availability: save failed", e);
    }
    if (!emit) return;
    for (const f of [this.d.onChange, ...this.subs]) {
      try {
        f();
      } catch (e) {
        this.log("availability: listener failed", e);
      }
    }
  }

  private commit(): void {
    this.arm();
    this.persist(true);
  }
}
