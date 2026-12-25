// 「谁该动」的取数（UI 重做第 1 层，计划 Task 9）：把各处已有的状态拼成 BoardInput 交给 buildTurnBoard，
// 再加上首页「发给 agent」一键递送。这里只做数据转换，判断规则全在 shared/turn.ts 和 turn-board.ts。
import type { DodView } from "../../shared/dod";
import { isWorking, type SessionActivity } from "../../shared/activity";
import type { ReportKind } from "../../shared/control";
import type { InterruptCategory } from "../../shared/interrupts";
import {
  noticeNeedsYou, prTurn, sessionTurn,
  type CiSendSkip, type PrTurnInput, type TimedTurn, type Turn, type TurnBoard, type TurnFilter, type TurnItem, type TurnSendReason, type TurnDodItem,
} from "../../shared/turn";
import type { CiItemRef, CiUndelivered, FeatureView, NowNotice, NowTarget, Session, SessionView, TicketView, WatchedPr } from "../../shared/types";
import { awaitsDecision } from "../../shared/types";
import type { InboxItem } from "../db/inbox-repo";
import type { ReviewRequestRow } from "../db/review-requests-repo";
import type { TicketPr } from "../db/ticket-prs-repo";
import type { CommentLoop } from "../loop/comment-loop";
import { deliveryKey, type Recipient } from "../prwatch/ci-delivery";
import { scopeReviews, type ReviewRequestScope } from "../prwatch/review-requests";
import { perfOp, perfParts, type PerfParts } from "../diag/perf-stats";
import { VIEW_KEYS } from "../diag/view-scopes";
import { allTurnItems, buildTurnBoard, type BoardInput, type BoardPr, type BoardTicket, type LooseItem } from "./turn-board";

export type { TurnSendReason } from "../../shared/turn";

export interface TurnServiceDeps {
  /** 看板输入的缓存（BTL-242，index.ts 的 ViewCache）：一次刷新里几次 board() 共用一份输入。不给就每次重新拼。 */
  cache?: <T>(key: string, build: () => T) => T;
  /** 拼 turn 输入时套在外面（BTL-265）：期间 head 这些读各只读一次（index 的 ReadScope）。没给就直接拼。 */
  readScope?: <T>(build: () => T) => T;
  /** sessionService.ticketViews()：单独的 ticket。feature 下的从 features() 里取。 */
  tickets(): TicketView[];
  features(): FeatureView[];
  /**
   * 所有 ticket（views.tickets.all，含归档的）：看板 PR 那部分从这里拼（BTL-298），活动变了不作废它（features 会）。
   * 不给就用 tickets() 加 features() 里的。
   */
  ticketsAll?(): TicketView[];
  /** feature 总控和 Shipherd 总控的 head，各带页面 target。 */
  coordinators(): { session: Session; featureId: number | null; target: NowTarget; title: string | null }[];
  head(id: string): Session | null;
  /** prWatcher.statusOf */
  prs(ticketKey: string): WatchedPr[];
  /** ticketPrs.get */
  prRow(prId: number): TicketPr | null;
  /** loopRecipient */
  recipient(ticketKey: string, repoId: number, branch: string): Recipient;
  activity(id: string): SessionActivity | null;
  /** activityMonitor.lastReplyOf(id)?.at ?? null */
  lastReplyAt(id: string): number | null;
  needsYou(): { reasons: Map<string, string>; categories: Map<string, InterruptCategory> };
  /** inboxRepo.pendingDecisions() */
  decisions(): InboxItem[];
  lastReport(ticketKey: string): { kind: ReportKind; text: string; at: number; sessionId: string | null } | null;
  /** refresher.stepOf(id) !== null */
  refreshing(id: string): boolean;
  /** gateRepo.waitingSessionIds() 换成 head 后 */
  mergeQueued(id: string): boolean;
  /** AssessRepo.risk，headSha 对得上才算 */
  risk(prId: number, headSha: string | null): "low" | "medium" | "high" | null;
  ciUndelivered(): CiUndelivered[];
  comments: Pick<CommentLoop, "deliveredAt" | "sendableSeen" | "sendAll">;
  /** 现有的 ciResend：ciDelivery.resend + ciStuckChanged */
  ciResend(item: CiItemRef): Promise<"sent" | CiSendSkip>;
  /** 这个 session 在「额度用完」那张卡片里（BTL-312）。 */
  limitWaiting?(sessionId: string): boolean;
  /** ticket 的验收条件和证据对照（BTL-318）；没有验收条件时 items 为空。 */
  dod?(ticketKey: string): DodView;
  /** 和 nowView 同一份提醒（不含 session_limited）。 */
  notices(): NowNotice[];
  reviews(): ReviewRequestRow[];
  reviewScope(): ReviewRequestScope;
  /** 记下的仓库 slug ∪ ticket_prs 里出现过的 slug */
  registeredSlugs(): string[];
  /** 不带 filter 的 board（首页）被取时调，做 R9 的补查。 */
  /** 切到首页时（turn:home-opened）：补查一次请你 review 的 PR。 */
  homeOpened(): void;
  /** 这个 PR 是 Shipherd 管的栈里、下面还有没合的层时，最近那层的分支（StackService.stackBelow）。 */
  stackBelow(prUrl: string, branch: string | null): string | null;
  /** 推 turn:changed。 */
  emit(): void;
  now(): number;
}

