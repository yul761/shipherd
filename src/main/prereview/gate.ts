// 预审和对外动作的先后（BTL-296）：这个提交的预审还没出结果、结果没送到时，先别标 ready、先别请 Copilot review；
// 开 PR 时还有没答复的建议项，拦一次、列出来（shouldBlocks 打开时真拦）。合并闸门（gh 命令）和 Shipherd 自己的路径（栈、流程）共用。
import { shouldLabel, unansweredShould, type PreReviewPauseReason, type ReviewTarget } from "../../shared/prereview";
import { isDeliverable, type PreReviewRepo, type PreReviewRow } from "../db/prereview-repo";
import { DELIVERY_MAX_VIOLATIONS, violationLine } from "./delivery";
import type { Lang } from "./model";
import { PRE_REVIEW_DELIVERY_MS, REASON } from "./service";

/** 门的回答：拦（shownId：建议项拦一次时的那次预审，真拦下了才记）、放行但要说一句、或者什么都不说。 */
export type PreReviewVerdict = { deny: string; shownId?: number } | { note: string } | null;

/** 门看的动作：标 ready、请 Copilot review、开 PR。 */
export type GatedAct = "ready" | "review" | "open";

/** 谁要做：session id；Shipherd 自己（栈、流程半自动请 review）是 "shipherd"；认不出是 null。 */
export type Requester = string | "shipherd" | null;

/** 停到这些原因时只提醒、不拦（额度、熔断、手动暂停，和不在预审时段：都可能停很久）；等用户闲下来、内存紧这类很快会走的照样拦。 */
const WARN_ONLY: ReadonlySet<PreReviewPauseReason> = new Set(["manual", "cost", "quota", "outside_hours"]);

export interface PreReviewGateDeps {
  repo: Pick<PreReviewRepo, "latestFor" | "shouldAnswers" | "shouldGateShown" | "markShouldGateShown" | "hasOpenFor" | "hasAny" | "latestDoneOnBranch">;
  slugOf(repoPath: string): Promise<string | null>;
  /** 分支在这个仓库里的提交；读不到 null。 */
  headSha(repoPath: string, branch: string): Promise<string | null>;
  /** 这个 ticket 开着预审（和 PreReviewService 同一个开关）。 */
  enabled(ticketKey: string | null): boolean;
  /** 仓库的 readiness.shouldBlocks。 */
  shouldBlocks(repoSlug: string): boolean;
  /** 排着队的这一次为什么停着（PreReviewStatusService.placeOf）；没停、不在队里是 null。 */
  pausedWhy(preReviewId: number): PreReviewPauseReason | null;
  /** 两个 session id 是不是同一个 session（resume 换过 id 也算）。 */
  sameSession(a: string, b: string): boolean;
  now(): number;
  lang(): Lang;
}

const ACT = {
  zh: { ready: "标 ready", review: "请 Copilot review", open: "开 PR" },
  en: { ready: "mark the PR ready", review: "ask Copilot for a review", open: "open the PR" },
} as const;


