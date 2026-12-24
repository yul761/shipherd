// 就绪度和风险（设计 §7.1、§9）：读 PR 行、评论、闸门、策略 → 算 → 写表（内容没变不写）→ 判定变化时发事件。
// 只对 open 的 PR 算；合并、关闭以后留着最后一次的结果。
import type { AssessRepo } from "../db/assess-repo";
import type { TicketPr } from "../db/ticket-prs-repo";
import type { PrNotify } from "../notify/claims";
import type { PrReview, PrStatus } from "../tickets/gh";
import type { ResolvedPrPolicy } from "../../shared/pr-policy";
import type { EvidenceItem } from "../../shared/evidence";
import { RISK_RULES_VERSION, reviewQueueOrder, type DiffFile, type PrAssessmentView, type ReviewQueueItem, type Risk, type TicketAssessmentView } from "../../shared/assess";
import { computeReadiness, type Lang, type ReadinessInput } from "./readiness";
import { computeRisk, type RiskInput } from "./risk";
import { inferTicketType } from "./ticket-type";

/** 读 PR 时顺带记下的、表里没有的东西（描述原文、review）。只在内存里。 */
interface Seen {
  headSha: string;
  body: string | null;
  author: string;
  reviews: PrReview[];
}

export interface AssessmentDeps {
  prs: { get(id: number): TicketPr | null; byTicket(key: string): TicketPr[]; all(): TicketPr[] };
  repo: AssessRepo;
  /** 提交过的证据（submit_evidence）：评估里带给总控和界面。 */
  evidence: { latestForPr(prId: number): EvidenceItem[] };
  policy(slug: string): ResolvedPrPolicy;
  /** 验收条件的证据齐不齐（BTL-318）；total 为 0 = 这个 ticket 没有验收条件。 */
  dod?(ticketKey: string): { met: number; total: number };
  /** 评论闭环开着时：还没处理完的评论数；关着返回 null（退回看 review 状态）。 */
  openCommentItems(prId: number): number | null;
  /** 合并总控在让这个 PR 等别人。 */
  waitingOnGate(pr: TicketPr): boolean;
  /** 改动文件（worktree 里算，不行就走 GitHub compare）；拿不到为 null。 */
  files(pr: TicketPr): Promise<DiffFile[] | null>;
  /** PR 刚变成可以合并：手机通知用（claims 按 head 去重）。 */
  signal(n: PrNotify): void;
  lang(): Lang;
  changed(): void;
  now(): number;
  log(msg: string, err?: unknown): void;
}

const isBot = (login: string): boolean => /\[bot\]$|^copilot/i.test(login) || login.toLowerCase().endsWith("-bot");

/** 评论闭环关着时的口径：非作者、非 bot 的人最后一次表态是 CHANGES_REQUESTED 的人数。 */
export function openChangeRequests(reviews: readonly PrReview[], author: string): number {
  const last = new Map<string, PrReview["state"]>();
  for (const r of [...reviews].sort((a, b) => a.submittedAt - b.submittedAt)) {
    if (!r.author || r.author === author || isBot(r.author)) continue;
    if (r.state === "APPROVED" || r.state === "CHANGES_REQUESTED" || r.state === "DISMISSED") last.set(r.author, r.state);
  }
  return [...last.values()].filter((s) => s === "CHANGES_REQUESTED").length;
}

const ciOf = (pr: TicketPr | null): RiskInput["ci"] => (pr?.ci === "passing" || pr?.ci === "failing" || pr?.ci === "pending" ? pr.ci : null);

export class AssessmentService {
  private readonly seen = new Map<number, Seen>();
  private readonly filesCache = new Map<number, { headSha: string; files: DiffFile[] }>();
  private readonly running = new Map<number, Promise<void>>();

  constructor(private readonly d: AssessmentDeps) {}

  /**
   * onPrRead：记下描述和 review（只在内存里），然后重算。
   * ticket 有验收条件时，它别的开着的 PR 也重算：证据齐不齐是整个 ticket 一起看的，这个 PR 换了提交会影响它们。
   */
  observe(rows: readonly TicketPr[], pr: PrStatus): Promise<void> {
    for (const r of rows) this.seen.set(r.id, { headSha: pr.headSha, body: pr.body === undefined ? null : pr.body, author: pr.author, reviews: pr.reviews });
    const ids = new Set(rows.map((r) => r.id));
    for (const key of new Set(rows.map((r) => r.ticketKey))) {
      if (this.dodOf(key)) for (const p of this.d.prs.byTicket(key)) if (p.state === "open") ids.add(p.id);
    }
    return Promise.all([...ids].map((id) => this.assess(id))).then(() => undefined);
  }

  /** 一个 PR 的全部评估（ticket 页的 Review tab、总控的 pr_assessment）：表里存的就绪、风险和提交过的证据。 */
  view(pr: TicketPr): PrAssessmentView {
    const readiness = this.d.repo.readiness(pr.id);
    const risk = this.d.repo.risk(pr.id);
    return {
      prId: pr.id, url: pr.url, number: pr.number, title: pr.title, state: pr.state, draft: pr.isDraft,
      target: pr.headSha && pr.headBranch ? { repoSlug: pr.slug, branch: pr.headBranch, headSha: pr.headSha } : null,
      readiness: readiness && { ready: readiness.ready, conditions: readiness.conditions, missing: readiness.missing, headSha: readiness.headSha, computedAt: readiness.computedAt },
      risk: risk && { level: risk.level, reasons: risk.reasons, headSha: risk.headSha, computedAt: risk.computedAt, rulesVersion: risk.rulesVersion },
      evidence: this.d.evidence.latestForPr(pr.id),
    };
  }

