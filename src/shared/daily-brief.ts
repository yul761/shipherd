// 每日简报（BTL-319）：全局总控页和 daily_brief 工具用的同一份结构化数据，全部由代码算。
import type { Turn } from "./turn";
import type { NowTarget, WatchedPr } from "./types";
import type { WorkflowStepId } from "./workflow";

/** 历史保留多少天。 */
export const BRIEF_KEEP_DAYS = 14;
/** 界面上每一组默认列几条，其余折成「还有 N 条」。 */
export const BRIEF_FOLD = 3;

export interface BriefPr { repo: string; number: number; title: string; url: string }

interface BriefBase {
  ticketKey: string | null;
  featureId: number | null;
  /** epic 的名字；不属于任何 epic 为 null。 */
  epic: string | null;
  title: string | null;
  /** 点开去哪；没地方可去为 null。 */
  target: NowTarget | null;
}

export type BriefEvidence = number | { met: number; total: number };

/** 要你处理的。 */
export interface BriefAttention extends BriefBase {
  pr: BriefPr | null;
  turn: Turn;
  since: number;
  /** 有 PR 时的 CI 和证据；evidence：ticket 有验收条件时是几条有证据（BTL-318），没有时是 pr_evidence 里的记录条数。 */
  ci: WatchedPr["ci"] | null;
  evidence: BriefEvidence | null;
}

/** 昨天（这个时间窗里）做完的。 */
export interface BriefDone extends BriefBase {
  how: "merged" | "closed" | "done";
  /** 一句话：合了的是 PR 标题，关掉的是理由。 */
  what: string;
  prs: BriefPr[];
  at: number;
}

/** 正在做的。 */
export interface BriefDoing extends BriefBase {
  pr: BriefPr | null;
  turn: Turn;
  /** 进到这一步的时间（跨天沿用上一份简报记下的）。 */
  since: number;
  step: WorkflowStepId | null;
  stepsDone: number | null;
  stepsTotal: number | null;
  slow: boolean;
}

/** 没人管的。stopped：session 停了很久；quiet：开着但很久没动静；no_session：进行中的 ticket 没有开着的 session。 */
export interface BriefUnattended extends BriefBase {
  why: "stopped" | "quiet" | "no_session";
  sessionId: string | null;
  since: number | null;
}

export interface DailyBrief {
  /** 本地日期 YYYY-MM-DD。 */
  day: string;
  generatedAt: number;
  /** 「做完的」从什么时候算起。 */
  since: number;
  attention: BriefAttention[];
  done: BriefDone[];
  doing: BriefDoing[];
  unattended: BriefUnattended[];
}

export interface DailyBriefView {
  brief: DailyBrief | null;
  /** 有存档的日期，新的在前。 */
  days: string[];
}

/** 只看一个 epic（epic 总控的 daily_brief）。 */
export function scopeBrief(b: DailyBrief, featureId: number): DailyBrief {
  const mine = <T extends { featureId: number | null }>(xs: T[]) => xs.filter((x) => x.featureId === featureId);
  return { ...b, attention: mine(b.attention), done: mine(b.done), doing: mine(b.doing), unattended: mine(b.unattended) };
}

/** 按 epic 分组，组的先后按第一次出现。 */
export function byEpic<T extends { featureId: number | null; epic: string | null }>(xs: readonly T[]): { featureId: number | null; epic: string | null; items: T[] }[] {
  const out = new Map<number | null, { featureId: number | null; epic: string | null; items: T[] }>();
  for (const x of xs) {
    let g = out.get(x.featureId);
    if (!g) out.set(x.featureId, (g = { featureId: x.featureId, epic: x.epic, items: [] }));
    g.items.push(x);
  }
  return [...out.values()];
}
