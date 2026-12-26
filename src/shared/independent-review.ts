// 独立审查（BTL-325）：Shipherd 另开的只读审查者对一个提交给的结果。主进程和渲染进程共用。

/** 最多审几轮（一轮 = 审完一个提交，没审成的不算）。用户说「再审一轮」时加一。 */
export const REVIEW_MAX_ROUNDS = 3;

/** must：必须修，这一步过不了；should：建议，不拦。 */
export type ReviewSeverity = "must" | "should";

export interface ReviewFinding {
  file: string;
  line: number | null;
  severity: ReviewSeverity;
  what: string;
  fix: string;
}

export type IndependentReviewStatus = "running" | "done" | "failed";

export const REVIEW_FAIL_REASONS = ["limit", "memory", "timeout", "no_claude", "git", "bad_output", "error"] as const;
/** 没审成的原因：额度、内存、超时、找不到 claude、读不出改动、输出不对、其他。 */
export type ReviewFailReason = (typeof REVIEW_FAIL_REASONS)[number];

export const REVIEW_DECISIONS = ["allow", "again"] as const;
/** 用户的决定：allow 这个仓库不用再审了；again 再审一轮。 */
export type ReviewDecision = (typeof REVIEW_DECISIONS)[number];
export const isReviewDecision = (v: unknown): v is ReviewDecision => typeof v === "string" && (REVIEW_DECISIONS as readonly string[]).includes(v);

/**
 * 一个仓库现在的审查情况：
 * running 正在审；due 该审了（马上开）；dirty 有没提交的改动，等提交；passed 过了；must_fix 等 session 修；
 * skipped 没审成、跳过了；needs_user 等用户定（超过上限，或者没审成又不能跳过）。
 */
export type ReviewState = "running" | "due" | "dirty" | "passed" | "must_fix" | "skipped" | "needs_user";

/** ticket 概况里的一行（一个仓库一行）。 */
export interface IndependentReviewView {
  repoId: number;
  repo: string;
  state: ReviewState;
  /** 最近一份审查的 id，用户的决定带着它回来；还没审过为 null。 */
  id: number | null;
  /** 审的是哪个提交。 */
  sha: string | null;
  /** 审过之后又有新提交（PR 开了以后不再重审）。 */
  outdated: boolean;
  /** 审完了几轮、最多几轮。 */
  round: number;
  maxRounds: number;
  must: number;
  should: number;
  summary: string;
  findings: ReviewFinding[];
  model: string | null;
  reason: ReviewFailReason | null;
  detail: string | null;
  decision: ReviewDecision | null;
  at: number | null;
}
