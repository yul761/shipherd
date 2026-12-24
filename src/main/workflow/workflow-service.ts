import { ticketFinished, type Session, type Ticket } from "../../shared/types";
import {
  botOf, defaultWorkflow, hasStep, localDefaultWorkflow, maxRoundsOf, mergeByOf, parseWorkflow, pendingBefore, presetOf, progressOf, scopeKey, stepOf,
  type ReviewBot, type TicketWorkflowView, type Workflow, type WorkflowLayerView, type WorkflowProblem, type WorkflowScope, type WorkflowSourceScope, type WorkflowStep,
  type StepDoneAt, type WorkflowStepId,
  WORKFLOW_SCOPE_KINDS,
} from "../../shared/workflow";
import type { StageEvent } from "../db/pr-stage-repo";
import type { TicketPr } from "../db/ticket-prs-repo";
import type { BotRequest, StepDone, WorkflowRepo } from "../db/workflow-repo";
import { LayeredResolver, type ScopeRef } from "../scope/layered";
import { aiReviewerOf } from "../tickets/gh";
import { botReviewCommands, type BotReviewResult } from "./bot-review";
import { WF } from "./strings";
import { MAILBOX_BODY_LIMIT } from "../mailbox/mailbox";
import { fitFindings, IndependentReviews, reviewView, type RepoReview, type ReviewPort } from "./independent-review";
import type { IndependentReviewView, ReviewDecision } from "../../shared/independent-review";
import { missingLines, type DodView } from "../../shared/dod";

/**
 * 工作流程（BTL-273）：分层取一个 ticket 的流程，按实际情况（PR、CI、bot review、合并）和 session 的标记算每一步，
 * 用信箱提醒 session 下一步，走到 bot review 时请 Copilot / Codex，走到合并时告诉总控；闸门问它能不能开 PR、能不能合。
 *
 * 每个 ticket 都有流程（BTL-320）：没设过任何一层的走默认流程（shared/workflow 的 defaultWorkflow）。
 * 请 bot review 由 Shipherd 自己做；对外动作里「请 bot review」关着时，把命令交给 session 跑。
 */

/** 没有 CI 的仓库：PR 开了这么久还读不到 check，就当 CI 这一步不用等。 */
export const NO_CI_GRACE_MS = 10 * 60_000;
/**
 * 「CI 这一步过了」：流程的 ci_green 和告诉总控可以合（BTL-282）用同一个判断。合了的算过；
 * 没有 CI 的仓库读不到 check 满 NO_CI_GRACE_MS 也算：从 PR 开的时候、也从这一版 head 出现（状态最后一次变）的时候算起，刚 push、check 还没建出来的不算。
 */
const ciOk = (p: TicketPr, now: number): boolean =>
  p.state === "merged" || p.ci === "passing" || (p.ci === "none" && p.checkedAt > 0 && now - Math.max(p.openedAt ?? p.linkedAt, p.statusChangedAt ?? 0) >= NO_CI_GRACE_MS);
/** 审查意见大约给 session 这么多字，几个仓库平分；「必须修」太多时会超，超出信箱上限的分成几条送（noticeParts）。 */
const FINDINGS_CHARS = 4_500;

/** bot 的 review 比请求早一点也算这一轮的（请求的时间是 gh 返回的时间）。 */
const RESPONSE_SLACK_MS = 60_000;
/**
 * 请了 bot（Shipherd 请的，或者交给 session 请的）这么久还没有 review，就算请不动、跳过这一步（BTL-324）。
 * 从请求到最近一次读到 PR 的时间算：Shipherd 关着的时候 review 可能已经来了，要读过才算数。
 */
export const BOT_REVIEW_WAIT_MS = 60 * 60_000;
/** 请求行的 error 写这个：对外动作开关关着，交给 session 请的（提醒里说开关在哪）。 */
const OFF_SWITCH = "external_off";
/** session 自己标的步骤；其余的按实际情况判断，session 标不了。 */
export const SESSION_STEPS: readonly WorkflowStepId[] = ["implement", "self_review", "address_comments", "re_review"];
/** 只看现在、不记进库的步骤。 */
const LIVE_ONLY: readonly WorkflowStepId[] = ["independent_review", "ci_green", "human_review"];
/** session 标步骤时的说明最多几个字（control 请求那边也按这个拒）。 */
export const STEP_NOTE_MAX = 500;

/** 一条提醒分成几条送时，第二条起 ref 后面带序号。 */
const NOTICE_REF = (key: string, part = 0) => (part === 0 ? `workflow:${key}` : `workflow:${key}#${part + 1}`);
/** 「接着上一条」那句开场白留的地方。 */
const PART_HEAD_CHARS = 200;

/** 信箱一条消息有上限，超出的会被直接截掉：太长的提醒按行分成几条，一个字都不丢。 */
function noticeParts(body: string): string[] {
  if (body.length <= MAILBOX_BODY_LIMIT) return [body];
  const max = MAILBOX_BODY_LIMIT - PART_HEAD_CHARS;
  const parts: string[] = [];
  let cur = "";
  for (const line of body.split("\n")) {
    for (let rest = line, first = true; first || rest !== ""; first = false) {
      const piece = rest.slice(0, max);
      rest = rest.slice(max);
      if (cur !== "" && cur.length + 1 + piece.length > max) {
        parts.push(cur);
        cur = piece;
      } else cur = cur === "" ? piece : `${cur}\n${piece}`;
    }
  }
  return [...parts, cur];
}
const MERGE_REF = (key: string) => `workflow-merge:${key}`;
/** workflow_notices 里给总控的那一条用的键。 */
const MERGE_NOTICE = (key: string) => `${key}#merge`;

/**
 * 请不动 bot 时能不能跳过（BTL-324）：最后由人来看、来合的流程才行（默认流程、「严格」）。
 * 总控合的流程里跳过等于没 review 就合了，用户明确设的 bot review 不能这样绕过，照旧等着。
 */
const botSkippable = (w: Workflow): boolean => mergeByOf(w) !== "coordinator";

/**
 * workflow_progress.source：session 标的，但当时有几轮 bot review 是跳过的，后面跟着那几轮请求的 id。其中哪一轮后来真的回来、带着意见，这次标的就作废。
 * 记 id 不比时间：意见可能在标之前就发了、Shipherd 标完才读到，本机和 GitHub 的钟也有偏差。
 */
const MARKED_WITHOUT_BOT = "session_without_bot:";

interface Skip { at: number; reason: string }

type WorkflowHolder = { workflow: Workflow | null };

export interface WorkflowServiceDeps {
  repo: WorkflowRepo;
  tickets: { get(key: string): Ticket | null; list(): Ticket[] };
  featureName(id: number): string | null;
  /** 名字或 id → feature id（MCP 的 epic:<名字>）。 */
  findFeature?(ref: string): number | null;
  productsOf(slug: string): { id: number; name: string }[];
  productName(id: number): string | null;
  findProduct?(ref: string): number | null;
  slugOf(path: string): string | null;
  /** slugNames 查全了没有：origin 和 upstream 都有结论（包括确定没有）为 true；有一个这次没查出来（git 超时、盘没挂上）为 false。先调 slugNames 再问。 */
  slugKnown(path: string): boolean;
  /** slugOf 返回 null 时：origin 真查出来过结果（确定没有 GitHub 远端）是 true，这次没读出来（超时、磁盘没挂上）是 false。 */
  originKnown(path: string): boolean;
  /** 这个仓库所有已知的名字（origin、upstream、改名前后的）；认不出来为空。 */
  slugNames(path: string): string[];
  prs: { byTicket(key: string): TicketPr[] };
  stages: { forTicket(key: string): StageEvent[] };
  /** withdraw：撤回了一条还排着的为 true（已经送到了、本来就没有为 false）。 */
  mailbox: { send(i: { kind: "shipherd"; from: null; to: string; featureId: number | null; body: string; ref: string }): unknown; withdraw(ref: string): boolean };
  /** 这个 ticket 的开发 session（开着的）；没有 null。 */
  recipient(ticketKey: string): string | null;
  /** epic 的总控 session；没有 null。 */
  coordinator(featureId: number): string | null;
  /** epic 的现任总控（BTL-313 的规则，见 coordinator-role）；没有 null。 */
  currentCoordinator(featureId: number): string | null;
  session(id: string): Session | null;
  requestBotReview(pr: TicketPr, cwd: string, bot: ReviewBot): Promise<BotReviewResult>;
  /** 这几次 bot review 一共几条行内评论；没拉到为 null（不是 0）。 */
  reviewCommentCount(pr: TicketPr, cwd: string, reviewIds: string[]): Promise<number | null>;
  /** gh 在哪个目录跑（ticket 仓库的 worktree / 主 checkout）。 */
  ghCwd(pr: TicketPr): string | null;
  now(): number;
  log(msg: string, err?: unknown): void;
  onChange(): void;
  /** 验收条件还缺证据的对照结果（BTL-318）；没有验收条件或都齐了为 null。 */
  missingEvidence?(ticketKey: string): DodView | null;
  /** 独立审查（BTL-325）。 */
  reviews: ReviewPort;
}

export interface EffectiveWorkflow {
  workflow: Workflow;
  scope: WorkflowSourceScope;
  label: string;
}

export type SetWorkflowResult = { ok: true; changed: boolean; workflow: Workflow | null } | { ok: false; problem: WorkflowProblem; message: string };

