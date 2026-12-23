import { NOTES_GROUP, parseNote, type MemoryItem } from "../../shared/memory";
import type { MemoryWrite } from "../../shared/memory-write";
import { effectiveStatus, type Feature, type Session, type Ticket } from "../../shared/types";
import type { EpicArchiveEntry } from "../db/epic-archive-repo";
import type { FlowItemRow } from "../db/infoflow-repo";
import { maskSecrets } from "../infoflow/secrets";
import { brainEpicScope, brainScopeOf, brainTicketScope, GLOBAL_SCOPE, statecoreScopeOf } from "./brain-scope";
import { BRAIN_REMEMBER_MAX, isBrainRememberKind, type BrainKind } from "../../shared/brain";
import { brainTarget, brainWritable, type BrainCaller } from "./brain-search";
import { bodyKey, noteKey, type BrainEntry, type BrainScopeRow, type BrainStore, type NewBrainEntry } from "./brain-store";

export interface BrainServiceDeps {
  /** 账本；打不开（版本更新、磁盘坏了）时为 null：所有写入都不做，其他照常。 */
  store: BrainStore | null;
  /** StateCore 一个 scope 现在的笔记（打开、读、关闭）。 */
  facts(statecoreScope: string): Promise<MemoryItem[]>;
  /** 链上最新的 session。 */
  head(sessionId: string): Pick<Session, "id" | "ticketKey" | "featureId"> | null;
  ticketFeature(key: string): number | null;
  /** 全部 ticket、epic（含归档的）。 */
  tickets(): Pick<Ticket, "key" | "title" | "status" | "statusManual" | "featureId" | "archivedAt" | "repos">[];
  features(): Pick<Feature, "id" | "name" | "archivedAt" | "repos">[];
  /** epic 记忆的存档（BTL-246）。 */
  archive(featureId: number): EpicArchiveEntry[];
  /** 仓库路径 → slug（RepoIdentity 的缓存，异步，git 失败为 null）。 */
  slugOf(path: string): Promise<string | null>;
  /** 规矩的产品（lesson_products）：判断仓库属于哪个产品和规矩、准入策略用同一份数据。 */
  productsOf(slug: string): { id: number; name: string }[];
  products(): { id: number; name: string }[];
  now(): number;
  log(msg: string, err?: unknown): void;
  /** 回填时每个范围之间歇一下，不连着占主线程（StateCore 的读是同步的）。测试里给立即返回的。 */
  pause?(): Promise<void>;
}

/** 一条交接或汇报（kind status）：同一个范围、同一种来源的新 status 取代旧的。 */
export interface BrainStatus {
  scope: string;
  origin: "handoff" | "report";
  originRef: string;
  text: string;
  saidAt: number;
  sourceSession?: string | null;
  sourceTicket?: string | null;
  sourceEpic?: number | null;
}

/** brain_remember 的结果：写到哪一层、哪一条；写不了时说为什么（范围写法认不出、不能写到那一层、账本不可用）。 */
export type BrainRememberResult =
  | { ok: true; id: number; scope: string; label: string | null; duplicate: boolean }
  | { ok: false; why: "unavailable" | "bad_text" | "bad_kind" | "unknown" | "ambiguous" | "needs_name" | "none" | "several" | "not_writable"; choices?: string[] };

/** 这条笔记是谁写的（模型 remember 的 hook 带来的）：对上 StateCore 里同一条时记上来源和时间。 */
interface NoteHint {
  note: string;
  saidAt: number;
  sourceSession: string;
  sourceTicket: string | null;
  sourceEpic: number | null;
}

const SCOPES_REFRESH_MS = 5000;
const defaultPause = () => new Promise<void>((r) => setTimeout(r, 20));

/** 这个 session 属于哪个 epic：ticket session 看 ticket 的，总控和修复 session 看自己的 featureId。 */
function featureOf(d: { ticketFeature(ticketKey: string): number | null }, s: { ticketKey: string | null; featureId: number | null }): number | null {
  return s.ticketKey !== null ? d.ticketFeature(s.ticketKey) : s.featureId;
}