export const TURN_CHANGED_DEBOUNCE_MS = 200;

/** 本地今天 0 点。 */
export function localDayStart(now: number): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** 和「现在」页一样：开着终端或恢复失败的 Shipherd session 才算（彻底关掉的不算有人在推进，也不算要你接着说）。 */
const live = (s: Session & { termId?: string | null }): boolean =>
  (!!s.termId || !!s.wakeError) && s.origin === "shipherd" && s.replacedBy === null;


/** 一次 board / sendToAgent 里取齐的快照：needsYou、decisions、notices、ciUndelivered 只调一次接口。 */
interface Snap {
  now: number;
  reasons: Map<string, string>;
  categories: Map<string, InterruptCategory>;
  undeliveredPrs: Set<number>;
}

/** 一个 PR 的 turn 输入里不随活动变的部分（BTL-298）：活动只决定 pusher 在不在干活、什么时候停的，每次拼看板时现读。 */
interface PrGather {
  seen: string | null;
  w: WatchedPr;
  row: TicketPr;
  /** frozen：恢复失败，不在干任何事。 */
  pusher: { sessionId: string; frozen: boolean } | null;
  input: Omit<PrTurnInput, "pusher" | "ciUndelivered">;
  dod: TurnDodItem[];
}

/** 一个没关的 ticket 的 PR 部分：开着的 PR 数（awaitsDecision 用）和各 PR 的输入。 */
interface TicketPrs {
  openPrs: number;
  prs: PrGather[];
}

/** 一个 ticket 的 head session：t.sessions 里活着的。 */
function ticketHeads(t: TicketView): SessionView[] {
  return t.sessions.filter(live);
}