const isCoordinator = (s: Session | null): boolean => s !== null && s.ticketKey === null && (s.shipherd || (s.featureId !== null && s.fixesSession === null));

export class WorkflowService {
  private readonly resolver: LayeredResolver<WorkflowHolder>;
  /** 每个 ticket 的 evaluate 串起来跑：两次并发的判断不能各请一次 bot、各送一次提醒。 */
  private readonly chains = new Map<string, Promise<void>>();
  /** 上次判断时每个 ticket 在哪一步：跳过、CI 这些不记进库，变了也要让界面重读。 */
  private readonly lastCurrent = new Map<string, WorkflowStepId | null>();

  private readonly reviews: IndependentReviews;

  constructor(private readonly d: WorkflowServiceDeps) {
    this.reviews = new IndependentReviews(d.reviews, { now: d.now, log: d.log, onChange: d.onChange, settled: (key) => void this.evaluate(key) });
    this.resolver = new LayeredResolver<WorkflowHolder>({
      defaults: { workflow: null },
      read: (ref) => {
        const l = this.d.repo.layer(this.fromRef(ref));
        return l ? { workflow: l.workflow } : null;
      },
      productsOf: d.productsOf,
      productName: d.productName,
    });
  }

  private fromRef(ref: ScopeRef): WorkflowScope {
    return ref.kind === "global" ? { kind: "global" } : ref.kind === "product" ? { kind: "product", productId: ref.productId } : { kind: "repo", slug: ref.slug };
  }

  // ---------------------------------------------------------------- 分层

  label(scope: WorkflowSourceScope): string {
    switch (scope.kind) {
      case "default":
      case "global":
        return "";
      case "product":
        return this.d.productName(scope.productId) ?? `#${scope.productId}`;
      case "repo":
        return scope.slug;
      case "feature":
        return this.d.featureName(scope.featureId) ?? `#${scope.featureId}`;
      case "ticket":
        return scope.ticketKey;
    }
  }

  /** 给人看的「来自哪里」。 */
  sourceText(scope: WorkflowSourceScope): string {
    const s = WF().source;
    const l = this.label(scope);
    switch (scope.kind) {
      case "default":
        return s.default;
      case "global":
        return s.global;
      case "product":
        return s.product(l);
      case "repo":
        return s.repo(l);
      case "feature":
        return s.feature(l);
      case "ticket":
        return s.ticket(l);
    }
  }

  /** ticket 的 product/repo 层按第一个有 slug 的仓库算（多仓库的 ticket 只认一份流程）。 */
  private slugOfTicket(t: Ticket): string | null {
    for (const r of [...t.repos].sort((a, b) => a.id - b.id)) {
      const s = this.d.slugOf(r.repoPath);
      if (s) return s;
    }
    return null;
  }

  /** 从上往下的每一层（全局 → 产品 → 仓库 → epic → ticket），只列设过的。 */
  chain(ticketKey: string): WorkflowLayerView[] {
    const t = this.d.tickets.get(ticketKey);
    const out: WorkflowLayerView[] = [];
    // 没有任何仓库、产品层：不用去认仓库。
    const slug = t && this.d.repo.hasRepoOrProductLayer() ? this.slugOfTicket(t) : null;
    const refs = this.resolver.layersFor(slug ? { kind: "repo", slug } : { kind: "global" });
    for (const l of refs) {
      const scope = this.fromRef(l.ref);
      const stored = this.d.repo.layer(scope);
      if (stored) out.push({ scope, label: this.label(scope), workflow: stored.workflow, updatedAt: stored.updatedAt });
    }
    const extra: WorkflowScope[] = [];
    if (t?.featureId != null) extra.push({ kind: "feature", featureId: t.featureId });
    extra.push({ kind: "ticket", ticketKey });
    for (const scope of extra) {
      const stored = this.d.repo.layer(scope);
      if (stored) out.push({ scope, label: this.label(scope), workflow: stored.workflow, updatedAt: stored.updatedAt });
    }
    return out;
  }

  /**
   * 按顺序找第一个认得出的仓库（slugOfTicket 认的那个），在它之前有没有这次没读出来的；返回第一个没读出来的路径（BTL-324）。
   * 碰到读不出来的就停：每次失败都可能是同步 git 等到超时，闸门几秒内没答复就放行了。
   */
  private unreadRepo(t: Ticket): string | null {
    for (const r of [...t.repos].sort((a, b) => a.id - b.id)) {
      if (this.d.slugOf(r.repoPath) !== null) return null;
      if (!this.d.originKnown(r.repoPath)) return r.repoPath;
    }
    return null;
  }

  /** 仓库这次没读出来，生效的流程是不是定不下来：epic 或 ticket 自己设了的不受影响；全局设了、又没有仓库和产品层的也不受影响。 */
  private flowUnsure(t: Ticket): boolean {
    if (this.layer({ kind: "ticket", ticketKey: t.key }) || (t.featureId !== null && this.layer({ kind: "feature", featureId: t.featureId }))) return false;
    if (this.d.repo.hasRepoOrProductLayer()) return this.unreadRepo(t) !== null;
    return !this.layer({ kind: "global" }) && this.unreadRepo(t) !== null && this.slugOfTicket(t) === null;
  }

  /**
   * 开 PR 前，可能有一层设过却没读出来：说明原因，先不放行（BTL-324，「读不出来」不能当成「没设」）。
   * 从最深的一层往上找：先遇到读得出来的就没事，先遇到内容解析不了的就拦。
   */
  private layerUnread(t: Ticket): string | null {
    const s = WF();
    const check = (scope: WorkflowScope): "ok" | "none" | string =>
      this.d.repo.layer(scope) ? "ok" : this.d.repo.hasLayer(scope) ? s.prLayerBroken(scope.kind, this.label(scope)) : "none";
    const own: WorkflowScope[] = [{ kind: "ticket", ticketKey: t.key }];
    if (t.featureId !== null) own.push({ kind: "feature", featureId: t.featureId });
    for (const scope of own) {
      const r = check(scope);
      if (r !== "none") return r === "ok" ? null : r;
    }
    if (this.d.repo.hasRepoOrProductLayer()) {
      const path = this.unreadRepo(t);
      if (path !== null) return s.prRepoUnread(path);
      const slug = this.slugOfTicket(t);
      if (slug) {
        // layersFor 只列读得出来的层，这里要的正是读不出来的，所以自己按同样的顺序排。
        const products = this.resolver.productsFor(slug).map((p): WorkflowScope => ({ kind: "product", productId: p.id }));
        for (const scope of [{ kind: "repo", slug } as WorkflowScope, ...products.reverse()]) {
          const r = check(scope);
          if (r !== "none") return r === "ok" ? null : r;
        }
      }
    }
    const r = check({ kind: "global" });
    return r === "ok" || r === "none" ? null : r;
  }

  /**
   * 生效的流程：最深的那一层整份生效；都没设是默认流程（确定没有 GitHub 远端的只到自审；这次没读出来的按完整的算）。
   * 读不出来的层当成没设，开 PR 和合并的闸门另外查（layerUnread、layerMissed）。
   */
  effective(ticketKey: string): EffectiveWorkflow {
    const c = this.chain(ticketKey);
    const last = c[c.length - 1];
    if (!last) {
      const t = this.d.tickets.get(ticketKey);
      const workflow = t && this.unreadRepo(t) === null && this.slugOfTicket(t) === null ? localDefaultWorkflow() : defaultWorkflow();
      return { workflow, scope: { kind: "default" }, label: "" };
    }
    return { workflow: last.workflow, scope: last.scope, label: last.label };
  }

  /**
   * 落到默认流程，是不是因为有一层设过却没用上：库里的内容解析不了、仓库这次认不出来、设在仓库的别的名字下（改名前后、upstream），
   * 或者设在 ticket 的另一个仓库上（slugOfTicket 只认第一个）。默认流程下总控能合，把这些当成没设会放过「用户自己合」，所以合并闸门要先问这个。
   */
  private layerMissed(t: Ticket): boolean {
    const has = (s: WorkflowScope) => this.d.repo.hasLayer(s);
    if (has({ kind: "global" }) || has({ kind: "ticket", ticketKey: t.key }) || (t.featureId !== null && has({ kind: "feature", featureId: t.featureId }))) return true;
    // 没有任何仓库、产品层：不用去认仓库。
    if (!this.d.repo.hasRepoOrProductLayer()) return false;
    return t.repos.some((r) => {
      const names = this.d.slugNames(r.repoPath);
      if (names.some((slug) => has({ kind: "repo", slug }) || this.d.productsOf(slug).some((p) => has({ kind: "product", productId: p.id })))) return true;
      // 查到了一个 remote 的名字不代表另一个也查到了：没查全就可能漏了一层。
      return !this.d.slugKnown(r.repoPath);
    });
  }

  /** 某一层自己（不往上找）。 */
  layer(scope: WorkflowScope): WorkflowLayerView | null {
    const l = this.d.repo.layer(scope);
    return l ? { scope, label: this.label(scope), workflow: l.workflow, updatedAt: l.updatedAt } : null;
  }

  /** 编辑器上列的所有层。 */
  layers(): WorkflowLayerView[] {
    const order = (s: WorkflowScope) => WORKFLOW_SCOPE_KINDS.indexOf(s.kind);
    return this.d.repo
      .layers()
      .map((l) => ({ scope: l.scope, label: this.label(l.scope), workflow: l.workflow, updatedAt: l.updatedAt }))
      .sort((a, b) => order(a.scope) - order(b.scope) || a.label.localeCompare(b.label));
  }