/**
 * 大脑账本的写入口（BTL-280 第 1 步，设计 §2.2）。都挂在已有路径上，不新增抽取：
 * - infoflow 跟进完一条要点（flow）、撤销了（flowRetracted）；
 * - 模型往三个记忆 server 里 remember / forget（memoryWrite，来自 hook 信封）：对一遍那个 scope 现在的笔记，
 *   用 facts() 的公开结果把 factKey 对上账本条目；StateCore 回的 superseded 记成作废；
 * - Shipherd 自己写了 StateCore（scopeWritten）：同样对一遍；
 * - 交接、汇报（status）。
 * 启动时回填（backfill）：各 scope 现在的笔记和 epic 存档，按来源标识幂等，重启不重复写。
 * 被 30 条上限挤掉、被挪进存档的笔记在账本里照旧 active：账本是完整的记录，只有作废、撤回才改状态。
 * 所有异步的活排在一个串行队列里；每次写账本都是在一个事务里重新读、再写，不沿用 await 之前的快照。
 */
export class BrainService {
  private queue: Promise<void> = Promise.resolve();
  private stopped = false;
  /** 已经排上、还没开始对的范围：同一个只排一次。 */
  private readonly queued = new Set<string>();
  private scopesTimer: ReturnType<typeof setTimeout> | null = null;
  private refreshing: Promise<void> | null = null;
  private refreshAgain = false;

  constructor(private readonly d: BrainServiceDeps) {}

  get available(): boolean {
    return this.d.store !== null && !this.stopped;
  }

  /** 账本写入出错只记日志：大脑是附加的记录，不能让调用方（infoflow、汇报、记忆同步）跟着失败。返回写成了没有。 */
  private write(label: string, fn: (s: BrainStore) => void): boolean {
    const s = this.d.store;
    if (!s || this.stopped) return false;
    try {
      fn(s);
      return true;
    } catch (e) {
      this.d.log(`brain: ${label} failed`, e);
      return false;
    }
  }

  private enqueue(label: string, fn: () => Promise<void>): Promise<void> {
    const run = this.queue.then(async () => {
      if (!this.available) return;
      try {
        await fn();
      } catch (e) {
        this.d.log(`brain: ${label} failed`, e);
      }
    });
    this.queue = run;
    return run;
  }

  /** 队列清空时 resolve。 */
  idle(): Promise<void> {
    return this.queue.then(() => this.refreshing ?? undefined);
  }

  stop(): void {
    this.stopped = true;
    if (this.scopesTimer) clearTimeout(this.scopesTimer);
    this.scopesTimer = null;
  }

  private sourcesOf(sessionId: string): { sourceSession: string; sourceTicket: string | null; sourceEpic: number | null } {
    const h = this.d.head(sessionId);
    return { sourceSession: h?.id ?? sessionId, sourceTicket: h?.ticketKey ?? null, sourceEpic: h ? featureOf(this.d, h) : null };
  }

  /**
   * infoflow 跟进完一条要点（不是重复的）。note：写进 StateCore 的那条原文（没写进记忆的为 null，fyi、low 也记）。
   * 同一条笔记已经被对 scope 时当成 statecore 记进来了的，补上要点的种类、说话人和来源，不另记一条。
   */
  flow(item: FlowItemRow, note: string | null, saidAt: number): void {
    const scope = brainScopeOf(item.scope ?? item.area);
    if (!scope) return;
    const src = this.sourcesOf(item.sessionId);
    const e: NewBrainEntry = {
      scope, kind: item.kind, text: item.text, speaker: item.speaker, ...src, sourceEpic: item.featureId ?? src.sourceEpic,
      origin: "infoflow", originRef: String(item.id), saidAt, note, important: item.importance === "high",
    };
    this.write(`recording flow item ${item.id}`, (s) =>
      s.tx(() => {
        if (s.byOrigin("infoflow", e.originRef)) return;
        const seen = note ? s.activeNote(scope, { note }) : null;
        if (seen && s.adopt(seen.id, e)) return;
        s.record(e);
      }),
    );
  }