export class TurnService {
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly d: TurnServiceDeps) {}

  /**
   * 只算看板，不触发任何查询：第 2 层每次收到 turn:changed 都会重取。
   * 计时（BTL-265）：turn.board 是整个调用，里面包着 turn.input.*（缓存没命中时）和 turn.build，不要和它们加在一起算。
   */
  board(filter: TurnFilter | null): TurnBoard {
    return perfOp("turn.board", () => {
      const input = this.cachedInput();
      return perfOp("turn.build", () => buildTurnBoard(input, filter));
    });
  }

  /** 不按 ticket 折起来的全部条目（每日简报用，BTL-319）。 */
  allItems(): TurnItem[] {
    return allTurnItems(this.cachedInput());
  }

  /**
   * 每个没关闭的 PR 的 turn，按 PR 链接查（不分大小写）；查不到为 null。
   * 同一个 PR 挂在几个 ticket 上时 turn 跟 ticket 走（推的人按 ticket 找）：给了 ticketKey 就查那个 ticket 的，
   * 给了但那个 ticket 不认识这个 PR（不在看板上，比如归档了）时为 null，不借别的 ticket 的推的人；没给 ticketKey 时取第一个 ticket 的。
   * 总控的 list_prs、progress_overview 和 feature 汇总都用它，和看板是同一套算法。
   */
  prTurns(): (url: string, ticketKey?: string) => Turn | null {
    const byUrl = new Map<string, Turn>();
    const byTicket = new Map<string, Turn>();
    for (const t of this.cachedInput().tickets) {
      for (const p of t.prs) {
        const u = p.url.toLowerCase();
        if (!byUrl.has(u)) byUrl.set(u, p.turn);
        byTicket.set(`${t.key}\n${u}`, p.turn);
      }
    }
    return (url, ticketKey) => {
      const u = url.toLowerCase();
      return (ticketKey !== undefined ? byTicket.get(`${ticketKey}\n${u}`) : byUrl.get(u)) ?? null;
    };
  }

  private cachedInput(): BoardInput {
    const build = (): BoardInput => {
      const p = perfParts("turn.input");
      try {
        return this.d.readScope ? this.d.readScope(() => this.input(p)) : this.input(p);
      } finally {
        p.done();
      }
    };
    return this.d.cache ? this.d.cache(VIEW_KEYS.turnInput, build) : build();
  }

  /**
   * 看板的 PR 部分（BTL-298），按 ticket：找 recipient、读 PR 行、评论、风险、栈，原来占了 turn.input 的大半（Windows 上每次 140–190ms）。
   * 单独缓存在 turn.prs：活动变了（一分钟几十次）只作废 turn.input，这部分留着，pusher 在不在干活由 finishPr 每次现读。
   */
  private cachedPrs(): Map<string, TicketPrs> {
    const build = (): Map<string, TicketPrs> => {
      const p = perfParts("turn.prs");
      try {
        const run = () => {
          const out = new Map<string, TicketPrs>();
          for (const t of this.prTickets()) if (t.effectiveStatus !== "closed") out.set(t.key, this.ticketPrs(t, p));
          return out;
        };
        return this.d.readScope ? this.d.readScope(run) : run();
      } finally {
        p.done();
      }
    };
    return this.d.cache ? this.d.cache(VIEW_KEYS.turnPrs, build) : build();
  }

  /** 看板上的 ticket（没归档的），PR 部分用：有 ticketsAll 就从它取，和 allTickets() 是同一批。 */
  private prTickets(): TicketView[] {
    return this.d.ticketsAll ? this.d.ticketsAll().filter((t) => t.archivedAt === null) : this.allTickets();
  }

  private ticketPrs(t: TicketView, p: PerfParts): TicketPrs {
    const heads = ticketHeads(t).map((s) => s.id);
    // 开着的 PR（读过的、没放弃的，和 linkedOpen 一样算）：有的话不说「要你决定」，和进度页一致（awaitsDecision）。
    let openPrs = 0;
    const prs: PrGather[] = [];
    for (const w of p.run("status", () => this.d.prs(t.key))) {
      if (w.state === "open" && w.checkedAt > 0 && w.gaveUp !== true) openPrs++;
      const row = w.prId !== null ? this.d.prRow(w.prId) : null;
      const g = row ? p.run("turn", () => this.gatherPr(t.key, w, row, heads, p)) : null;
      if (g) prs.push(g);
    }
    return { openPrs, prs };
  }

  /** 切到首页（turn:home-opened）：补查请你 review 的 PR（离开时、一分钟内查过时由 poller 跳过）。 */
  homeOpened(): void {
    this.d.homeOpened();
  }

  /** 首页「发给 agent」：重新算这个 PR 的 turn，只有 you/unattended 且 canSend 时才走现有的递送路径。 */
  async sendToAgent(item: { ticketKey: string; pr: { repo: string; number: number; seen?: string } }): Promise<{ ok: boolean; reason?: TurnSendReason }> {
    const t = this.allTickets().find((x) => x.key === item.ticketKey);
    if (!t) return { ok: false, reason: "not_found" };
    const snap = this.snap();
    const heads = ticketHeads(t).map((s) => s.id);
    const repo = item.pr.repo.toLowerCase();
    let found: { prId: number; turn: Turn } | null = null;
    for (const w of this.d.prs(t.key)) {
      if (w.prId === null) continue;
      const r = this.d.prRow(w.prId);
      if (!r || r.slug.toLowerCase() !== repo || r.number !== item.pr.number) continue;
      const p = this.prInput(t.key, w, r, heads, snap);
      found = { prId: w.prId, turn: p?.turn ?? { owner: "idle", kind: "not_started" } };
      break;
    }
    if (!found) return { ok: false, reason: "not_found" };
    const turn = found.turn;
    if (turn.owner !== "you" || turn.kind !== "unattended" || !turn.canSend) return { ok: false, reason: "not_sendable" };
    try {
      if (turn.why === "ci_failing" || turn.why === "ci_undelivered") {
        const r = await this.d.ciResend({ kind: "pr", id: found.prId });
        return r === "sent" ? { ok: true } : { ok: false, reason: r };
      }
      if (turn.why === "changes_requested") {
        const n = await this.d.comments.sendAll(found.prId, item.pr.seen ?? null);
        if (n === "stale") return { ok: false, reason: "comments_changed" };
        return n > 0 ? { ok: true } : { ok: false, reason: "no_comments" };
      }
      return { ok: false, reason: "not_sendable" };
    } finally {
      this.changed();
    }
  }

  /** 防抖 TURN_CHANGED_DEBOUNCE_MS 后 emit。 */
  changed(): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.d.emit();
    }, TURN_CHANGED_DEBOUNCE_MS);
    this.timer.unref?.();
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  // ---------- 拼 BoardInput ----------

  private snap(): Snap {
    const ny = this.d.needsYou();
    const undeliveredPrs = new Set<number>();
    for (const c of this.d.ciUndelivered()) if (c.item.kind === "pr") undeliveredPrs.add(c.item.id);
    return { now: this.d.now(), reasons: ny.reasons, categories: ny.categories, undeliveredPrs };
  }

  /** 单独的 ticket 加 feature 下的 ticket，去重、去掉归档的。 */
  private allTickets(): TicketView[] {
    const out = new Map<string, TicketView>();
    for (const t of [...this.d.tickets(), ...this.d.features().flatMap((f) => f.tickets)]) {
      if (t.archivedAt === null && !out.has(t.key)) out.set(t.key, t);
    }
    return [...out.values()];
  }

  private headId(id: string): string {
    return this.d.head(id)?.id ?? id;
  }

  /** 一个 PR 的 BoardPr（R1、R2、R7）。关掉的、没有 PR 行的为 null。 */
  private prInput(ticketKey: string, w: WatchedPr, row: TicketPr, heads: string[], s: Snap): BoardPr | null {
    const g = this.gatherPr(ticketKey, w, row, heads);
    return g ? this.finishPr(g, s) : null;
  }

  /** prInput 里不看活动的部分。关掉的为 null。 */
  private gatherPr(ticketKey: string, w: WatchedPr, row: TicketPr, heads: string[], p?: PerfParts): PrGather | null {
    if (w.prId === null || w.state === null || w.state === "closed") return null;
    const prId = w.prId;
    // 每一项各记一次时间（BTL-301：Windows 上 turn.prs.turn 一次约 60 ms，要看得出花在哪一项上，再决定挪去哪）。
    const part = <T>(name: string, fn: () => T): T => (p ? p.run(`turn.${name}`, fn) : fn());
    const det = w.detail;
    let pusher: PrGather["pusher"] = null;
    if (w.repoId !== null) {
      const repoId = w.repoId;
      const rec = part("recipient", () => this.d.recipient(ticketKey, repoId, w.branch || row.headBranch || ""));
      if (rec.ok) {
        const id = part("head", () => this.headId(rec.sessionId));
        const head = part("head", () => this.d.head(id));
        pusher = { sessionId: id, frozen: !!head?.wakeError };
      }
    }
    // R2：当前 head 的 CI 结论递给了 pusher（旧行 delivered_to 为 null 时不比）
    const ciDeliveredAt =
      pusher && row.deliveredAt !== null && row.deliveredKey === deliveryKey(row) && (row.deliveredTo === null || this.headId(row.deliveredTo) === pusher.sessionId)
        ? row.deliveredAt
        : null;
    const dod = part("dod", () => this.d.dod?.(ticketKey).items.map((i) => ({ id: i.id, text: i.text, met: i.met, ...(i.noPr.length > 0 && { noPr: i.noPr }) })) ?? []);
    const seen = pusher !== null ? part("comments", () => this.d.comments.sendableSeen(prId)) : null;
    return {
      w, row, pusher, dod, seen,
      input: {
        state: w.state,
        isDraft: det?.isDraft ?? row.isDraft,
        ci: w.ci,
        review: w.review,
        reviewers: det?.reviewers ?? row.reviewers,
        reviewRequests: det?.reviewRequests ?? row.reviewRequests,
        mergeable: det?.mergeable ?? row.mergeable,
        mergeState: det?.mergeState ?? row.mergeState,
        mergeQueued: part("mergeQueued", () => [...heads, ...(pusher ? [pusher.sessionId] : [])].some((id) => this.d.mergeQueued(id))),
        risk: part("risk", () => this.d.risk(prId, w.headSha)),
        ciDeliveredAt,
        commentsDeliveredAt: pusher ? part("comments", () => this.d.comments.deliveredAt(prId, pusher.sessionId)) : null,
        // 这次结论已经递过（标记相同）时 ciResend 只会回 delivered：没有能再发的东西。
        canResendCi: w.ci === "failing" && pusher !== null && row.deliveredKey !== deliveryKey(row),
        canSendComments: seen !== null,
        stackBelow: part("stack", () => this.d.stackBelow(w.url ?? row.url, w.branch || row.headBranch || null)),
        evidenceMissing: dod.some((i) => !i.met),
      },
    };
  }

  /** 加上看活动的部分（pusher 在不在干活、什么时候停的）和这次快照里没递出去的 CI，算出 turn。 */
  private finishPr(g: PrGather, s: Snap): BoardPr | null {
    const { w, row } = g;
    const det = w.detail;
    const id = g.pusher?.sessionId;
    const pusher = g.pusher === null || id === undefined ? null
      : g.pusher.frozen ? { sessionId: id, working: false, stoppedAt: s.now }
      : { sessionId: id, working: isWorking(this.d.activity(id)), stoppedAt: this.d.lastReplyAt(id) };
    const turn = prTurn({ ...g.input, pusher, ciUndelivered: w.prId !== null && s.undeliveredPrs.has(w.prId) });
    if (turn === null) return null;
    // 没有更好的时间时用关联上的时间，不用 checkedAt：那是安静的写，turn.prs 不跟着重拼（BTL-298 后续 2），会停在某次轮询上。
    const since = turn.owner === "done" ? (row.mergedAt ?? row.linkedAt) : (det?.statusChangedAt ?? row.statusChangedAt ?? row.openedAt ?? row.linkedAt);
    return {
      repo: row.slug, number: row.number, title: det?.title ?? row.title ?? `#${row.number}`, url: w.url ?? row.url,
      turn, since, mergedAt: row.mergedAt, ...(g.dod.length > 0 && { dod: g.dod }), ...(g.seen !== null && { seen: g.seen }),
    };
  }

  private sessionInput(
    s: Session, target: NowTarget, title: string | null, ask: InboxItem | null, report: { kind: ReportKind; text: string; at: number } | null, snap: Snap,
  ): TimedTurn {
    const reason = snap.reasons.get(s.id);
    return sessionTurn({
      sessionId: s.id, target, title,
      activity: this.d.activity(s.id),
      ask: ask ? { id: ask.id, question: ask.text, options: ask.options, at: ask.createdAt } : null,
      needsYou: reason === undefined ? null : { reason, category: snap.categories.get(s.id) ?? "question" },
      lastReport: report,
      refreshing: this.d.refreshing(s.id),
      limitWaiting: this.d.limitWaiting?.(s.id) ?? false,
      stoppedAt: this.d.lastReplyAt(s.id),
      now: snap.now,
    });
  }

  private input(p: PerfParts): BoardInput {
    const snap = p.run("snap", () => this.snap());
    const now = snap.now;
    const features = p.run("views", () => this.d.features()).filter((f) => f.archivedAt === null);
    const featureIds = new Set(features.map((f) => f.id));
    const tickets = p.run("views", () => this.allTickets());
    const prParts = this.cachedPrs();
    const loose: LooseItem[] = [];

    // R6：ask_user 按提问 session 的 head 分组（pendingDecisions 已经按时间排好）
    const asks = new Map<string, InboxItem[]>();
    for (const a of p.run("decisions", () => this.d.decisions())) {
      const h = this.headId(a.sessionId);
      asks.set(h, [...(asks.get(h) ?? []), a]);
    }
    const askTurn = (a: InboxItem, sessionId: string): TimedTurn => ({
      turn: { owner: "you", kind: "answer", question: a.text, options: a.options, askId: a.id, sessionId }, since: a.createdAt,
    });

    // 各 ticket 的 head；认得的 head 才把第一条 ask 当 sessionTurn 的输入
    const headsOf = new Map(tickets.map((t) => [t.key, ticketHeads(t)]));
    const coords = p.run("coords", () => this.d.coordinators());
    const known = new Set<string>([...[...headsOf.values()].flat().map((s) => s.id), ...coords.map((c) => c.session.id)]);
    const board = new Map<string, BoardTicket>();
    for (const t of tickets) {
      board.set(t.key, { key: t.key, name: t.title ?? t.key, featureId: t.featureId !== null && featureIds.has(t.featureId) ? t.featureId : null, prs: [], others: [], moreAsks: [] });
    }
    const orphanAsk = (a: InboxItem, sessionId: string) => {
      const bt = a.ticketKey !== null ? board.get(a.ticketKey) : undefined;
      if (bt) bt.moreAsks.push(askTurn(a, sessionId));
      else loose.push({ ...askTurn(a, sessionId), featureId: a.featureId });
    };
    for (const [h, list] of asks) if (!known.has(h)) for (const a of list) orphanAsk(a, h);

    // R5：要你动手的提醒挂到 ticket 上，或者进 loose。评论等着的提醒等 PR 算完再挂（见下）。
    const placeNotice = (n: NowNotice, tt: TimedTurn, key: string | null, target: NowTarget | null) => {
      const bt = key !== null ? board.get(key) : undefined;
      if (bt) bt.others.push(tt);
      else loose.push({ ...tt, featureId: target?.page === "feature" ? target.id : null });
    };
    const prNotices: { n: NowNotice; tt: TimedTurn; key: string | null; target: NowTarget | null }[] = [];
    // 关了的 ticket（BTL-270）：PR 可能没跟着关（没勾、或者 gh 失败），它的评论等着、CI 没递出去都不再要你动手，
    // 不然会盖过「已关闭」、让这张又成了要你处理的。没回答的提问另算，照样出卡。
    const closedKeys = new Set(tickets.filter((t) => t.effectiveStatus === "closed").map((t) => t.key));
    for (const n of p.run("notices", () => this.d.notices())) {
      if (!noticeNeedsYou(n) || n.kind === "session_limited") continue;
      if (n.kind === "comments_waiting" && closedKeys.has(n.waiting.ticketKey)) continue;
      if (n.kind === "ci_undelivered" && closedKeys.has(n.ci.ticketKey)) continue;
      const since = n.kind === "ci_undelivered" ? n.ci.since : n.kind === "comments_waiting" ? n.waiting.since : n.kind === "flow_proposal" ? n.at : n.kind === "independent_review" ? (n.review.at ?? now) : now;
      const tt: TimedTurn = { turn: { owner: "you", kind: "shipherd", notice: n }, since };
      const target = "target" in n ? n.target : null;
      const key = n.kind === "ci_undelivered" ? n.ci.ticketKey
        : n.kind === "comments_waiting" ? n.waiting.ticketKey
        : n.kind === "stack" ? (n.stack.ticketKey ?? null)
        : target?.page === "ticket" ? target.key : null;
      if (n.kind === "comments_waiting" || (n.kind === "ci_undelivered" && n.ci.item.kind === "pr")) prNotices.push({ n, tt, key, target });
      else placeNotice(n, tt, key, target);
    }

    // PR 行能接住的提醒等 PR 算完再挂（按 prId 认，多仓库里 PR 号会重）：
    // 「要求修改、没人在改」且能一键发的 PR，吞掉它的评论等着；CI 失败的 PR，行上已经显示没递出去，吞掉它的 ci_undelivered
    //（CI 通过的结论也会递，递不出去时 PR 行不显示，提醒要留着）。
    const sendableReview = new Set<number>();
    const failingCi = new Set<number>();
    for (const t of tickets) {
      const bt = board.get(t.key)!;
      const heads = headsOf.get(t.key) ?? [];
      if (t.effectiveStatus === "closed") {
        // 关了、不做了（BTL-270）：不再看 PR 和 session 的轮次（不会再挂「卡住」），算结束；没回答的提问照样各出一张。
        for (const s of heads) for (const a of asks.get(s.id) ?? []) bt.moreAsks.push(askTurn(a, s.id));
        bt.others.push({ turn: { owner: "done", kind: "closed" }, since: t.closure?.at ?? now });
        continue;
      }
      // PR 部分从 turn.prs 取（BTL-298）；同一批 ticket 拼的，取不到（不该有）就当场拼。
      const part = prParts.get(t.key) ?? this.ticketPrs(t, p);
      const openPrs = part.openPrs;
      for (const g of part.prs) {
        const pr = p.run("prs.finish", () => this.finishPr(g, snap));
        const prId = g.w.prId;
        if (!pr || prId === null) continue;
        bt.prs.push(pr);
        if (pr.turn.owner === "you" && pr.turn.kind === "unattended" && pr.turn.why === "changes_requested" && pr.turn.canSend) sendableReview.add(prId);
        if (g.w.ci === "failing") failingCi.add(prId);
      }
      const report = heads.length > 0 ? p.run("sessions", () => this.d.lastReport(t.key)) : null;
      // 最近一条 report 只算在交它的那条链上：多仓库 ticket 里别的 session 不跟着「报告做不下去」。
      const reportHead = report && report.sessionId !== null ? this.headId(report.sessionId) : null;
      for (const s of heads) {
        const [first, ...rest] = asks.get(s.id) ?? [];
        const own = report !== null && (reportHead === null ? heads.length === 1 : reportHead === s.id) ? report : null;
        bt.others.push(p.run("sessions", () => this.sessionInput(s, { page: "ticket", key: t.key, sessionId: s.id }, t.title, first ?? null, own, snap)));
        for (const a of rest) bt.moreAsks.push(askTurn(a, s.id));
      }
      // R4：ticket 级的
      if (t.effectiveStatus === "blocked") {
        const first = heads[0];
        bt.others.push({ turn: { owner: "you", kind: "stuck", source: "ticket_blocked", detail: null, sessionId: first?.id ?? null }, since: (first && this.d.lastReplyAt(first.id)) ?? now });
      }
      // PR 都关了没合（BTL-270）：要你决定还做不做（重开 PR、开新的，或者 close_ticket）。存的状态还没跟上、PR 已经重开了的不算。
      if (awaitsDecision(t.effectiveStatus, openPrs)) {
        bt.others.push({ turn: { owner: "you", kind: "stuck", source: "ticket_needs_decision", detail: null, sessionId: heads[0]?.id ?? null }, since: (heads[0] && this.d.lastReplyAt(heads[0].id)) ?? now });
      }
      if (bt.prs.length === 0 && t.effectiveStatus === "done") {
        bt.others.push({ turn: { owner: "done", kind: "merged" }, since: now });
      }
    }

    for (const { n, tt, key, target } of prNotices) {
      // 有仓库外的人写的：「发给 agent」不带它们，提醒要留着（BTL-324）。
      if (n.kind === "comments_waiting" && sendableReview.has(n.waiting.prId) && !n.waiting.outside) continue;
      if (n.kind === "ci_undelivered" && n.ci.item.kind === "pr" && failingCi.has(n.ci.item.id)) continue;
      placeNotice(n, tt, key, target);
    }

    // R6：总控 session 要你的才进 loose
    for (const c of coords) {
      const [first, ...rest] = asks.get(c.session.id) ?? [];
      const tt = p.run("coords", () => this.sessionInput(c.session, c.target, c.title, first ?? null, null, snap));
      // 总控停在提示符等输入是常态，不算要你动手：只有问你、卡住和 Shipherd 提醒进 loose。
      if (tt.turn.owner === "you" && tt.turn.kind !== "unattended") loose.push({ ...tt, featureId: c.featureId });
      for (const a of rest) loose.push({ ...askTurn(a, c.session.id), featureId: c.featureId });
    }

    const reviews = p.run("reviews", () => {
      const registered = new Set(this.d.registeredSlugs().map((x) => x.toLowerCase()));
      return scopeReviews(this.d.reviews(), this.d.reviewScope(), registered).map((r) => ({
        repo: r.slug, number: r.number, title: r.title, url: r.url, author: r.author, since: r.firstSeenAt,
      }));
    });

    return {
      features: features.map((f) => ({ id: f.id, name: f.name })),
      tickets: [...board.values()],
      loose,
      reviews,
      dayStart: localDayStart(now),
      now,
    };
  }
}