  /** 设一层（raw 是不可信输入）；null 清掉。改了以后受影响的 ticket 重新判断一遍。 */
  setLayer(scope: WorkflowScope, raw: unknown | null): SetWorkflowResult {
    let workflow: Workflow | null = null;
    if (raw !== null) {
      const r = parseWorkflow(raw);
      if (!r.ok) return { ok: false, problem: r.problem, message: WF().problem(r.problem) };
      workflow = r.workflow;
    }
    const norm: WorkflowScope = scope.kind === "repo" ? { kind: "repo", slug: scope.slug.toLowerCase() } : scope;
    const changed = this.d.repo.setLayer(norm, workflow, this.d.now());
    if (changed) {
      this.d.log(`workflow: ${scopeKey(norm)} ${workflow ? `set to ${workflow.steps.map((s) => s.id).join(",")}` : "cleared"}`);
      this.d.onChange();
      for (const t of this.affected(norm)) void this.evaluate(t);
    }
    return { ok: true, changed, workflow };
  }

  /** 改了这一层会影响哪些进行中的 ticket。 */
  private affected(scope: WorkflowScope): string[] {
    const open = this.d.tickets.list().filter((t) => !ticketFinished(t));
    if (scope.kind === "ticket") return open.some((t) => t.key === scope.ticketKey) ? [scope.ticketKey] : [];
    if (scope.kind === "feature") return open.filter((t) => t.featureId === scope.featureId).map((t) => t.key);
    return open.map((t) => t.key);
  }

  // ---------------------------------------------------------------- 进度

  private prsOf(ticketKey: string): TicketPr[] {
    // slug 对不上 ticket 仓库的 PR（repoId null）不算：同名分支在别的仓库开的 PR 不是这个 ticket 的。
    return this.d.prs.byTicket(ticketKey).filter((p) => p.repoId !== null && p.state !== "closed");
  }

  /** 每一轮各自的 bot 回复（按 PR 分组、按轮次排好），key 是请求的 id。见 splitBotRounds。 */
  private botEventsByRound(reqs: BotRequest[], events: StageEvent[]): Map<number, StageEvent[]> {
    const byPr = new Map<number, BotRequest[]>();
    for (const r of reqs) (byPr.get(r.prId) ?? byPr.set(r.prId, []).get(r.prId)!).push(r);
    const out = new Map<number, StageEvent[]>();
    for (const [prId, list] of byPr) {
      list.sort((a, b) => a.round - b.round);
      const split = splitBotRounds(list.map((r) => ({ requestedAt: r.requestedAt, bot: r.bot })), events.filter((e) => e.prId === prId));
      list.forEach((r, i) => out.set(r.id, split[i]));
    }
    return out;
  }

  /**
   * 这一轮 bot 回来了没有：回来了填 reviewedAt 和意见条数（行内评论）。
   * 只有 review、还没看到它的行内评论时不定：PR 监视拉行内评论可能失败了，这时当成 0 条会把「处理意见」误判成做完，
   * 要等 confirmBots 用 gh 数过（数不到就一直不定）。已经定了的，后来又看到更多行内评论（晚到的）就把条数往上改。
   */
  private settleBot(req: BotRequest, ev: StageEvent[]): BotRequest {
    if (req.status === "requesting") return req;
    const inline = ev.filter((e) => e.kind === "comment" && e.data.reviewId != null).length;
    if (req.reviewedAt !== null) {
      if (inline > (req.reviewComments ?? 0) && this.d.repo.raiseBotComments(req.id, inline)) return { ...req, reviewComments: inline };
      return req;
    }
    if (ev.length === 0) return req;
    // 有 review 却没有行内评论：等 gh 数过再定。只有普通评论（Codex 回一句）没有行内评论可拉，直接定。
    if (inline === 0 && ev.some((e) => e.kind === "review")) return req;
    const at = Math.min(...ev.map((e) => e.at));
    this.d.repo.markBotReviewed(req.id, at, inline);
    return { ...req, reviewedAt: at, reviewComments: inline };
  }

  /** bot 交了 review 但没看到行内评论的那几轮：用 gh 数一下（数到 0 才算没有意见；数不到留着下次再数）。 */
  private async confirmBots(t: Ticket): Promise<void> {
    const open = this.prsOf(t.key).filter((p) => p.state === "open");
    if (open.length === 0) return;
    const reqs = this.d.repo.botRequests(t.key);
    const byRound = this.botEventsByRound(reqs, this.d.stages.forTicket(t.key));
    for (const req of reqs) {
      const pr = open.find((p) => p.id === req.prId);
      if (!pr || req.reviewedAt !== null || req.status === "requesting") continue;
      const ev = byRound.get(req.id) ?? [];
      const reviews = ev.filter((e) => e.kind === "review" && e.data.id != null);
      if (reviews.length === 0 || ev.some((e) => e.kind === "comment" && e.data.reviewId != null)) continue;
      const cwd = this.d.ghCwd(pr);
      if (cwd === null) continue;
      let n: number | null;
      try {
        n = await this.d.reviewCommentCount(pr, cwd, reviews.map((e) => String(e.data.id)));
      } catch (e) {
        this.d.log(`workflow: counting the bot's inline comments on ${t.key} PR #${pr.number} failed`, e);
        n = null;
      }
      if (n === null) {
        this.d.log(`workflow: couldn't count the bot's inline comments on ${t.key} PR #${pr.number}; will try again`);
        continue;
      }
      // 只填还空着的（等 gh 的时候别的路径可能已经定了）。
      this.d.repo.markBotReviewed(req.id, Math.min(...ev.map((e) => e.at)), n);
    }
  }

  /** 每个开着的 PR 的各轮请求（第 1 轮是 bot_review，后面是 re_review），已经对过回来没有。 */
  private rounds(ticketKey: string, prs: TicketPr[], events: StageEvent[], byRound = new Map<number, StageEvent[]>()): Map<number, BotRequest[]> {
    const reqs = this.d.repo.botRequests(ticketKey).filter((r) => prs.some((p) => p.id === r.prId));
    for (const [id, ev] of this.botEventsByRound(reqs, events)) byRound.set(id, ev);
    const byPr = new Map<number, BotRequest[]>();
    for (const r of reqs) (byPr.get(r.prId) ?? byPr.set(r.prId, []).get(r.prId)!).push(this.settleBot(r, byRound.get(r.id) ?? []));
    for (const list of byPr.values()) list.sort((a, b) => a.round - b.round);
    return byPr;
  }

  /**
   * 这一轮 bot review 算不算跳过（BTL-324）：没请成，或者请了很久没人回。bot 已经回了（哪怕意见条数还没数到）的不算。
   */
  private skipOf(req: BotRequest, pr: TicketPr, events: StageEvent[]): Skip | null {
    if (req.reviewedAt !== null || req.status === "requesting" || events.length > 0) return null;
    if (req.status === "failed") return { at: req.requestedAt, reason: WF().skipFailed(req.bot, req.error ?? "") };
    if (pr.checkedAt - req.requestedAt < BOT_REVIEW_WAIT_MS) return null;
    return { at: req.requestedAt + BOT_REVIEW_WAIT_MS, reason: WF().skipNoAnswer(req.bot, BOT_REVIEW_WAIT_MS / 60_000) };
  }

  /**
   * 请不动 bot 时跳过的步骤（BTL-324）：只按现在的情况算，不记进库，这样 bot 后来真的 review 了，流程会自己退回「处理意见」。
   * session 标的「请不动」（mark）只管标之前交给它请的（或没请成的）那几轮：后来新开的 PR 照样去请。
   */
  private skips(w: Workflow, open: TicketPr[], rounds: Map<number, BotRequest[]>, byRound: Map<number, StageEvent[]>, mark: StepDone | null, addressedMark: boolean, events: StageEvent[]): Map<WorkflowStepId, Skip> {
    const out = new Map<WorkflowStepId, Skip>();
    if (!botSkippable(w) || !hasStep(w, "bot_review") || open.length === 0) return out;
    const merged = (list: Skip[]): Skip => ({ at: Math.max(...list.map((x) => x.at)), reason: [...new Set(list.map((x) => x.reason))].join("; ") });
    const first = open.map((p) => {
      const r = rounds.get(p.id)?.[0];
      if (r?.reviewedAt != null) return "back" as const;
      if (!r) return null;
      const ev = byRound.get(r.id) ?? [];
      if (mark && ev.length === 0 && (r.status === "asked_session" || r.status === "failed") && r.requestedAt <= mark.doneAt) return { at: mark.doneAt, reason: mark.detail ?? "" };
      return this.skipOf(r, p, ev);
    });
    if (first.some((x) => x === null)) return out;
    // 请求之前 bot 就自己 review 过（仓库开了自动 review）：不算这一轮回来了，但它留的意见还是要处理。
    const commented = (p: TicketPr) => events.some((e) => e.prId === p.id && e.kind === "comment" && e.data.reviewId != null && e.data.who === "copilot");
    const skipped = first.filter((x): x is Skip => x !== null && x !== "back");
    if (skipped.length > 0) {
      const skip = merged(skipped);
      out.set("bot_review", skip);
      if (hasStep(w, "address_comments") && open.every((p) => !rounds.get(p.id)?.[0]?.reviewComments && !commented(p))) out.set("address_comments", { at: skip.at, reason: WF().skipNoComments });
    }
    if (!hasStep(w, "re_review") || (hasStep(w, "address_comments") && !addressedMark && !out.has("address_comments"))) return out;
    const last = open.map((p, i) => {
      const rs = rounds.get(p.id) ?? [];
      const l = rs[rs.length - 1];
      if (first[i] !== "back") return first[i] as Skip;
      if (l.reviewedAt === null) return this.skipOf(l, p, byRound.get(l.id) ?? []);
      return l.reviewComments === 0 || rs.length - 1 >= maxRoundsOf(stepOf(w, "re_review")) ? ("back" as const) : null;
    });
    const again = last.filter((x): x is Skip => x !== null && x !== "back");
    if (again.length > 0 && !last.includes(null)) out.set("re_review", merged(again));
    return out;
  }