  /** 这条要点撤销了（用户撤销、状态变化已经不成立、等记忆时不要了）：账本里它那条撤回，不管 StateCore 那边忘没忘掉。 */
  flowRetracted(item: FlowItemRow): void {
    const scope = brainScopeOf(item.scope ?? item.area);
    this.write(`retracting flow item ${item.id}`, (s) =>
      s.tx(() => {
        const own = s.byOrigin("infoflow", String(item.id));
        if (own) s.retract(own.id, "undo");
        // 对 scope 时先当成 statecore 记进来、还没被这条要点认领的那一条。
        const seen = scope && item.note ? s.activeNote(scope, { note: item.note }) : null;
        if (seen && seen.origin === "statecore") s.retract(seen.id, "undo");
        // 账本里还什么都没有（等记忆时就撤销了）：留一条撤回的墓碑，带上笔记的 key。之后对 scope 读到 StateCore 里还没忘掉的那句，
        // 认得出它已经撤回，不当成新笔记记成有效；这条要点之后再 flow 进来也不会再记。
        if (!own && !seen && scope) {
          const { entry } = s.record({
            scope, kind: item.kind, text: item.text, speaker: item.speaker, ...this.sourcesOf(item.sessionId),
            origin: "infoflow", originRef: String(item.id), saidAt: this.d.now(), note: item.note,
          });
          s.retract(entry.id, "undo");
        }
      }),
    );
  }

  /** 一份交接或一条汇报。同一个范围、同一种来源里只有最新的（按说的时间）还 active，其余的被它取代。 */
  status(o: BrainStatus): void {
    if (!o.text.trim()) return;
    this.write(`recording ${o.origin} ${o.originRef}`, (s) =>
      s.tx(() => {
        s.record({ ...o, kind: "status", speaker: "agent" });
        const [newest, ...older] = s.active(o.scope).filter((e) => e.kind === "status" && e.origin === o.origin);
        for (const e of older) s.supersede(e.id, newest.id, "newer_status");
      }),
    );
  }

  /**
   * session 用 brain_remember 直接记一条到账本（第 2 步，设计 §2.3）：只进账本，不进 StateCore。写到哪一层和 brain_search 解析范围写法是同一个函数，
   * 能不能写看 brainWritable（ticket session 不能写全局）。在一个事务里现读范围目录再写；同一层已经有一模一样（规范化后）还 active 的，不重复记。
   */
  remember(caller: BrainCaller, r: { text: string; scope: string; kind?: BrainKind }, sessionId: string): BrainRememberResult {
    const s = this.d.store;
    if (!s || this.stopped) return { ok: false, why: "unavailable" };
    const text = r.text.trim();
    if (!text || text.length > BRAIN_REMEMBER_MAX) return { ok: false, why: "bad_text" };
    if (r.kind !== undefined && !isBrainRememberKind(r.kind)) return { ok: false, why: "bad_kind" };
    try {
      return s.tx((): BrainRememberResult => {
        const dir = s.directory();
        const t = brainTarget(dir, caller, r.scope);
        if (!t.ok) return { ok: false, why: t.why, ...(t.choices && { choices: t.choices }) };
        if (!brainWritable(dir, caller, t.scope)) return { ok: false, why: "not_writable" };
        const label = dir.get(t.scope)?.label ?? null;
        // 账本里存的是打过码的原文：拿打过码的比，带密钥的同一句也认得出是重复。
        const key = bodyKey(maskSecrets(text));
        const same = s.active(t.scope).find((e) => bodyKey(e.text) === key);
        if (same) return { ok: true, id: same.id, scope: t.scope, label, duplicate: true };
        const now = this.d.now();
        const e: NewBrainEntry = {
          scope: t.scope, kind: r.kind ?? "note", text, speaker: "agent", ...this.sourcesOf(sessionId),
          origin: "brain", originRef: `${t.scope}:${sessionId}:${key}`, saidAt: now,
        };
        let rec = s.record(e);
        // 同一个 session 以前记过、后来被撤回或取代的同一句：另记一条新的。
        if (!rec.created && rec.entry.status !== "active") rec = s.record({ ...e, originRef: `${e.originRef}@${now}` });
        return { ok: true, id: rec.entry.id, scope: t.scope, label, duplicate: false };
      });
    } catch (e) {
      this.d.log("brain: brain_remember failed", e);
      return { ok: false, why: "unavailable" };
    }
  }