const MSG = {
  zh: {
    pending: (act: string, sha: string, running: boolean) =>
      `先别${act}：这个提交（${sha}）的预审还${running ? "在跑" : "在排队"}。等结果送来、处理完再${act}；结果会自己送到，不用轮询。`,
    undelivered: (act: string, sha: string) => `先别${act}：这个提交（${sha}）的预审出结果了，但还没送到你这里。先调 pre_review_result（sha 填 ${sha}）看结果、处理完，再${act}。`,
    undeliveredOther: (act: string, sha: string) => `提醒：这个提交（${sha}）的预审结果还没送到负责它的 session。这次不拦你${act}，但最好等它处理完结果。`,
    paused: (act: string, sha: string, why: string) => `提醒：这个提交（${sha}）的预审停着（${why}），这次不拦你${act}。预审恢复后结果还会送来，到时再处理。`,
    should: (sha: string, lines: string[], more: number, blocks: boolean, earlier: boolean) =>
      [
        earlier
          ? `先别开 PR：当前提交的预审还没出结果，这个分支上一次预审（提交 ${sha}）还有 ${lines.length + more} 条建议项没答复：`
          : `先别开 PR：这个提交（${sha}）的预审还有 ${lines.length + more} 条建议项没答复：`,
        ...lines,
        ...(more > 0 ? [`- 还有 ${more} 条，pre_review_result（sha 填 ${sha}）里看全部`] : []),
        `用 pre_review_respond（sha 填 ${sha}）逐条答复（fixed，或者 declined 写上为什么不改），再开 PR。`,
        blocks ? "这个仓库设了建议项也要处理（shouldBlocks），答复完才放行。" : "不想答的话把同一条命令原样再跑一次，会放行。",
      ].join("\n"),
    shouldOther: (sha: string, n: number) => `提醒：这个提交（${sha}）的预审还有 ${n} 条建议项，负责它的 session 还没答复。`,
  },
  en: {
    pending: (act: string, sha: string, running: boolean) =>
      `Don't ${act} yet: the pre-review of this commit (${sha}) is still ${running ? "running" : "queued"}. Wait for the result, deal with it, then ${act}. The result comes to you by itself; no need to poll.`,
    undelivered: (act: string, sha: string) => `Don't ${act} yet: the pre-review of this commit (${sha}) has a result that hasn't reached you. Call pre_review_result (sha: ${sha}), deal with it, then ${act}.`,
    undeliveredOther: (act: string, sha: string) => `Heads-up: the pre-review result of this commit (${sha}) hasn't reached the session it's for. Not stopping you from trying to ${act}, but it's better to wait until that session has dealt with it.`,
    paused: (act: string, sha: string, why: string) => `Heads-up: the pre-review of this commit (${sha}) is paused (${why}), so this time you can ${act}. The result still comes once it resumes; deal with it then.`,
    should: (sha: string, lines: string[], more: number, blocks: boolean, earlier: boolean) =>
      [
        earlier
          ? `Don't open the PR yet: this commit's pre-review has no result yet, and the branch's last pre-review (commit ${sha}) has ${lines.length + more} should items you haven't answered:`
          : `Don't open the PR yet: the pre-review of this commit (${sha}) has ${lines.length + more} should items you haven't answered:`,
        ...lines,
        ...(more > 0 ? [`- ${more} more; see them all with pre_review_result (sha: ${sha})`] : []),
        `Answer each one with pre_review_respond (sha: ${sha}; fixed, or declined with why), then open the PR.`,
        blocks ? "This repository treats should items as blocking (shouldBlocks): the PR opens once they are answered." : "If you'd rather not answer, run the same command again unchanged and it goes through.",
      ].join("\n"),
    shouldOther: (sha: string, n: number) => `Heads-up: the pre-review of this commit (${sha}) has ${n} should items its session hasn't answered yet.`,
  },
};

export class PreReviewGate {
  constructor(private readonly d: PreReviewGateDeps) {}

  /** 有没有任何预审（便宜，不碰 git）：一次都没有时开 PR 不用找仓库、读分支。 */
  inUse(): boolean {
    return this.d.repo.hasAny();
  }

  /** 这个仓库有没有门要看的预审（便宜）：没有就不用调 gh 读 PR。读不出 slug 时当作有（交给后面细查）。 */
  async watching(repoPath: string): Promise<boolean> {
    const slug = await this.d.slugOf(repoPath);
    return slug === null || this.d.repo.hasOpenFor(slug, this.d.now() - PRE_REVIEW_DELIVERY_MS);
  }

  /** 这份代码（已知提交）现在能不能标 ready、请 review。 */
  async review(t: { repoPath: string; branch: string; headSha: string | null }, act: "ready" | "review", who: Requester): Promise<PreReviewVerdict> {
    const target = await this.target(t);
    return target ? this.reviewAt(target, act, who) : null;
  }

  /**
   * 开 PR：act 是这次开 PR 顺带的动作（不是 draft 等于直接 ready；--reviewer 带 Copilot 等于请 review；draft 又没请 Copilot 是 null），
   * 有就先按它看；再看建议项。
   * 建议项拦一次的记录（shownId）由调用方在真把这次拦下交给 session 以后调 shown 记下（超时放行的不算）。
   */
  async prOpen(t: { repoPath: string; branch: string }, act: "ready" | "review" | null, who: Requester): Promise<PreReviewVerdict> {
    const target = await this.target({ ...t, headSha: null });
    if (!target) return null;
    const first = act === null ? null : this.reviewAt(target, act, who);
    if (first && "deny" in first) return first;
    const should = this.shouldAt(target, who);
    if (should && "deny" in should) return should;
    const notes = [first, should].flatMap((v) => (v && "note" in v ? [v.note] : []));
    return notes.length > 0 ? { note: notes.join("\n") } : null;
  }