  /**
   * bot 晚来的 review（BTL-324）让之前标的作废：bot review 跳过时标的「处理意见」「再请 review」没看到这些意见；真的 review 过了，session 标的「请不动」也不算了。
   */
  private dropOutdated(t: Ticket): void {
    const open = this.prsOf(t.key).filter((p) => p.state === "open");
    if (open.length === 0) return;
    const rounds = this.rounds(t.key, open, this.d.stages.forTicket(t.key));
    const first = open.map((p) => rounds.get(p.id)?.[0]);
    const withComments = new Set(first.flatMap((r) => (r?.reviewedAt != null && (r.reviewComments ?? 0) > 0 ? [String(r.id)] : [])));
    const allBack = first.every((r) => r?.reviewedAt != null);
    for (const d of this.d.repo.done(t.key)) {
      if (d.step === "bot_review" ? allBack && d.source === "session" : d.source.startsWith(MARKED_WITHOUT_BOT) && d.source.slice(MARKED_WITHOUT_BOT.length).split(",").some((id) => withComments.has(id))) this.d.repo.unmark(t.key, d.step);
    }
  }

  /**
   * 按实际情况现在算得上做完的步骤（live）。ci_green、human_review、merge 只看现在（闸门用它）；其余的一旦成立就记下来。
   */
  private facts(t: Ticket, w: Workflow, done: ReadonlySet<WorkflowStepId>, mark: StepDone | null): { live: Map<WorkflowStepId, string | null>; skipped: Map<WorkflowStepId, Skip> } {
    const out = new Map<WorkflowStepId, string | null>();
    const prs = this.prsOf(t.key);
    const open = prs.filter((p) => p.state === "open");
    const events = this.d.stages.forTicket(t.key);
    const now = this.d.now();
    const prList = prs.map((p) => `#${p.number}`).join(",");
    if (prs.length > 0) {
      out.set("open_pr", prList);
      out.set("implement", prList);
    }
    if (hasStep(w, "self_review")) {
      const e = events.find((x) => x.kind === "skill" && x.data.category === "review");
      if (e) out.set("self_review", String(e.data.name ?? ""));
    }
    if (prs.length > 0) {
      if (prs.every((p) => ciOk(p, now))) out.set("ci_green", prList);
      if (prs.every((p) => p.state === "merged" || p.review === "approved")) out.set("human_review", prList);
      if (open.length === 0) out.set("merge", prList);
    }
    const byRound = new Map<number, StageEvent[]>();
    const rounds = this.rounds(t.key, open, events, byRound);
    if (open.length > 0 || prs.length > 0) {
      const firstBack = open.every((p) => rounds.get(p.id)?.[0]?.reviewedAt != null);
      if (hasStep(w, "bot_review") && (open.length === 0 ? prs.length > 0 : firstBack)) out.set("bot_review", null);
      // 第一轮一条意见都没有：没什么要处理的。
      if (hasStep(w, "address_comments") && open.length > 0 && firstBack && open.every((p) => rounds.get(p.id)![0].reviewComments === 0)) out.set("address_comments", null);
      // 流程里没有「处理评论」：复审不用等它（open_pr → bot_review → re_review → merge 这种流程合法）。
      const addressed = !hasStep(w, "address_comments") || done.has("address_comments") || out.has("address_comments");
      if (hasStep(w, "re_review") && open.length > 0 && addressed) {
        const max = maxRoundsOf(stepOf(w, "re_review"));
        const settled = open.every((p) => {
          const rs = rounds.get(p.id) ?? [];
          const last = rs[rs.length - 1];
          if (!last || last.reviewedAt === null) return false;
          return last.reviewComments === 0 || rs.length - 1 >= max;
        });
        if (settled) out.set("re_review", null);
      }
    }
    const skipped = this.skips(w, open, rounds, byRound, mark, done.has("address_comments") || out.has("address_comments"), events);
    if (this.reviewReached(w, (s) => done.has(s) || out.has(s))) {
      const list = this.reviewsOf(t, w);
      if (list.every((r) => r.verdict.settled)) {
        const missed = list.flatMap(({ verdict: v }) => (v.state === "skipped" && v.row ? [v.row] : []));
        if (missed.length === 0) out.set("independent_review", null);
        else skipped.set("independent_review", { at: Math.max(...missed.map((r) => r.finishedAt ?? r.startedAt)), reason: [...new Set(missed.map((r) => WF().reviewSkipped(r.reason ?? "error", r.detail)))].join("; ") });
      }
    }
    return { live: out, skipped };
  }

  // ---------------------------------------------------------------- 独立审查（BTL-325）

  /** 走到独立审查了：流程里有这一步，排在它前面的都做完了（写代码不用标：开 PR 的闸门也不看它）。 */
  private reviewReached(w: Workflow, have: (s: WorkflowStepId) => boolean): boolean {
    const i = w.steps.findIndex((s) => s.id === "independent_review");
    return i >= 0 && w.steps.slice(0, i).every((s) => s.id === "implement" || have(s.id));
  }

  /** 现在该不该看独立审查：前面的步骤（记下的，或者现在成立的）都做完了。 */
  private reviewDue(t: Ticket, w: Workflow): boolean {
    const { done, live } = this.doneSet(t, w);
    return this.reviewReached(w, (s) => done.has(s) || live.has(s));
  }

  /** 每个仓库的审查到哪了。PR 已经开了的仓库不再要求重审。 */
  private reviewsOf(t: Ticket, w: Workflow): RepoReview[] {
    return this.reviews.reviews(t, new Set(this.prsOf(t.key).flatMap((p) => (p.repoId === null ? [] : [p.repoId]))), botSkippable(w));
  }

  /** 界面上列的：审过的、正在审的；还没审过的只在走到这一步时列。 */
  private reviewViews(t: Ticket, w: Workflow, current: WorkflowStepId | null): IndependentReviewView[] {
    if (!hasStep(w, "independent_review")) return [];
    return this.reviewsOf(t, w).filter((r) => r.verdict.row !== null || (current === "independent_review" && !r.verdict.settled)).map(reviewView);
  }

  /** 等用户定的审查：超过上限的、没审成的（跳过了也要让用户知道，点了「知道了」才收起）。 */
  reviewsForUser(): (IndependentReviewView & { ticketKey: string })[] {
    return this.reviews.waitingKeys().flatMap((key) => {
      const t = this.d.tickets.get(key);
      if (!t || ticketFinished(t)) return [];
      return this.view(key).reviews.filter((r) => r.state === "needs_user" || (r.state === "skipped" && r.decision === null)).map((r) => ({ ...r, ticketKey: key }));
    });
  }

  /** 用户的决定（界面来的）：allow 不用再审，again 再审一轮。 */
  decideReview(ticketKey: string, id: number, decision: ReviewDecision): { ok: true } | { ok: false; message: string } {
    const t = this.d.tickets.get(ticketKey);
    const w = t ? this.effective(ticketKey).workflow : null;
    if (!t || !w || !hasStep(w, "independent_review") || !this.reviews.decide(this.reviewsOf(t, w), id, decision)) return { ok: false, message: WF().reviewDecisionStale };
    this.d.log(`independent review: the user chose ${decision} for ${ticketKey} (review ${id})`);
    this.d.onChange();
    void this.evaluate(ticketKey);
    return { ok: true };
  }

  /** 审查者的意见，写成给 session 的数据（必须修在前）。 */
  private findingLines(t: Ticket, r: RepoReview, only: "all" | "should"): string {
    const list = (r.verdict.row?.findings ?? []).filter((f) => only === "all" || f.severity === only);
    const fit = fitFindings(list, Math.floor(FINDINGS_CHARS / Math.max(1, t.repos.length)));
    return WF().reviewFindings(fit.list, fit.more);
  }

  /** 走到独立审查时给 session 的话；正在审、马上要审时没什么要它做的，为 null。 */
  private reviewInstruction(t: Ticket, w: Workflow): string | null {
    const s = WF();
    const list = this.reviewsOf(t, w);
    const out = list.flatMap((r) => {
      const { state, row, round, max } = r.verdict;
      const name = list.length > 1 ? r.name : null;
      if (state === "must_fix") return [s.reviewMustFix(name, row!.sha.slice(0, 7), round, max, row!.must, row!.should, this.findingLines(t, r, "all"))];
      if (state === "needs_user") return [s.reviewNeedsUser(name)];
      if (state === "dirty") return [s.reviewDirty(name)];
      return [];
    });
    return out.length > 0 ? out.join("\n") : null;
  }