  /** 模型往记忆 server 里写了一次（hook 信封）。写到哪个 scope 按 server 和这个 session 定，和 mcp-config 挂 server 的规则一样。 */
  memoryWrite(w: MemoryWrite): Promise<void> {
    const head = this.d.head(w.author);
    if (!head || !this.available) return Promise.resolve();
    const epic = featureOf(this.d, head);
    const scope =
      w.server === "shipherd-workspace" ? GLOBAL_SCOPE
      : w.server === "shipherd-feature" ? (epic === null ? null : brainEpicScope(epic))
      : head.ticketKey === null ? null : brainTicketScope(head.ticketKey);
    if (!scope) return Promise.resolve();
    if (w.op === "forget") {
      return this.enqueue(`forget in ${scope}`, async () => {
        this.write(`forget in ${scope}`, (s) =>
          s.tx(() => {
            const e = s.activeNote(scope, { factKey: w.factKey });
            // 撤回时间按 forget 实际发生的时刻（hook 时间），不按队列执行到它的时刻：队列被回填占住时，
            // 之后那次 remember 的 hook 时间可能比执行时刻还早，对账时要能认出它是撤回之后又记的。
            if (e) s.retract(e.id, "forget", w.at);
            else this.d.log(`brain: forget in ${scope} matched no entry`);
          }),
        );
      });
    }
    // consolidate 存的是长对话上下文（事件，不是笔记），不进账本。
    if (w.consolidate) return Promise.resolve();
    const hint: NoteHint = { note: w.text, saidAt: w.at, sourceSession: head.id, sourceTicket: head.ticketKey, sourceEpic: epic };
    return this.enqueue(`remember in ${scope}`, async () => {
      await this.reconcileNow(scope, hint);
      const old = w.superseded;
      if (old === null) return;
      this.write(`superseding in ${scope}`, (s) =>
        s.tx(() => {
          const prev = s.activeNote(scope, { note: old });
          let next: BrainEntry | null = s.activeNote(scope, { note: w.text });
          if (!next) {
            // 这次改写在对账读 StateCore 之前又被改写了（A → B → C 连着排队，读到的只有 C）：B 照 hook 带来的原文记一条，
            // A 由它取代，之后 C 的那次再取代它，不留下 A 一直有效。账本里这句已经有过、在 hook 之后才撤回或取代的，不重记。
            const last = s.lastNote(scope, { note: w.text });
            if (!last || w.at > last.changedAt) {
              const managed = parseNote(w.text);
              next = s.record({
                scope, kind: managed?.kind === "decision" ? "decision" : "note", text: w.text, speaker: "agent",
                sourceSession: hint.sourceSession, sourceTicket: hint.sourceTicket, sourceEpic: hint.sourceEpic,
                origin: "remember", originRef: `${scope}:${w.author}:${w.at}:${noteKey(w.text)}`, saidAt: w.at, note: w.text,
              }).entry;
            }
          }
          if (prev && next) s.supersede(prev.id, next.id, "statecore_revision");
        }),
      );
    });
  }

  /**
   * Shipherd 自己写了 StateCore 的这个 scope（记忆同步、要点、经验）：排一次对账。
   * epic 的同步可能刚把最旧的笔记挪进存档（BTL-246）：存档也对一遍，挪走之前没来得及记的不丢。
   */
  scopeWritten(statecoreScope: string): void {
    const scope = brainScopeOf(statecoreScope);
    if (!scope || this.queued.has(scope) || !this.available) return;
    this.queued.add(scope);
    const epic = /^epic:(\d+)$/.exec(scope);
    void this.enqueue(`reconcile ${scope}`, async () => {
      this.queued.delete(scope);
      await this.reconcileNow(scope);
      if (epic) this.backfillArchive(Number(epic[1]));
    });
  }