  /** 建议项那次拦真交给 session 了：记下，同一次预审下回放行（重启后也认）。 */
  shown(preReviewId: number): void {
    this.d.repo.markShouldGateShown(preReviewId, this.d.now());
  }

  private async target(t: { repoPath: string; branch: string; headSha: string | null }): Promise<ReviewTarget | null> {
    const repoSlug = await this.d.slugOf(t.repoPath);
    if (repoSlug === null) return null;
    const headSha = t.headSha ?? (await this.d.headSha(t.repoPath, t.branch));
    return headSha ? { repoSlug, branch: t.branch, headSha } : null;
  }

  private m() {
    const lang = this.d.lang();
    return { msg: MSG[lang], act: ACT[lang], why: REASON[lang] };
  }

  /** 收这次结果的 session 是不是要做这件事的那个：Shipherd 自己的路径也按「结果还没被处理」算。 */
  private isRecipient(row: PreReviewRow, who: Requester): boolean {
    if (who === "shipherd") return true;
    return who !== null && row.sessionId !== null && this.d.sameSession(row.sessionId, who);
  }

  private reviewAt(target: ReviewTarget, act: "ready" | "review", who: Requester): PreReviewVerdict {
    // 每次都现读：排队、跑完、送到随时在变。
    const row = this.d.repo.latestFor(target);
    if (!row || !this.d.enabled(row.ticketKey)) return null;
    const { msg, act: acts, why } = this.m();
    const sha = target.headSha.slice(0, 7);
    if (row.status === "queued" || row.status === "running") {
      const paused = row.status === "queued" ? this.d.pausedWhy(row.id) : null;
      if (paused !== null && WARN_ONLY.has(paused)) return { note: msg.paused(acts[act], sha, why[paused]) };
      return { deny: msg.pending(acts[act], sha, row.status === "running") };
    }
    if (!isDeliverable(row) || row.deliveredAt !== null || row.sessionId === null) return null;
    // 送不到了（过了送达期限）：不再等。
    if (row.finishedAt !== null && this.d.now() - row.finishedAt > PRE_REVIEW_DELIVERY_MS) return null;
    return this.isRecipient(row, who) ? { deny: msg.undelivered(acts[act], sha) } : { note: msg.undeliveredOther(acts[act], sha) };
  }

  private shouldAt(target: ReviewTarget, who: Requester): PreReviewVerdict {
    // 当前提交的预审跑完了才看它（新结果取代旧的）；没预审过、还在排队或在跑、失败了，都沿用这个分支上一次跑完的预审：
    // 换个提交、交了证据趁排队开 PR，都绕不过没答复的建议项。
    const exact = this.d.repo.latestFor(target);
    const row = exact?.status === "done" ? exact : this.d.repo.latestDoneOnBranch(target);
    if (!row || !this.d.enabled(row.ticketKey)) return null;
    const open = unansweredShould(row.violations, this.d.repo.shouldAnswers(row.id));
    if (open.length === 0) return null;
    const { msg } = this.m();
    // 答复要按那次预审的提交来（pre_review_respond 的 sha）。
    const sha = row.target.headSha.slice(0, 7);
    const blocks = this.d.shouldBlocks(target.repoSlug);
    // 不真拦（shouldBlocks 关着）时「拦一次」是给负责的 session 看的：别的 session、Shipherd 自己的路径（栈开 PR）只提醒。
    if (!blocks && (who === "shipherd" || !this.isRecipient(row, who))) return { note: msg.shouldOther(sha, open.length) };
    if (!blocks && this.d.repo.shouldGateShown(row.id) !== null) return null;
    const lines = open.slice(0, DELIVERY_MAX_VIOLATIONS).map((s) => `- ${shouldLabel(s.item)} ${violationLine(s.violation)}`);
    const deny = msg.should(sha, lines, open.length - lines.length, blocks, row !== exact);
    return blocks ? { deny } : { deny, shownId: row.id };
  }
}