  /** 附在别的步骤的提醒后面：过了但有建议的（开 PR 那一步），PR 开了以后用户让再审、又审出「必须修」的。 */
  private reviewExtra(t: Ticket, w: Workflow, current: WorkflowStepId | null): string | null {
    if (!hasStep(w, "independent_review") || current === "independent_review") return null;
    const list = this.reviewsOf(t, w);
    const out = list.flatMap((r) => {
      const { state, row } = r.verdict;
      if (!row || r.outdated) return [];
      const name = list.length > 1 ? r.name : null;
      if (state === "must_fix") return [WF().reviewAfterPr(t.key, name, row.sha.slice(0, 7), this.findingLines(t, r, "all"))];
      if (state === "passed" && current === "open_pr" && row.must === 0 && row.should > 0) return [WF().reviewSuggestions(name, row.sha.slice(0, 7), this.findingLines(t, r, "should"))];
      return [];
    });
    return out.length > 0 ? out.join("\n") : null;
  }

  /**
   * 该审的开起来。第一次、而且自审是 session 自己标的：马上开（它说了写完了）。
   * 别的时候等 session 停下来：它可能还在接着提交，审了也作废，白用一轮。用户点了「再审」的不等。
   */
  private startReviews(t: Ticket, w: Workflow, current: WorkflowStepId | null): boolean {
    if (!hasStep(w, "independent_review")) return false;
    const first = !this.reviews.hasAny(t.key) && this.d.repo.done(t.key).some((d) => d.step === "self_review" && d.source === "session");
    return this.reviews.start(t, this.reviewsOf(t, w), current !== "independent_review" || (!first && this.reviews.busy(t.key)) ? "asked" : "idle") > 0;
  }

  /**
   * 记下的 + 现在成立的，按步骤。CI 通过、人工 review 只认现在成立的（不记进库：push 以后 CI 又红了，界面和提醒都要跟着退回去），
   * 放进 done 时时间用现在。请不动 bot 跳过的（skipped）也算做完，带着原因。
   */
  private doneSet(t: Ticket, w: Workflow): { done: Map<WorkflowStepId, StepDoneAt>; live: Map<WorkflowStepId, string | null> } {
    const done = new Map<WorkflowStepId, StepDoneAt>();
    // session 标的 bot_review 是「请不动，跳过」，不是真的 review 过：交给 skips 判断（流程换成总控合的就不认）。
    let mark: StepDone | null = null;
    for (const d of this.d.repo.done(t.key)) {
      if (d.step === "bot_review" && d.source === "session") mark = d;
      else if (!LIVE_ONLY.includes(d.step)) done.set(d.step, { at: d.doneAt, detail: d.detail });
    }
    const { live, skipped } = this.facts(t, w, new Set(done.keys()), mark);
    for (const [step, s] of skipped) if (!done.has(step) && !live.has(step)) done.set(step, { at: s.at, detail: null, skipped: s.reason });
    const now = this.d.now();
    for (const [step, detail] of live) if (LIVE_ONLY.includes(step)) done.set(step, { at: now, detail });
    // PR 都合了：流程算走完（不记进库：之后再开 PR 的话按实际情况重新算），别卡在处理评论、再请 review 上一直提醒。
    const prs = this.prsOf(t.key);
    if (prs.length > 0 && prs.every((p) => p.state === "merged")) {
      const detail = prs.map((p) => `#${p.number}`).join(",");
      for (const st of w.steps) if (!done.has(st.id)) done.set(st.id, { at: now, detail });
    }
    return { done, live };
  }

  view(ticketKey: string): TicketWorkflowView {
    const t = this.d.tickets.get(ticketKey);
    if (!t) return { ticketKey, workflow: null, source: null, preset: null, steps: [], current: null, reviews: [] };
    const eff = this.effective(ticketKey);
    const { done } = this.doneSet(t, eff.workflow);
    const rounds: Partial<Record<WorkflowStepId, number>> = {};
    const reqs = this.d.repo.botRequests(ticketKey);
    if (reqs.length > 0) {
      const perPr = new Map<number, number>();
      for (const r of reqs) perPr.set(r.prId, Math.max(perPr.get(r.prId) ?? 0, r.round));
      const max = Math.max(...perPr.values());
      if (hasStep(eff.workflow, "bot_review")) rounds.bot_review = Math.min(max, 1);
      if (hasStep(eff.workflow, "re_review")) rounds.re_review = Math.max(0, max - 1);
    }
    const p = progressOf(eff.workflow, done, rounds);
    return { ticketKey, workflow: eff.workflow, source: { scope: eff.scope, label: eff.label }, preset: presetOf(eff.workflow), steps: p.steps, current: p.current, reviews: this.reviewViews(t, eff.workflow, p.current) };
  }

  /** list_tickets 里的一项：用的哪份流程、现在在哪一步、做完几步。 */
  summary(ticketKey: string): { source: string; preset: string | null; current: WorkflowStepId | null; done: number; total: number } | null {
    const v = this.view(ticketKey);
    if (!v.workflow || !v.source) return null;
    return { source: scopeKey(v.source.scope), preset: v.preset, current: v.current, done: v.steps.filter((s) => s.state === "done").length, total: v.steps.length };
  }

  // ---------------------------------------------------------------- session 标步骤

  /** session 调 workflow_step_done。只有 SESSION_STEPS 能标；其余的按实际情况算。 */
  markStep(ticketKey: string, step: WorkflowStepId, note: string | null): { ok: true; message: string } | { ok: false; message: string } {
    const eff = this.effective(ticketKey);
    if (!hasStep(eff.workflow, step)) return { ok: false, message: WF().stepNotInWorkflow(step) };
    const text = note?.trim() || null;
    if (text !== null && text.length > STEP_NOTE_MAX) return { ok: false, message: WF().stepNoteTooLong(STEP_NOTE_MAX) };
    if (step === "bot_review" && botSkippable(eff.workflow)) return this.skipBotReview(ticketKey, text);
    if (!SESSION_STEPS.includes(step)) return { ok: false, message: WF().stepAuto(step) };
    // 「处理意见」不看 CI：改完意见刚 push，CI 正在重跑（BTL-324）。
    // 前面还有 Shipherd 按实际情况判断的步骤没做完（例如 bot 还没 review 就标「处理意见」）：不收，不然那一轮的意见会被跳过。
    const t = this.d.tickets.get(ticketKey);
    let source = "session";
    if (t) {
      const { done, live } = this.doneSet(t, eff.workflow);
      if (done.get("bot_review")?.skipped !== undefined && (step === "address_comments" || step === "re_review")) source = MARKED_WITHOUT_BOT + this.unansweredFirst(ticketKey).map((r) => r?.id ?? "").join(",");
      const ids = eff.workflow.steps.map((s) => s.id);
      const blocking = ids.slice(0, ids.indexOf(step)).find((s) => !SESSION_STEPS.includes(s) && s !== "independent_review" && !done.has(s) && !live.has(s) && !(step === "address_comments" && s === "ci_green"));
      if (blocking) return { ok: false, message: WF().stepTooEarly(step, blocking) };
      // 跳过了 bot review，没有意见要处理：不记，不然 bot 晚来的意见会被这次标的盖过去。
      if (done.get(step)?.skipped !== undefined) return { ok: true, message: WF().stepSkippedAlready(step) };
    }
    if (this.d.repo.markDone(ticketKey, step, this.d.now(), source, text)) this.d.onChange();
    void this.evaluate(ticketKey);
    const next = this.view(ticketKey).current;
    return { ok: true, message: WF().stepDone(step, next) + (next === "independent_review" ? WF().reviewNext : "") };
  }

  /** 开着的 PR 里，第 1 轮 bot review 还没回来的那些请求；没请过的 PR 是 undefined。 */
  private unansweredFirst(ticketKey: string): (BotRequest | undefined)[] {
    const open = this.prsOf(ticketKey).filter((p) => p.state === "open");
    const rounds = this.rounds(ticketKey, open, this.d.stages.forTicket(ticketKey));
    return open.map((p) => rounds.get(p.id)?.[0]).filter((r) => r?.reviewedAt == null);
  }

  /** session 请不动 bot（BTL-324）：交给它请的那一轮，带着原因标成跳过。Shipherd 请成了的要等 bot 回。 */
  private skipBotReview(ticketKey: string, reason: string | null): { ok: true; message: string } | { ok: false; message: string } {
    const waiting = this.unansweredFirst(ticketKey);
    if (waiting.length === 0 || !waiting.every((r) => r?.status === "asked_session" || r?.status === "failed")) return { ok: false, message: WF().skipNotNow };
    if (reason === null) return { ok: false, message: WF().skipNeedsReason };
    // 之前为别的 PR 标过：换成这一次的，才管得到后来请的那几轮。
    this.d.repo.unmark(ticketKey, "bot_review");
    if (this.d.repo.markDone(ticketKey, "bot_review", this.d.now(), "session", reason)) this.d.onChange();
    void this.evaluate(ticketKey);
    return { ok: true, message: WF().stepSkipped("bot_review", this.view(ticketKey).current) };
  }

  // ---------------------------------------------------------------- 判断、提醒、请 bot

