import type { IndependentReviewView, ReviewDecision, ReviewFinding } from "../../shared/independent-review";
import type { Ticket, TicketRepo } from "../../shared/types";
import type { IndependentReviewsRepo } from "../db/independent-reviews-repo";
import { judgeReview, type HeadState, type RepoVerdict } from "./review-rules";
import type { ReviewOutcome } from "./reviewer";

/** 闸门等读 git 最多多久：hook 那边几秒内没答复就放行了。 */
const GATE_READ_MS = 2_000;
/** 有没提交的改动时等 session 提交多久；过了就按已经提交的审（有的改动本来就不该提交）。 */
export const DIRTY_WAIT_MS = 5 * 60_000;

/** 独立审查（BTL-325）要外面给的：存储、读分支、session 忙不忙、开一个审查者。 */
export interface ReviewPort {
  repo: Pick<IndependentReviewsRepo, "forTicket" | "claim" | "finish" | "fail" | "decide" | "dropInterrupted" | "waitingKeys">;
  head(t: Ticket, r: TicketRepo): Promise<HeadState>;
  /** 只读分支指着的提交（一条 git，快）；读不出来为空串。 */
  sha(t: Ticket, r: TicketRepo): Promise<string>;
  /** 这个 ticket 的 session 正在干活。 */
  busy(ticketKey: string): boolean;
  run(t: Ticket, r: TicketRepo, sha: string): Promise<ReviewOutcome>;
}

export interface RepoReview {
  repo: TicketRepo;
  name: string;
  verdict: RepoVerdict;
  /** 审过以后分支上又有新提交。 */
  outdated: boolean;
}

interface Hooks {
  now(): number;
  log(msg: string, err?: unknown): void;
  onChange(): void;
  /** 一份审查写回了：这个 ticket 重新判断。 */
  settled(ticketKey: string): void;
}

const nameOf = (path: string): string => path.split(/[\\/]/).filter(Boolean).pop() ?? path;

/** 按 ticket 的每个仓库管审查：读分支、判断到哪了、开审查者、写回。流程的顺序由 WorkflowService 管。 */
export class IndependentReviews {
  /** 每个仓库的分支上次读到的样子（只在内存里，重启后第一次判断时重读）。 */
  private readonly heads = new Map<number, HeadState>();

  /** 第几次读；记下的是第几次读到的：先开始的读得慢、后写回，不能盖掉新的。 */
  private seq = 0;
  private readonly applied = new Map<number, number>();
  /** 有没提交的改动、在等 session 提交的：等的是哪个提交，从什么时候开始。 */
  private readonly dirtySince = new Map<number, { sha: string; at: number }>();

  constructor(private readonly port: ReviewPort, private readonly h: Hooks) {}

  /** 重新读每个仓库的分支。 */
  async refresh(t: Ticket): Promise<void> {
    await Promise.all(t.repos.map((r) => this.read(t, r, ++this.seq)));
  }

  private async read(t: Ticket, r: TicketRepo, n: number): Promise<void> {
    let next: HeadState;
    try {
      next = await this.port.head(t, r);
    } catch (e) {
      this.h.log(`independent review: reading ${t.key} in ${r.repoPath} failed`, e);
      next = { sha: "", dirty: false, changed: null };
    }
    this.apply(r.id, next, n);
  }

  private apply(repoId: number, next: HeadState, n: number): void {
    if (n < (this.applied.get(repoId) ?? 0)) return;
    this.applied.set(repoId, n);
    const prev = this.heads.get(repoId);
    this.heads.set(repoId, next);
    if (prev && (prev.sha !== next.sha || prev.dirty !== next.dirty || prev.changed !== next.changed)) this.h.onChange();
  }