  /** ticket 页的 Review tab：每个 PR 一块。 */
  ticketView(ticketKey: string): TicketAssessmentView {
    return { ticketKey, prs: this.d.prs.byTicket(ticketKey).map((p) => this.view(p)) };
  }

  /** 「进度」页的待 review：开着、非草稿的 PR，按 未就绪 → 风险高 → 等得久 排。 */
  queue(): ReviewQueueItem[] {
    const open = this.d.prs.all().filter((p) => p.state === "open" && !p.isDraft);
    const sums = this.d.repo.summaries(open.map((p) => p.id));
    return open
      .map((p): ReviewQueueItem => {
        const s = sums.get(p.id);
        return {
          prId: p.id, ticketKey: p.ticketKey, url: p.url, number: p.number, title: p.title, repoSlug: p.slug, risk: s?.risk ?? null,
          ready: s?.ready ?? null, missing: s?.missing ?? [], openedAt: p.openedAt,
        };
      })
      .sort(reviewQueueOrder);
  }

  private dodOf(ticketKey: string): ReadinessInput["dod"] {
    const v = this.d.dod?.(ticketKey);
    return v && v.total > 0 ? { met: v.met, total: v.total } : null;
  }

  private riskInput(pr: TicketPr, files: DiffFile[]): RiskInput {
    const policy = this.d.policy(pr.slug);
    const openRepos = new Set(this.d.prs.byTicket(pr.ticketKey).filter((p) => p.state === "open").map((p) => p.slug));
    openRepos.add(pr.slug);
    return {
      files,
      openRepoCount: openRepos.size,
      ci: ciOf(pr),
      ticketType: inferTicketType(pr.labels, pr.headBranch, policy.risk.types),
    };
  }

  /** 算这个 PR 的风险（不写表）。 */
  riskOf(input: RiskInput, slug: string): Risk & { stats: ReturnType<typeof computeRisk>["stats"] } {
    return computeRisk(input, this.d.policy(slug).risk);
  }

  /** 同一个 PR 同时只算一次；算的时候又来了请求，算完再算一次。 */
  assess(prId: number): Promise<void> {
    const cur = this.running.get(prId);
    if (cur) return cur.then(() => this.assess(prId));
    const p = this.doAssess(prId)
      .catch((e: unknown) => this.d.log(`assessment of PR ${prId} failed`, e))
      .finally(() => this.running.delete(prId));
    this.running.set(prId, p);
    return p;
  }

  /** 策略改了、开关改了：全部开着的 PR 重算。 */
  async assessAll(prIds: readonly number[]): Promise<void> {
    for (const id of prIds) await this.assess(id);
  }

  private async filesFor(pr: TicketPr): Promise<DiffFile[] | null> {
    const c = this.filesCache.get(pr.id);
    if (c && c.headSha === pr.headSha) return c.files;
    const files = await this.d.files(pr);
    if (files && pr.headSha) this.filesCache.set(pr.id, { headSha: pr.headSha, files });
    return files;
  }

  private async doAssess(prId: number): Promise<void> {
    const pr = this.d.prs.get(prId);
    if (!pr || pr.state !== "open") return;
    const policy = this.d.policy(pr.slug);
    const lang = this.d.lang();
    const seen = this.seen.get(pr.id);
    const items = this.d.openCommentItems(pr.id);
    const openComments = items !== null ? items : seen ? openChangeRequests(seen.reviews, seen.author) : null;

    const rIn: ReadinessInput = {
      ci: ciOf(pr),
      openComments,
      mergeable: pr.mergeable === "mergeable" ? "MERGEABLE" : pr.mergeable === "conflicting" ? "CONFLICTING" : pr.mergeable === "unknown" ? "UNKNOWN" : null,
      waitingOnGate: this.d.waitingOnGate(pr),
      description: seen ? seen.body : undefined,
      dod: this.dodOf(pr.ticketKey),
    };
    const readiness = computeReadiness(rIn, policy.readiness, lang);

    const files = await this.filesFor(pr);
    const now = this.d.now();
    let changed = false;
    const r1 = this.d.repo.setReadiness(pr.id, pr.headSha, readiness, now);
    changed ||= r1.changed;
    if (r1.changed && readiness.ready && r1.before !== true && pr.headSha) {
      this.d.signal({ kind: "pr_ready", pr: { id: pr.id, ticketKey: pr.ticketKey, slug: pr.slug, number: pr.number, headSha: pr.headSha } });
    }
    if (files) {
      const input = this.riskInput(pr, files);
      const risk = this.riskOf(input, pr.slug);
      const inputs = {
        ci: input.ci, ticketType: input.ticketType, openRepoCount: input.openRepoCount,
        lines: risk.stats.lines, files: risk.stats.files, generated: risk.stats.generated,
      };
      const r2 = this.d.repo.setRisk(pr.id, pr.headSha, { level: risk.level, reasons: risk.reasons }, inputs, RISK_RULES_VERSION, now);
      changed ||= r2.changed;
    }
    if (changed) this.d.changed();
  }
}