  /** 重新判断一个 ticket（PR 读到了、session 标了一步、流程改了、session 开了）。同一个 ticket 串行。 */
  evaluate(ticketKey: string): Promise<void> {
    const prev = this.chains.get(ticketKey) ?? Promise.resolve();
    const next = prev.then(() => this.evaluateNow(ticketKey)).catch((e: unknown) => {
      this.d.log(`workflow: evaluating ${ticketKey} failed`, e);
    });
    this.chains.set(ticketKey, next);
    void next.finally(() => {
      if (this.chains.get(ticketKey) === next) this.chains.delete(ticketKey);
    });
    return next;
  }

  /**
   * 启动时先调：上次关掉时正在调 gh 的那几轮（还是 requesting）没有人会再写回了，删掉让它们重新请；
   * 不删的话这一轮永远占着，bot_review 一直做不完，合并也一直被拦。
   */
  recoverInterrupted(): void {
    const n = this.d.repo.dropInterruptedBotRequests();
    if (n > 0) this.d.log(`workflow: ${n} bot review request(s) were cut off by the last quit; asking again`);
    this.reviews.recover();
  }

  /** 启动时：进行中的 ticket 都过一遍（提醒按库里记的那条判断，不重复送）：关着时 CI 绿了的要告诉总控（BTL-282）。 */
  async evaluateAll(): Promise<void> {
    for (const t of this.d.tickets.list()) if (!ticketFinished(t)) await this.evaluate(t.key);
  }

  private async evaluateNow(ticketKey: string): Promise<void> {
    const t = this.d.tickets.get(ticketKey);
    if (!t || ticketFinished(t)) {
      // ticket 已经完成（手动标 done、归档）：排着的提醒先撤回，不再往下判断。
      this.withdrawNotice(ticketKey);
      return;
    }
    if (this.flowUnsure(t)) {
      // 这次没读出仓库，不知道该按哪份流程：什么都不动，等下次读出来再判断。不然提醒会撤回又重发，老 ticket 也会被当成动了。
      this.d.log(`workflow: ${ticketKey}: repo identity not readable now, evaluation skipped`);
      return;
    }
    const w = this.effective(ticketKey).workflow;
    if (hasStep(w, "bot_review") || hasStep(w, "re_review")) {
      await this.confirmBots(t);
      this.dropOutdated(t);
    }
    // 审过的、走到这一步的才去读分支：每次判断都要起几个 git。
    if (hasStep(w, "independent_review") && (this.reviews.hasAny(ticketKey) || this.reviewDue(t, w))) await this.reviews.refresh(t);
    const now = this.d.now();
    const { done, live } = this.doneSet(t, w);
    let changed = false;
    for (const [step, detail] of live) {
      if (!hasStep(w, step) || done.has(step) || LIVE_ONLY.includes(step)) continue;
      if (this.d.repo.markDone(ticketKey, step, now, "shipherd", detail)) {
        done.set(step, { at: now, detail });
        changed = true;
      }
    }
    let { current } = progressOf(w, done);
    const quiet = this.stayQuiet(ticketKey, current);
    const asked = !quiet && (current === "bot_review" || current === "re_review") ? await this.askBot(t, w, current) : false;
    // 只开审查者，不等它审完：写回时会再判断一次。
    const reviewing = this.startReviews(t, w, quiet ? null : current);
    // 没请成的当场就跳过了：提醒按跳过以后的那一步说。
    if (asked) current = progressOf(w, this.doneSet(t, w).done).current;
    const moved = this.lastCurrent.has(ticketKey) && this.lastCurrent.get(ticketKey) !== current;
    this.lastCurrent.set(ticketKey, current);
    if (changed || asked || reviewing || moved) this.d.onChange();
    // 验收条件是用户新加的要求：默认流程上线前的老 ticket 缺证据也要说；交齐了就撤回，之后又缺才会再说一遍。
    // 老 ticket 停在哪一步都不往下走，所以不看走到哪，CI 过了就说。
    if (!quiet) this.notify(t, w, current);
    else if (this.evidenceNotice(t, null) === null) this.withdrawSessionNotice(ticketKey);
    else {
      // 还缺、但 CI 在重跑：说过的留着，不然每跑一次 CI 就重发一遍。
      const at = live.has("ci_green") ? null : current;
      if (this.evidenceNotice(t, at) !== null) this.notify(t, w, at);
    }
  }

  /** 默认流程上线前就有的 ticket（BTL-320）：停在原来那一步时不提醒、不请 bot；走到别的步骤以后照常。设了某一层流程的不受影响。 */
  private stayQuiet(ticketKey: string, current: WorkflowStepId | null): boolean {
    const mark = this.d.repo.quiet(ticketKey);
    if (mark === null) return false;
    // 独立审查是后来加的（BTL-325）：停在开 PR 或更后面的老 ticket，按现在的流程会退到这一步，照样算没动。
    const at = current === "independent_review" ? "open_pr" : (current ?? "done");
    const added = current === "independent_review" && mark !== "implement" && mark !== "self_review";
    if (this.effective(ticketKey).scope.kind === "default" && (mark === "" || mark === at || added)) {
      if (mark === "") this.d.repo.setQuiet(ticketKey, at);
      return true;
    }
    this.d.repo.setQuiet(ticketKey, null);
    return false;
  }

  /**
   * 走到 bot_review / re_review：每个开着的 PR 该请的这一轮先占住（UNIQUE 行），Shipherd 自己请（对外动作关着就交给 session）。
   * 返回有没有新请求。
   */
  private async askBot(t: Ticket, w: Workflow, current: "bot_review" | "re_review"): Promise<boolean> {
    const step = stepOf(w, current);
    const bot = botOf(step);
    const open = this.prsOf(t.key).filter((p) => p.state === "open");
    const events = this.d.stages.forTicket(t.key);
    const rounds = this.rounds(t.key, open, events);
    const max = maxRoundsOf(stepOf(w, "re_review"));
    let any = false;
    for (const pr of open) {
      const rs = rounds.get(pr.id) ?? [];
      const last = rs[rs.length - 1];
      let round: number | null = null;
      if (current === "bot_review" && rs.length === 0) round = 1;
      // 再请：上一轮回来了、还有意见、没到上限，而且之后 push 过（head 变了）。
      if (current === "re_review" && last && last.reviewedAt !== null && (last.reviewComments ?? 0) > 0 && rs.length - 1 < max && pr.headSha && pr.headSha !== last.sha) round = rs.length + 1;
      if (round === null) continue;
      const claim = this.d.repo.claimBotRequest(t.key, pr.id, round, bot, pr.headSha, this.d.now());
      if (!claim) continue;
      any = true;
      const cwd = this.d.ghCwd(pr);
      let r: BotReviewResult;
      if (cwd === null) r = { ok: false, error: "no checkout of the repository" };
      else {
        try {
          r = await this.d.requestBotReview(pr, cwd, bot);
        } catch (e) {
          r = { ok: false, error: e instanceof Error ? e.message.split("\n")[0] : String(e) };
        }
      }
      // 写回时重读：别的路径（session 说请过了、行被删了）已经动过就不覆盖。
      // 对外动作「请 bot review」的开关关着：Shipherd 没请，交给 session（提醒里说开关在哪）。
      if (!r.ok && r.off) {
        this.d.repo.finishBotRequest(claim.id, "asked_session", OFF_SWITCH, this.d.now());
        this.d.log(`workflow: ${t.key} PR #${pr.number} round ${round}: asking ${bot} is off in external actions; the session asks`);
        continue;
      }
      this.d.repo.finishBotRequest(claim.id, r.ok ? "requested" : "failed", r.ok ? null : r.error, this.d.now());
      this.d.log(`workflow: ${t.key} PR #${pr.number} round ${round} ${bot} review ${r.ok ? `requested via ${r.via}` : `failed: ${r.error}`}`);
    }
    return any;
  }

  /** 这一步要给 session 的话；一样的话不重复送（库里记着上一条，重启以后也不重送）。 */
  private notify(t: Ticket, w: Workflow, current: WorkflowStepId | null): void {
    const main = this.evidenceNotice(t, current) ?? (current === null ? null : this.noticeBody(t, w, current));
    const body = [main, this.reviewExtra(t, w, current)].filter((x) => x !== null).join("\n") || null;
    const prev = this.d.repo.notice(t.key);
    // 内容变了：先撤回排着的旧提醒，再决定送不送、送给谁（找不到 session 也要先撤）。
    if (prev && prev.notice !== body) this.withdrawParts(t.key, prev.notice);
    if (body === null) {
      if (prev) this.d.repo.setNotice(t.key, null, this.d.now());
    } else if (prev?.notice !== body) {
      const to = this.d.recipient(t.key);
      if (to !== null) {
        const parts = noticeParts(body);
        parts.forEach((p, i) => this.d.mailbox.send({ kind: "shipherd", from: null, to, featureId: t.featureId, body: i === 0 ? p : `${WF().noticePart(t.key, i + 1, parts.length)}\n${p}`, ref: NOTICE_REF(t.key, i) }));
        this.d.repo.setNotice(t.key, body, this.d.now());
      } else if (prev) this.d.repo.setNotice(t.key, null, this.d.now());
    }
    this.notifyCoordinator(t, w, current);
  }

  /**
   * PR 开着、流程走到等人或合并了（或走完了），验收条件还缺证据（BTL-318）：这时还不算 ready，
   * 告诉 session 缺哪几条。流程的步骤和合并规则不变。
   */
  private evidenceNotice(t: Ticket, current: WorkflowStepId | null): string | null {
    if (current !== null && current !== "human_review" && current !== "merge") return null;
    if (!this.prsOf(t.key).some((p) => p.state === "open")) return null;
    const missing = this.d.missingEvidence?.(t.key);
    return missing ? WF().missingEvidence(t.key, missing.met, missing.total, missingLines(missing)) : null;
  }

