import { REVIEW_MAX_ROUNDS, type ReviewState } from "../../shared/independent-review";
import type { IndependentReviewRow } from "../db/independent-reviews-repo";

/** 一个仓库里 ticket 分支现在的样子。 */
export interface HeadState {
  /** 分支指着的提交；读不出来为空串。 */
  sha: string;
  /** 有没提交的改动。 */
  dirty: boolean;
  /** 相对目标分支有没有改动；看不出来为 null。 */
  changed: boolean | null;
}

export interface RepoVerdict {
  state: ReviewState;
  /** 开 PR 之前这一步，这个仓库算不算过了。 */
  settled: boolean;
  /** 用户点了「再审」：不等 session 停下，马上开。 */
  asked: boolean;
  /** 这个状态说的是哪一份审查；没有为 null。 */
  row: IndependentReviewRow | null;
  round: number;
  max: number;
}

/**
 * 一个仓库的审查到哪一步了（BTL-325）。只看库里的记录和分支现在的提交：
 * - 现在的提交上有一份审完、没有「必须修」的，才算过；有新提交要重审。
 * - 审完 REVIEW_MAX_ROUNDS 轮还有「必须修」、或者后来又有新提交，等用户定（放行，或者再审一轮）。没审成的不算一轮。
 * - 没审成（额度、内存、超时……）：最后由人来合的流程跳过并写明原因（只管这一个提交）；总控合的流程等用户定。
 * - 这个仓库的 PR 已经开了：这一步不退回去，也不自动重审。
 */
export function judgeReview(i: { rows: readonly IndependentReviewRow[]; head: HeadState | undefined; prOpen: boolean; skippable: boolean }): RepoVerdict {
  const { rows, head, prOpen } = i;
  const last = rows[rows.length - 1] ?? null;
  const done = rows.filter((r) => r.status === "done");
  const max = REVIEW_MAX_ROUNDS + done.filter((r) => r.decision === "again").length;
  const out = (state: ReviewState, settled: boolean, row: IndependentReviewRow | null, asked = false): RepoVerdict => ({ state, settled: settled || prOpen, asked, row, round: done.length, max });

  if (last?.status === "running") return out("running", false, last);
  if (prOpen) {
    if (last?.decision === "again") return out("due", true, last, true);
    if (last?.status === "failed") return out("skipped", true, last);
    return out(last && last.must > 0 && last.decision !== "allow" ? "must_fix" : "passed", true, last);
  }
  // 审完以后用户放行的：这个仓库开 PR 之前不用再审。
  if (done.some((r) => r.decision === "allow")) return out("passed", true, last);
  // 还没读过分支（刚启动）：先按最近审过的那个提交算。
  const sha = head ? head.sha : (last?.sha ?? null);
  const mine = rows.filter((r) => r.sha === sha).pop() ?? null;
  if (mine?.status === "done") {
    if (mine.must === 0) return out("passed", true, mine);
    if (mine.decision === "again") return out("due", false, mine, true);
    return out(done.length >= max ? "needs_user" : "must_fix", false, mine);
  }
  if (mine) {
    if (mine.decision === "again") return out("due", false, mine, true);
    return i.skippable || mine.decision === "allow" ? out("skipped", true, mine) : out("needs_user", false, mine);
  }
  if (head?.changed === false) return out("passed", true, null);
  if (done.length >= max) return out("needs_user", false, last);
  // 先等 session 提交；一直不提交的，IndependentReviews 会按已经提交的审（有的改动本来就不该提交）。
  if (head?.dirty) return out("dirty", false, last);
  return out("due", false, last, last?.decision === "again");
}