  /**
   * 对一遍这个范围在 StateCore 里现在的笔记：账本里没有的记进来（statecore），有的补上 factKey（之后 forget 只给 factKey）。
   * 不在 StateCore 里的不动（可能是被挤掉、挪进了存档）。Shipherd 的 [decision:…] 笔记换了说法时，旧说法被新的取代。
   * [followup:…] 是待办状态，交接里有，不进账本。返回读到了 StateCore、也写进了账本没有。
   * 摘要起点（startDigests）以前就在 StateCore 里的（StateCore 给的时间更早，或者没给时间），除了这次 remember 自己那条，
   * 都是回填、对账读进来的历史：标成 history，总控的摘要不推。起点以后 session、Shipherd 新写的不算，不管是哪条路径读进来的。
   */
  private async reconcileNow(scope: string, hint?: NoteHint): Promise<boolean> {
    const sc = statecoreScopeOf(scope);
    if (!sc) return false;
    let items: MemoryItem[];
    try {
      items = await this.d.facts(sc);
    } catch (e) {
      this.d.log(`brain: reading ${sc} failed`, e);
      return false;
    }
    const notes = items.filter((i) => i.group === NOTES_GROUP && parseNote(i.text)?.kind !== "followup");
    const present = new Set(notes.map((i) => noteKey(i.text)));
    const hinted = hint ? noteKey(hint.note) : null;
    const now = this.d.now();
    return this.write(`reconciling ${scope}`, (s) =>
      s.tx(() => {
        const from = s.digestsStartedAt() ?? now;
        for (const i of notes) {
          const managed = parseNote(i.text);
          const existing = s.activeNote(scope, { factKey: i.factKey, note: i.text });
          const own = hint && hinted === noteKey(i.text) ? hint : null;
          const created = (i.createdAt && Date.parse(i.createdAt)) || null;
          const history = own === null && (created === null || created < from);
          let id: number;
          if (existing) {
            s.setFactKey(existing.id, i.factKey);
            // 之前的对账（同一轮并行的另一次 remember、Shipherd 的同步）先把它记进来了，那时还不知道是谁写的：现在对上了，补上来源。
            if (own && existing.sourceSession === null) s.claimSource(existing.id, own);
            id = existing.id;
          } else {
            // 账本里这句最近一次是被撤回的（撤销、forget），而且没有撤回之后「又记了一次」的证据（模型在撤回之后 remember 了它，
            // 或者 StateCore 给的时间在撤回之后）：读到的是撤回之前的旧结果、或者 forget 没成功，不把撤回翻回来。
            const last = s.lastNote(scope, { factKey: i.factKey, note: i.text });
            if (last?.status === "retracted" && !((own !== null && own.saidAt > last.changedAt) || (created !== null && created > last.changedAt))) continue;
            const at = created ?? now;
            const e: NewBrainEntry = {
              scope, kind: managed?.kind === "decision" ? "decision" : "note", text: i.text, speaker: "agent",
              ...(own && { sourceSession: own.sourceSession, sourceTicket: own.sourceTicket, sourceEpic: own.sourceEpic }),
              origin: "statecore", originRef: `${scope}:${i.factKey}:${i.createdAt ?? ""}`, saidAt: own ? own.saidAt : at, note: i.text, factKey: i.factKey,
              history,
            };
            let r = s.record(e);
            // 忘掉以后又记了同一句、StateCore 没给时间（没登记的条目）：来源标识和撤回的那条一样，另记一条新的。
            if (!r.created && r.entry.status !== "active") r = s.record({ ...e, originRef: `${e.originRef}@${now}` });
            id = r.entry.id;
          }
          if (managed?.kind !== "decision") continue;
          for (const old of s.active(scope)) {
            if (old.id === id || old.noteKey === null || present.has(old.noteKey)) continue;
            const p = parseNote(old.text);
            if (p?.kind === "decision" && p.id === managed.id) s.supersede(old.id, id, "statecore_revision", { history });
          }
        }
      }),
    );
  }

  /** epic 存档里的笔记（从 StateCore 挪出去的、旧 epic 抄过来的）：账本里这个范围没有同一句的才记。 */
  private backfillArchive(featureId: number): boolean {
    const scope = brainEpicScope(featureId);
    const entries = this.d.archive(featureId).filter((e) => e.text.trim());
    if (entries.length === 0) return true;
    return this.write(`backfilling archive of ${scope}`, (s) =>
      s.tx(() => {
        for (const e of entries) {
          // 账本里这句已经有过（不管现在是有效、被取代还是撤回了）：存档是旧的快照，不能把它翻回有效。
          if (s.lastNote(scope, { note: e.text })) continue;
          s.record({ scope, kind: "note", text: e.text, speaker: "agent", origin: "archive", originRef: String(e.id), saidAt: e.notedAt, note: e.text });
        }
      }),
    );
  }

  /**
   * 启动时回填：全局、每个 epic（加上它的存档）、每个 ticket，一个范围排一次，中间歇一下。
   * 归档了的 epic、ticket 内容不会再变，回填成功一次以后记下来，之后的启动不再读。
   */
  async backfill(): Promise<void> {
    const pause = this.d.pause ?? defaultPause;
    const todo: { scope: string; done: boolean; featureId?: number }[] = [
      { scope: GLOBAL_SCOPE, done: false },
      ...this.d.features().map((f) => ({ scope: brainEpicScope(f.id), done: f.archivedAt !== null, featureId: f.id })),
      ...this.d.tickets().map((t) => ({ scope: brainTicketScope(t.key), done: t.archivedAt !== null })),
    ];
    for (const t of todo) {
      if (!this.available) return;
      const mark = `backfilled:${t.scope}`;
      if (t.done && this.d.store?.meta(mark)) continue;
      await this.enqueue(`backfilling ${t.scope}`, async () => {
        // 读到了、也写进去了才记成回填过（写失败的下次还要再读）；读不到、写不进的范围下次读到时，起点以前的照样标成历史。
        let ok = await this.reconcileNow(t.scope);
        if (t.featureId !== undefined) ok = this.backfillArchive(t.featureId) && ok;
        if (ok && t.done) this.write(`marking ${t.scope}`, (s) => s.setMeta(mark, String(this.d.now())));
      });
      await pause();
    }
  }