  /**
   * 告诉 epic 总控可以合了（BTL-282）：流程由总控合、走到了合并时，ticket 开着的 PR 在现在的 head 上
   * CI 都过了，就叫醒总控。
   * 记录是这组 PR 和 head（不是正文）：同一组 head 只送一次，重启、换语言、流程加上去或去掉都不重送。
   * 不该合了（push 了新 head、CI 又在跑或红了、合了、流程退回去了）：还排着没送到的撤回、记录清掉，等再绿了重送；
   * 已经送到的留着记录，同一个 head 重跑 CI 红了又绿不再送。
   */
  private notifyCoordinator(t: Ticket, w: Workflow, current: WorkflowStepId | null): void {
    const key = MERGE_NOTICE(t.key);
    const ref = MERGE_REF(t.key);
    const prev = this.d.repo.notice(key);
    const ready = this.mergeReady(t, w, current);
    if (ready === null) {
      // 缺证据时记录一律清掉：说过「可以合」以后又加了条件，补齐了要再告诉总控一次。
      const pulled = prev !== null && this.d.mailbox.withdraw(ref);
      if (pulled || (prev && this.d.missingEvidence?.(t.key))) this.d.repo.setNotice(key, null, this.d.now());
      return;
    }
    const sig = ready.map((p) => `${p.id}@${p.headSha}`).join(",");
    if (prev?.notice === sig) return;
    // 说过的 PR 合掉了一个、剩下的都说过（同一个 head）：不再叫一次，记录跟上就行。
    const told = new Set(prev?.notice.split(",") ?? []);
    if (prev && ready.every((p) => told.has(`${p.id}@${p.headSha}`))) {
      this.d.repo.setNotice(key, sig, this.d.now());
      return;
    }
    // 换了 head：排着的旧的先撤回，再看有没有总控收（没有也要先撤）。撤回的那条没送到，记录跟着清掉，
    // 不然之后剩下的 PR 是旧记录的子集，会被当成说过；hook 已经拿走的（撤不回）算送到，记录留着。
    const pulled = prev !== null && this.d.mailbox.withdraw(ref);
    const to = this.d.coordinator(t.featureId!);
    if (to === null) {
      if (pulled) this.d.repo.setNotice(key, null, this.d.now());
      return;
    }
    const body = WF().coordinatorMerge(t.key, ready.map((p) => ({ number: p.number, url: p.url, sha7: (p.headSha ?? "").slice(0, 7), ci: p.ci === "passing" ? "passing" : "none", draft: p.isDraft })));
    this.d.mailbox.send({ kind: "shipherd", from: null, to, featureId: t.featureId, body, ref });
    this.d.repo.setNotice(key, sig, this.d.now());
  }

  /** 可以叫总控来合的 PR（按 id 排好）；还不该叫为 null。流程由用户合、没有合并这一步、ticket 不在 epic 里的都不叫。 */
  private mergeReady(t: Ticket, w: Workflow, current: WorkflowStepId | null): TicketPr[] | null {
    if (t.featureId === null || current !== "merge" || mergeByOf(w) !== "coordinator" || this.d.missingEvidence?.(t.key)) return null;
    // 走到「合并」了就都算（按 draft 开的流程，PR 可能还是 draft），文案里标出 draft。没有 head 的不知道绿的是哪一版。
    const ready = this.prsOf(t.key).filter((p) => p.state === "open");
    const now = this.d.now();
    if (ready.length === 0 || !ready.every((p) => p.headSha !== null && ciOk(p, now))) return null;
    return ready.sort((a, b) => a.id - b.id);
  }

  /** 撤回一条提醒还排着的每一部分。 */
  private withdrawParts(ticketKey: string, notice: string): void {
    noticeParts(notice).forEach((_, i) => this.d.mailbox.withdraw(NOTICE_REF(ticketKey, i)));
  }

  private withdrawSessionNotice(ticketKey: string): void {
    const prev = this.d.repo.notice(ticketKey);
    if (prev) {
      this.withdrawParts(ticketKey, prev.notice);
      this.d.repo.setNotice(ticketKey, null, this.d.now());
    }
  }

  private withdrawNotice(ticketKey: string): void {
    this.withdrawSessionNotice(ticketKey);
    if (this.d.repo.notice(MERGE_NOTICE(ticketKey))) {
      this.d.mailbox.withdraw(MERGE_REF(ticketKey));
      this.d.repo.setNotice(MERGE_NOTICE(ticketKey), null, this.d.now());
    }
  }

  private noticeBody(t: Ticket, w: Workflow, current: WorkflowStepId): string | null {
    const s = WF();
    const i = w.steps.findIndex((x) => x.id === current);
    const step = w.steps[i];
    const lines = [s.noticeHead(t.key, current, i + 1, w.steps.length)];
    const todo = this.instruction(t, w, step);
    if (todo === null) return null;
    lines.push(todo);
    if (step.note) lines.push(s.noticeNote(step.note));
    return lines.filter((l) => l !== "").join("\n");
  }

  private instruction(t: Ticket, w: Workflow, step: WorkflowStep): string | null {
    const s = WF();
    switch (step.id) {
      case "implement":
      case "self_review":
      case "address_comments":
      case "human_review":
        return s.doIt[step.id];
      case "independent_review":
        return this.reviewInstruction(t, w);
      case "ci_green":
        return s.doIt.ci_green(mergeByOf(w));
      case "open_pr":
        return s.doIt.open_pr(step.draft === true);
      case "merge":
        return s.mergeWait(mergeByOf(w));
      case "bot_review":
      case "re_review":
        return this.botInstruction(t, w, step);
    }
  }

  private botInstruction(t: Ticket, w: Workflow, step: WorkflowStep): string {
    const s = WF();
    const skip = step.id === "bot_review" && botSkippable(w) ? `\n${s.botSkipHint}` : "";
    const bot = botOf(step);
    const open = this.prsOf(t.key).filter((p) => p.state === "open");
    const reqs = this.d.repo.botRequests(t.key).filter((r) => open.some((p) => p.id === r.prId));
    const max = maxRoundsOf(stepOf(w, "re_review"));
    const lastOf = (prId: number) => reqs.filter((r) => r.prId === prId).sort((a, b) => b.round - a.round)[0];
    const out: string[] = [];
    for (const pr of open) {
      const last = lastOf(pr.id);
      const cmds = botReviewCommands(pr.slug, pr.number, bot);
      const wantRound = step.id === "bot_review" ? 1 : null;
      if (!last || (wantRound !== null && last.round < wantRound)) continue;
      if (step.id === "re_review" && last.reviewedAt !== null) {
        out.push(s.reReview(last.round, max));
        continue;
      }
      if (last.status === "failed") out.push(s.botFailed(bot, last.error ?? "", cmds));
      else if (last.status === "asked_session") out.push(`${last.error === OFF_SWITCH ? s.botAskSessionOff(bot, cmds) : s.botAskSession(bot, cmds)}${skip}`);
      else if (step.id === "re_review") out.push(s.reReviewAsked(bot, last.round - 1, max));
      else out.push(s.botAsked(bot));
    }
    return [...new Set(out)].join("\n") || s.botWaiting(bot);
  }

  // ---------------------------------------------------------------- session guide

  /** 开 session 时写进 guide 的几行；没有这个 ticket 是空的。 */
  guideLines(ticketKey: string): string[] {
    if (!this.d.tickets.get(ticketKey)) return [];
    const eff = this.effective(ticketKey);
    const s = WF();
    const w = eff.workflow;
    const lines = [s.guideHead(this.sourceText(eff.scope))];
    w.steps.forEach((st, i) => {
      let extra = "";
      if (st.id === "open_pr" && st.draft) extra += s.guideDraft;
      if (st.id === "independent_review") extra += s.guideReview;
      if (st.id === "bot_review") extra += s.guideBot(botOf(st));
      if (st.id === "re_review") extra += s.guideRounds(botOf(st), maxRoundsOf(st));
      if (st.id === "merge") extra += s.guideMergeBy(mergeByOf(w));
      if (st.note) extra += s.guideNote(st.note);
      lines.push(s.guideStep(i + 1, st.id, extra));
    });
    if (!hasStep(w, "merge")) lines.push(eff.scope.kind === "default" ? s.noMergeStepDefault : s.noMergeStep);
    if (w.notes) lines.push(s.guideNotes(w.notes));
    lines.push(s.guideTool);
    lines.push(s.guideCurrent(this.view(ticketKey).current));
    return lines;
  }

  // ---------------------------------------------------------------- 闸门

  /** 开 PR 前按哪份流程查；不用查为 null，读不出来的返回拦下的原因。 */
  private prFlow(ticketKey: string): { t: Ticket; w: Workflow } | string | null {
    const t = this.d.tickets.get(ticketKey);
    if (!t) return null;
    const unread = this.layerUnread(t);
    if (unread !== null) return unread;
    const w = this.effective(ticketKey).workflow;
    return hasStep(w, "open_pr") ? { t, w } : null;
  }

