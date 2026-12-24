// PR 的就绪度和风险（工作流 G）：主进程算，界面和总控读。证据在 ./evidence。
import { type EvidenceItem, type ReviewTarget } from "./evidence";

export type { ReviewTarget };

/** 改动的一个文件（diff 的统计）。路径一律用 /。 */
export interface DiffFile {
  path: string;
  added: number;
  deleted: number;
  binary: boolean;
}

// ---------------------------------------------------------------- 就绪度（设计 §7）

export const READINESS_KEYS = ["checks", "comments", "mergeable", "description"] as const;
/** dod（BTL-318，老库里有过叫 evidence 的旧条件，所以不用那个名字）不在策略开关里：ticket 有验收条件时才出现，关不掉。 */
export type ReadinessKey = (typeof READINESS_KEYS)[number] | "dod";

/** pass 满足；fail 不满足；unknown 还不知道（不算就绪）；off 没开（这条不算）。 */
export type ConditionState = "pass" | "fail" | "unknown" | "off";

export interface ReadinessCondition {
  key: ReadinessKey;
  state: ConditionState;
  /** 一句话，按界面语言。 */
  detail: string;
}

export interface Readiness {
  ready: boolean;
  conditions: ReadinessCondition[];
  /** 不满足（fail / unknown）的那几条。 */
  missing: { key: ReadinessKey; state: "fail" | "unknown"; detail: string }[];
}

// ---------------------------------------------------------------- 风险（设计 §5）

export const RISK_LEVELS = ["low", "medium", "high"] as const;
export type RiskLevel = (typeof RISK_LEVELS)[number];
export const riskRank = (l: RiskLevel): number => RISK_LEVELS.indexOf(l);
export const RISK_RULES_VERSION = 2;

export const RISK_RULES = [
  "migration", "auth", "public_api", "config", "ci_config", "large_diff", "multi_repo", "check_warnings", "ticket_type", "low", "default",
] as const;
export type RiskRule = (typeof RISK_RULES)[number];

export interface RiskReason {
  rule: RiskRule;
  level: RiskLevel;
  files?: string[];
  detail: string;
}

export interface Risk {
  level: RiskLevel;
  reasons: RiskReason[];
}

// ---------------------------------------------------------------- 一个 PR 的全部评估（ticket 页的 Review tab、总控的 pr_assessment）

export interface PrAssessmentView {
  prId: number;
  url: string;
  number: number;
  title: string | null;
  target: ReviewTarget | null;
  state: "open" | "merged" | "closed";
  draft: boolean;
  readiness: (Readiness & { headSha: string | null; computedAt: number }) | null;
  risk: (Risk & { headSha: string | null; computedAt: number; rulesVersion: number }) | null;
  /** 这个 PR 最近一次提交的证据（submit_evidence）。 */
  evidence: EvidenceItem[];
}

export interface TicketAssessmentView {
  ticketKey: string;
  prs: PrAssessmentView[];
}

/** 「进度」页的待 review 清单一行（设计 §10）。 */
export interface ReviewQueueItem {
  prId: number;
  ticketKey: string;
  url: string;
  number: number;
  title: string | null;
  repoSlug: string;
  risk: RiskLevel | null;
  ready: boolean | null;
  missing: { key: ReadinessKey; state: "fail" | "unknown"; detail: string }[];
  openedAt: number | null;
}

/** 待 review 排序：未就绪在前 → 风险高在前 → 等得久在前。只改排序。 */
export function reviewQueueOrder(a: ReviewQueueItem, b: ReviewQueueItem): number {
  const notReady = (x: ReviewQueueItem) => (x.ready === true ? 0 : 1);
  const rank = (x: ReviewQueueItem) => (x.risk === null ? 1 : riskRank(x.risk));
  return notReady(b) - notReady(a) || rank(b) - rank(a) || (a.openedAt ?? Infinity) - (b.openedAt ?? Infinity) || a.prId - b.prId;
}