  /** ticket、epic、产品有变化时调：最多每 SCOPES_REFRESH_MS 重算一次范围目录。 */
  scopesSoon(): void {
    if (this.scopesTimer || !this.available) return;
    this.scopesTimer = setTimeout(() => {
      this.scopesTimer = null;
      void this.refreshScopes();
    }, SCOPES_REFRESH_MS);
  }

  /**
   * 重算范围目录（设计 §2.1）：每个 ticket 属于哪些产品（它的仓库 → slug → 规矩的产品，没归进产品的仓库自己算 repo:<slug>，
   * slug 还没读到的记 repo:?，读到了下次补上），epic 的产品是它的仓库和它下面各 ticket 的并集。源数据里没有了的范围从目录删掉。
   * 正在算的时候又来的请求，算完再来一遍。
   */
  refreshScopes(): Promise<void> {
    if (this.refreshing) {
      this.refreshAgain = true;
      return this.refreshing;
    }
    const run = async (): Promise<void> => {
      do {
        this.refreshAgain = false;
        await this.refreshScopesNow();
      } while (this.refreshAgain && this.available);
    };
    this.refreshing = run()
      .catch((e: unknown) => this.d.log("brain: refreshing scopes failed", e))
      .finally(() => (this.refreshing = null));
    return this.refreshing;
  }

  private async refreshScopesNow(): Promise<void> {
    if (!this.available) return;
    const tickets = this.d.tickets();
    const features = this.d.features();
    const slugs = new Map<string, string | null>();
    for (const path of new Set([...tickets.flatMap((t) => t.repos.map((r) => r.repoPath)), ...features.flatMap((f) => f.repos.map((r) => r.repoPath))])) {
      slugs.set(path, await this.d.slugOf(path));
    }
    const rows = new Map<string, BrainScopeRow>();
    const put = (r: BrainScopeRow) => rows.set(r.scope, r);
    put({ scope: GLOBAL_SCOPE, kind: "global", label: null, productIds: [], epicId: null, ticketStatus: null });
    for (const p of this.d.products()) put({ scope: `product:${p.id}`, kind: "product", label: p.name, productIds: [], epicId: null, ticketStatus: null });
    const productsOfPath = (path: string): string[] => {
      const slug = slugs.get(path) ?? null;
      if (slug === null) return ["repo:?"];
      const ps = this.d.productsOf(slug);
      if (ps.length > 0) return ps.map((p) => `product:${p.id}`);
      put({ scope: `repo:${slug}`, kind: "repo", label: slug, productIds: [], epicId: null, ticketStatus: null });
      return [`repo:${slug}`];
    };
    const epicProducts = new Map<number, Set<string>>();
    const addTo = (featureId: number, ids: string[]) => {
      const set = epicProducts.get(featureId) ?? new Set<string>();
      for (const id of ids) set.add(id);
      epicProducts.set(featureId, set);
    };
    for (const t of tickets) {
      const ids = [...new Set(t.repos.flatMap((r) => productsOfPath(r.repoPath)))];
      put({ scope: brainTicketScope(t.key), kind: "ticket", label: t.title ? `${t.key} ${t.title}` : t.key, productIds: ids, epicId: t.featureId, ticketStatus: effectiveStatus(t) });
      if (t.featureId !== null) addTo(t.featureId, ids);
    }
    for (const f of features) {
      addTo(f.id, f.repos.flatMap((r) => productsOfPath(r.repoPath)));
      put({ scope: brainEpicScope(f.id), kind: "epic", label: f.name, productIds: [...(epicProducts.get(f.id) ?? [])], epicId: f.id, ticketStatus: null });
    }
    this.write("writing scopes", (s) =>
      s.tx(() => {
        for (const r of rows.values()) s.upsertScope(r);
        s.dropScopes(s.scopeNames().filter((n) => !rows.has(n)));
      }),
    );
  }
}