  private prAnswer(t: Ticket, w: Workflow, draft: boolean): { reason: string | null; pending: WorkflowStepId[] } {
    const { done, live } = this.doneSet(t, w);
    const have = new Set<WorkflowStepId>([...done.keys(), ...live.keys()]);
    // 写代码不用标：开 PR 本身就说明写完了。
    const pending = pendingBefore(w, "open_pr", have).filter((s) => s !== "implement");
    if (pending.length > 0) {
      const detail = pending[0] === "independent_review" ? this.reviewMissing(t, w) : [];
      return { reason: [WF().prPending(pending), ...detail].join("\n"), pending };
    }
    return { reason: stepOf(w, "open_pr")?.draft && !draft ? WF().prDraft : null, pending };
  }

  /** 独立审查还差什么，一个仓库一行。 */
  private reviewMissing(t: Ticket, w: Workflow): string[] {
    const s = WF();
    const list = this.reviewsOf(t, w);
    return list.flatMap((r) => {
      const { state, row, settled } = r.verdict;
      if (settled) return [];
      const name = list.length > 1 ? r.name : null;
      const at = (sha: string | null | undefined) => (sha ?? "").slice(0, 7);
      switch (state) {
        case "running":
          return [s.reviewMissing.running(name, at(row?.sha))];
        case "must_fix":
          return [s.reviewMissing.mustFix(name, at(row?.sha), row!.must)];
        case "needs_user":
          return [s.reviewMissing.needsUser(name)];
        case "dirty":
          return [s.reviewMissing.dirty(name)];
        default:
          return [s.reviewMissing.due(name, at(this.reviews.sha(r.repo.id)))];
      }
    });
  }

  /** 开 PR 之前：排在 open_pr 前面的步骤都做完，draft 要带 --draft。按上次读到的分支判断；闸门用 gatePrCreate。 */
  prCreate(i: { ticketKey: string; draft: boolean }): string | null {
    const f = this.prFlow(i.ticketKey);
    return f === null || typeof f === "string" ? f : this.prAnswer(f.t, f.w, i.draft).reason;
  }

  /**
   * `gh pr create` 的闸门：先重新读分支（刚提交的也要审过），再按 prCreate 判断。
   * 只差独立审查、还没人审时马上开：session 已经要开 PR 了，说明这一版写完了。
   */
  async gatePrCreate(i: { ticketKey: string; draft: boolean }): Promise<string | null> {
    const f = this.prFlow(i.ticketKey);
    if (f === null || typeof f === "string") return f;
    const { t, w } = f;
    const read = !hasStep(w, "independent_review") || (await this.reviews.refreshForGate(t));
    const { reason, pending } = this.prAnswer(t, w, i.draft);
    // 没读出现在是哪个提交：上次审过的不能算数。
    if (!read) return reason ?? WF().reviewUnread;
    if (pending[0] === "independent_review") {
      // 默认流程上线前的老 ticket 动起来了：之后照常提醒，不然审查结果送不出去。
      if (this.d.repo.quiet(t.key) !== null) this.d.repo.setQuiet(t.key, null);
      this.reviews.start(t, this.reviewsOf(t, w), "now");
      void this.evaluate(t.key);
    }
    return reason;
  }

  /**
   * 不经 hook 开 PR 的路径（栈服务自动开栈底的 PR）用的判断：和 gh pr create 的 hook 同一套，只是不催着开审查（session 可能还在写）。
   * 能开成可以 review 的就是 open；只差「流程要先开 draft」就是 draft；别的拦着就是 blocked，带上原因。
   */
  async prOpenMode(i: { ticketKey: string }): Promise<{ mode: "open" } | { mode: "draft" } | { mode: "blocked"; reason: string }> {
    const f = this.prFlow(i.ticketKey);
    if (f === null) return { mode: "open" };
    if (typeof f === "string") return { mode: "blocked", reason: f };
    if (hasStep(f.w, "independent_review")) await this.reviews.refresh(f.t);
    if (this.prAnswer(f.t, f.w, false).reason === null) return { mode: "open" };
    const { reason } = this.prAnswer(f.t, f.w, true);
    return reason === null ? { mode: "draft" } : { mode: "blocked", reason };
  }

  /** 合并之前：谁来合对不对、合并前的步骤（PR 相关的按现在的状态）做完没有。 */
  merge(i: { ticketKey: string; sessionId: string | null }): string | null {
    const t = this.d.tickets.get(i.ticketKey);
    const eff = t ? this.effective(i.ticketKey) : null;
    if (!t || !eff) return null;
    const w = eff.workflow;
    const who = i.sessionId ? this.d.session(i.sessionId) : null;
    // 总控：全局 Shipherd 总控，或者这个 ticket 所在 epic 的总控（别的 epic 的总控不算）。
    const mayMerge = isCoordinator(who) && (who!.shipherd || (t.featureId !== null && who!.featureId === t.featureId));
    // 默认流程（BTL-322）：只看是不是全局总控或这个 epic 的现任总控。用户说了可以合才合，靠总控的说明约束；Shipherd 自己不催（流程里没有合并步骤，不发通知）。
    if (eff.scope.kind === "default") {
      if (!mayMerge) return WF().mergeDefaultWait;
      if (this.layerMissed(t)) return WF().mergeWorkflowMissed;
      return who!.shipherd || this.d.currentCoordinator(t.featureId!) === who!.id ? null : WF().mergeNotCurrent;
    }
    if (mergeByOf(w) === "user") return WF().mergeByUser;
    if (!mayMerge) return WF().mergeNotCoordinator;
    const { done, live } = this.doneSet(t, w);
    const have = new Set<WorkflowStepId>();
    // CI、人工 review 按现在算。
    for (const s of done.keys()) if (s !== "ci_green" && s !== "human_review") have.add(s);
    for (const s of live.keys()) have.add(s);
    const pending = pendingBefore(w, "merge", have);
    return pending.length > 0 ? WF().mergePending(pending) : null;
  }
}

/**
 * 把一个 PR 上 bot 的 review / 评论分给各轮请求（按轮次排好）。谁是 bot 按 PR 监视记下的 who，和评论闭环同一个判断 reviewerKind；
 * 每一轮只认它请的那个 bot（aiReviewerOf(author)）：同一个 PR 上 Copilot 和 Codex 都在回时，Copilot 的回复不算 Codex 那一轮的。
 * 同一个 bot 的各轮按 splitRounds 分。
 */
export function splitBotRounds(rounds: { requestedAt: number; bot: ReviewBot }[], events: StageEvent[]): StageEvent[][] {
  const out: StageEvent[][] = rounds.map(() => []);
  for (const bot of new Set(rounds.map((r) => r.bot))) {
    const idx = rounds.flatMap((r, i) => (r.bot === bot ? [i] : []));
    const mine = events.filter((e) => e.data.who === "copilot" && typeof e.data.author === "string" && aiReviewerOf(e.data.author) === bot);
    splitRounds(idx.map((i) => rounds[i].requestedAt), mine).forEach((ev, k) => (out[idx[k]] = ev));
  }
  return out;
}

/**
 * 同一个 bot 的回复分给它的各轮请求（requestedAt 按轮次排好）：
 * - 每轮从「请求前 RESPONSE_SLACK_MS」算起（请求的时间是 gh 返回的时间，bot 可能更早就回了），但不早于上一轮的终点。
 * - 上一轮的终点：它在下一轮请求前 slack 之外已经有回复，就到「下一轮请求前 slack」为止（之后的算下一轮，比如 push 后自动 review）；
 *   没有的话到下一轮请求为止（请求前 slack 内才回的，是上一轮的回复，不能算成新一轮回来了）。
 * - 行内评论跟着它的 review 走：review 分在哪轮，评论就算哪轮的（晚到的评论不会被算进后面一轮）。
 */
function splitRounds(requestedAt: number[], events: StageEvent[]): StageEvent[][] {
  const bot = events.filter((e) => e.kind === "review" || e.kind === "comment").sort((a, b) => a.at - b.at);
  const reviewOf = (e: StageEvent): string | null => (e.kind === "comment" && e.data.reviewId != null ? String(e.data.reviewId) : null);
  const ends: number[] = [];
  const starts: number[] = [];
  for (let i = 0; i < requestedAt.length; i++) {
    const start = Math.max(requestedAt[i] - RESPONSE_SLACK_MS, i > 0 ? ends[i - 1] : -Infinity);
    starts.push(start);
    if (i === requestedAt.length - 1) {
      ends.push(Infinity);
      break;
    }
    const zone = Math.max(start, requestedAt[i + 1] - RESPONSE_SLACK_MS);
    const answeredBefore = bot.some((e) => e.at >= start && e.at < zone);
    ends.push(answeredBefore ? zone : Math.max(start, requestedAt[i + 1]));
  }
  const roundOf = (at: number): number => {
    for (let i = 0; i < starts.length; i++) if (at >= starts[i] && at < ends[i]) return i;
    return -1;
  };
  const out: StageEvent[][] = requestedAt.map(() => []);
  const reviewRound = new Map<string, number>();
  for (const e of bot) {
    if (e.kind !== "review" || e.data.id == null) continue;
    const i = roundOf(e.at);
    if (i >= 0) reviewRound.set(String(e.data.id), i);
  }
  for (const e of bot) {
    const rid = reviewOf(e);
    const i = rid !== null && reviewRound.has(rid) ? reviewRound.get(rid)! : roundOf(e.at);
    if (i >= 0) out[i].push(e);
  }
  return out;
}