  /**
   * 闸门用：先只读分支指着的提交，和上次读到的一样就用上次的；不一样再读全，来不及就当成「改了、还没审过」。
   * 连提交都没来得及读出来返回 false：不能按上次的放行。
   */
  async refreshForGate(t: Ticket): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<null>((r) => (timer = setTimeout(() => r(null), GATE_READ_MS)));
    try {
      const all = await Promise.all(t.repos.map(async (r) => {
        const n = ++this.seq;
        const sha = await Promise.race([this.port.sha(t, r).catch(() => ""), late]);
        if (sha === null) return false;
        if (this.heads.get(r.id)?.sha === sha) return true;
        if ((await Promise.race([this.read(t, r, n).then(() => true), late])) === null) this.apply(r.id, { sha, dirty: false, changed: null }, n);
        return true;
      }));
      return all.every(Boolean);
    } finally {
      clearTimeout(timer);
    }
  }

  reviews(t: Ticket, prRepos: ReadonlySet<number>, skippable: boolean): RepoReview[] {
    const rows = this.port.repo.forTicket(t.key);
    return [...t.repos].sort((a, b) => a.id - b.id).map((repo) => {
      const head = this.heads.get(repo.id);
      const verdict = judgeReview({ rows: rows.filter((r) => r.repoId === repo.id), head, prOpen: prRepos.has(repo.id), skippable });
      const outdated = verdict.row !== null && verdict.row.status !== "running" && head !== undefined && head.sha !== "" && head.sha !== verdict.row.sha;
      return { repo, name: nameOf(repo.repoPath), verdict, outdated };
    });
  }

  /** 分支上次读到的提交；没读过、读不出来为 null。 */
  sha(repoId: number): string | null {
    return this.heads.get(repoId)?.sha || null;
  }

  hasAny(ticketKey: string): boolean {
    return this.port.repo.forTicket(ticketKey).length > 0;
  }

  /**
   * 该审的开起来：先占一行，再脱开跑，跑完写回。返回开了几份。
   * when：asked 只开用户点了「再审」的；idle 是 session 停着，没提交的改动先等一会儿；now 是要开 PR 了，按已经提交的审。
   */
  start(t: Ticket, list: readonly RepoReview[], when: "asked" | "idle" | "now"): number {
    let n = 0;
    for (const { repo, verdict } of list) {
      const head = this.heads.get(repo.id);
      if (!head || (verdict.state !== "due" && verdict.state !== "dirty") || (when === "asked" && !verdict.asked)) continue;
      if (verdict.state === "dirty" && when !== "now" && !this.waitedForCommit(t.key, repo.id, head.sha)) continue;
      const row = this.port.repo.claim(t.key, repo.id, head.sha, this.h.now());
      if (!row) continue;
      n++;
      this.h.log(`independent review: ${t.key} ${nameOf(repo.repoPath)} at ${head.sha.slice(0, 7) || "(unreadable)"} started`);
      void this.finish(t, repo, row.id, head.sha);
    }
    if (n > 0) this.h.onChange();
    return n;
  }

  /** 等 session 提交等够了没有；第一次问时开始计时，到点再判断一次。 */
  private waitedForCommit(ticketKey: string, repoId: number, sha: string): boolean {
    const since = this.dirtySince.get(repoId);
    if (since?.sha === sha) return this.h.now() - since.at >= DIRTY_WAIT_MS;
    this.dirtySince.set(repoId, { sha, at: this.h.now() });
    setTimeout(() => this.h.settled(ticketKey), DIRTY_WAIT_MS + 1_000).unref?.();
    return false;
  }

  private async finish(t: Ticket, repo: TicketRepo, id: number, sha: string): Promise<void> {
    let o: ReviewOutcome;
    try {
      o = sha === "" ? { kind: "failed", reason: "git", detail: null } : await this.port.run(t, repo, sha);
    } catch (e) {
      o = { kind: "failed", reason: "error", detail: e instanceof Error ? e.message.split("\n")[0] : String(e) };
    }
    // Shipherd 正在退出：留着 running，下次启动删掉重审。
    if (o.kind === "aborted") return;
    try {
      const wrote = o.kind === "done" ? this.port.repo.finish(id, o.result, this.h.now()) : this.port.repo.fail(id, o.reason, o.detail, this.h.now());
      if (!wrote) return;
      this.h.log(`independent review: ${t.key} ${nameOf(repo.repoPath)} at ${sha.slice(0, 7)} ${o.kind === "done" ? `done, ${o.result.findings.filter((f) => f.severity === "must").length} must-fix of ${o.result.findings.length}` : `didn't run: ${o.reason} ${o.detail ?? ""}`}`);
      this.h.onChange();
      this.h.settled(t.key);
    } catch (e) {
      this.h.log(`independent review: saving the result for ${t.key} failed`, e);
    }
  }

  busy(ticketKey: string): boolean {
    return this.port.busy(ticketKey);
  }

  /** 用户的决定：只收这个仓库现在这一份、真的在等决定的。 */
  decide(list: readonly RepoReview[], id: number, decision: ReviewDecision): boolean {
    const hit = list.some(({ verdict: v }) => v.row?.id === id && (v.state === "must_fix" || v.state === "needs_user" || v.state === "skipped"));
    return hit && this.port.repo.decide(id, decision, this.h.now());
  }

  recover(): void {
    const n = this.port.repo.dropInterrupted();
    if (n > 0) this.h.log(`independent review: ${n} review(s) were cut off by the last quit; reviewing again`);
  }

  /** 可能在等用户定的 ticket（没审成的，或者还有「必须修」的），调用方再按现在的状态筛。 */
  waitingKeys(): string[] {
    return this.port.repo.waitingKeys();
  }
}

/**
 * 送给 session 的意见大约这么多字：「必须修」每条都在，太长的各自截短（一条至少留 80 字，条数太多时会超出 budget，由提醒分条送）；
 * 剩下的地方放建议，放不下的只说还有几条。
 */
export function fitFindings(list: readonly ReviewFinding[], budget: number): { list: ReviewFinding[]; more: number } {
  const size = (f: ReviewFinding) => f.file.length + f.what.length + f.fix.length + 25;
  const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, Math.max(0, n - 1))}…` : s);
  let must = list.filter((f) => f.severity === "must");
  if (must.reduce((n, f) => n + size(f), 0) > budget) {
    const each = Math.max(80, Math.floor(budget / must.length) - 25);
    must = must.map((f) => {
      const file = f.file.length > each / 2 ? `…${f.file.slice(-Math.floor(each / 2))}` : f.file;
      const what = cut(f.what, each - file.length);
      const left = each - file.length - what.length;
      return { ...f, file, what, fix: left >= 20 ? cut(f.fix, left) : "" };
    });
  }
  let left = budget - must.reduce((n, f) => n + size(f), 0);
  const should = list.filter((f) => f.severity !== "must");
  const fits: ReviewFinding[] = [];
  for (const f of should) {
    if (size(f) > left) break;
    left -= size(f);
    fits.push(f);
  }
  return { list: [...must, ...fits], more: should.length - fits.length };
}

export function reviewView(r: RepoReview): IndependentReviewView {
  const { row, state, round, max } = r.verdict;
  return {
    repoId: r.repo.id, repo: r.name, state, id: row?.id ?? null, sha: row?.sha || null, outdated: r.outdated, round, maxRounds: max,
    must: row?.must ?? 0, should: row?.should ?? 0, summary: row?.summary ?? "", findings: row?.findings ?? [], model: row?.model ?? null,
    reason: row?.reason ?? null, detail: row?.detail ?? null, decision: row?.decision ?? null, at: row?.finishedAt ?? row?.startedAt ?? null,
  };
}
