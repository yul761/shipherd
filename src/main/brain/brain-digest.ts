import type { BrainKind } from "../../shared/brain";
import { brainAge, brainChangeRows, brainCursor, type BrainCaller, type BrainChangeRow, type BrainDirectory } from "./brain-search";
import type { BrainStore } from "./brain-store";
import { perfParts, perfTick, type PerfParts } from "../diag/perf-stats";

/**
 * 给总控的合并摘要（BTL-280 第 3 步，设计 §2.4）。每个总控角色一条信箱消息（kind brain，ref brain:<角色>），排队期间有新变化就原地改写。
 * 内容是这个角色的游标之后、它能看的变化（可见范围和 brain_search 同一套），送到了（信箱的送达回调）才把游标推到这份摘要算到的位置。
 * 游标在 brain.db 里，重启后接着送；没有游标的角色从它第一个总控建起来的那一刻开始收（不早于摘要起点，见 BrainStore.startDigests）。
 * - epic 总控（epic:<id>）：这个 epic 和它的 ticket 的全部，加上它涉及的产品和全局的。
 * - 全局总控（shipherd）：所有范围的决定、约定、限制、状态变化（fyi、status、note 只进账本）。
 * 不推的：来源是这个角色自己的总控的；epic 存档回填的旧笔记；回填、对账读进来的、摘要起点以前就在 StateCore 里的历史（history）；汇报（信箱已经直接送给总控了，progress 本来就不送）；
 * infoflow 已经直接发给过这个角色的总控的要点（之后它被更正、撤回照样推）；状态被更新的状态取代（交接一份顶一份，不算更正）；
 * 还没送到就已经撤回、被取代的（总控没见过）。
 */

export const BRAIN_DIGEST_PREFIX = "brain";
export const brainDigestRef = (role: string): string => `${BRAIN_DIGEST_PREFIX}:${role}`;
/** 全局总控收的种类。 */
export const GLOBAL_DIGEST_KINDS: readonly BrainKind[] = ["decision", "convention", "constraint", "state_change"];
/** 有变化以后等这么久再算（这段时间里的变化合成一份）。 */
export const DIGEST_DELAY_MS = 2000;
/** 没有变化也每隔这么久对一遍角色（新开、关掉、换了总控）。 */
export const DIGEST_ROLES_MS = 60_000;
/** 一份摘要最多这么多字；超了只列每条的开头，再超就列前面的几条，其余给条数和 brain_changes 的游标。 */
export const DIGEST_MAX_CHARS = 3500;
/** 要说的没变时，排着的那份最多隔这么久才重写一次（只为更新「几分钟前」）。 */
export const DIGEST_STALE_MS = 30 * 60_000;
const FULL_TEXT = 300;
const TITLE_TEXT = 60;

export interface DigestRole {
  /** epic:<id> 或 shipherd。 */
  role: string;
  caller: BrainCaller;
  /** 现在担着这个角色的总控（head）：和信息流给总控发要点同一个选法（开着或休眠的优先，都没有就是最近的那个）。 */
  to: string;
  featureId: number | null;
  /** 这个角色第一个总控建起来的时间：还没有游标时从这一刻开始收。 */
  since: number;
}

export interface BrainDigestMeta {
  role: string;
  /** 这份摘要算到了哪个序号：送到了游标推到这里。 */
  upTo: number;
  /** 算这份摘要的时间：之后才记下、送到前就撤回的，总控没见过。 */
  seenAt: number;
  /** 有更正或重要的：关着的总控也叫醒（wakesTarget）。 */
  wake: boolean;
  /** 这份说了哪些变化（序号）：一样就不重写（正文里的「几分钟前」每次都不同，不能拿正文比）。 */
  sig?: string;
}

export interface DigestStrings {
  head: (n: number, earliest: string) => string;
  titlesOnly: string;
  more: (n: number) => string;
  tail: (cursor: string) => string;
  entry: (kind: string, text: string, meta: string) => string;
  superseded: (id: number, text: string, by: number | null) => string;
  retracted: (id: number, text: string) => string;
  important: string;
  group: { epic: (label: string) => string; ticket: (label: string) => string; product: (label: string) => string; global: string };
  kinds: Record<BrainKind, string>;
}

export interface BrainDigestDeps {
  store: BrainStore | null;
  roles(): DigestRole[];
  /** 这个 session 担着的总控角色（epic:<id>、shipherd）；不是总控为 null。 */
  roleOf(sessionId: string): string | null;
  send(m: { to: string; featureId: number | null; body: string; ref: string; meta: BrainDigestMeta }): void;
  withdraw(ref: string): void;
  /** 这条（按来源）已经直接发给过哪些 session（infoflow 的要点发给过谁）。 */
  sentTo(origin: string, originRef: string): string[];
  /** 还在排队的 brain:* 消息。 */
  queued(): QueuedDigest[];
  strings(): DigestStrings;
  en(): boolean;
  now(): number;
  log(msg: string, err?: unknown): void;
  delayMs?: number;
}

/** 排着的一份摘要。 */
export interface QueuedDigest {
  ref: string;
  to: string;
  body: string;
  meta?: unknown;
}

/** 算角色要用的 session 字段。 */
export interface RoleSession {
  id: string;
  ticketKey: string | null;
  featureId: number | null;
  coordinator: boolean;
  shipherd: boolean;
  replacedBy: string | null;
  dismissed: boolean;
  createdAt: number;
}

/** 这个 session（head）担着的总控角色；不是总控为 null。和 digestRoles 同一个判断。 */
export function roleOfSession(h: RoleSession | null): string | null {
  if (!h || h.ticketKey !== null) return null;
  if (h.shipherd) return "shipherd";
  return h.coordinator && h.featureId !== null ? `epic:${h.featureId}` : null;
}

/**
 * 现在有哪些总控角色、各由谁担着：每个 epic、全局，信息流选得出总控收件人的才算。
 * 收件人直接用信息流的（infoflowLookups 的 recipients.coordinator / shipherd：沿替换链取 head、不要用户关掉（×）的，
 * 开着或休眠的优先，都没有就是最近的那个），摘要和要点总是送到同一个总控。since 是这个角色最早的总控建起来的时间。
 */
export function digestRoles(d: {
  features: readonly number[];
  /** 信息流给这个 epic 的总控发要点时选的收件人。 */
  coordinator(featureId: number): RoleSession | null;
  /** 信息流给全局总控发要点时选的收件人。 */
  shipherd(): RoleSession | null;
  /** 这个角色名下的全部 session（含被换掉的、关掉的）：只用来算 since。 */
  history(role: string): RoleSession[];
}): DigestRole[] {
  const out: DigestRole[] = [];
  const add = (role: string, caller: BrainCaller, featureId: number | null, to: RoleSession | null) => {
    if (!to || roleOfSession(to) !== role) return;
    out.push({ role, caller, to: to.id, featureId, since: Math.min(to.createdAt, ...d.history(role).map((x) => x.createdAt)) });
  };
  for (const f of d.features) add(`epic:${f}`, { featureId: f }, f, d.coordinator(f));
  add("shipherd", { shipherd: true }, null, d.shipherd());
  return out;
}

export function isDigestMeta(v: unknown): v is BrainDigestMeta {
  if (!v || typeof v !== "object") return false;
  const m = v as Partial<BrainDigestMeta>;
  return typeof m.role === "string" && Number.isSafeInteger(m.upTo) && typeof m.seenAt === "number" && typeof m.wake === "boolean";
}

export class BrainDigest {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private ticker: ReturnType<typeof setInterval> | null = null;
  private stopped = false;

  constructor(private readonly d: BrainDigestDeps) {}

  /** 账本有了变化：过一会儿（合并这段时间里的）重算。 */
  soon(): void {
    if (this.timer || this.stopped || !this.d.store) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      perfTick("tick.brainDigest", () => this.refresh());
    }, this.d.delayMs ?? DIGEST_DELAY_MS);
  }

  /** 启动时算一遍（上次退出前还没送的接着送），之后定时对一遍角色。 */
  start(): void {
    if (this.stopped || !this.d.store || this.ticker) return;
    // 当场算一遍，不等定时器：升级上来时 4.4.0 排下的、从历史算出来的摘要，起点挪过以后马上撤掉或改写，不给 hook 送出去的机会。
    this.refresh();
    this.soon();
    this.ticker = setInterval(() => this.soon(), DIGEST_ROLES_MS);
    this.ticker.unref?.();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.ticker) clearInterval(this.ticker);
    this.timer = null;
    this.ticker = null;
  }

  /** 重算每个角色的摘要。先撤回已经没有总控的角色还排着的那条，再逐个角色算。 */
  refresh(): void {
    const s = this.d.store;
    if (!s || this.stopped) return;
    try {
      // 起点在启动时就定下了（index.ts 打开账本以后）；没定的（测试、打开时出错）在这里定。
      if (!s.digestsStarted()) s.startDigests();
      // 每一步各记一次时间（BTL-305：Windows 上一次最多 1.7 秒，要看得出花在哪）。
      const p = perfParts("tick.brainDigest");
      try {
        const roles = p.run("roles", () => this.d.roles());
        const live = new Set(roles.map((r) => brainDigestRef(r.role)));
        // 排着的摘要这一遍只读一次（BTL-305：原来每个角色再读一遍，而读一次要把全部排着的消息过一遍）。
        // 这一遍里自己 send、withdraw 的跟着改这一份；别处不会在这一段同步代码中间改 brain:* 的消息。
        const queued = new Map(p.run("queued", () => this.d.queued()).map((q) => [q.ref, q] as const));
        for (const ref of [...queued.keys()]) {
          if (live.has(ref)) continue;
          this.d.withdraw(ref);
          queued.delete(ref);
        }
        for (const r of roles) {
          try {
            this.refreshRole(s, r, queued, p);
          } catch (e) {
            this.d.log(`brain: digest for ${r.role} failed`, e);
          }
        }
      } finally {
        p.done();
      }
    } catch (e) {
      this.d.log("brain: digest refresh failed", e);
    }
  }

  /** 信箱送到了一份摘要（hook 或直接输入）：游标推到它算到的位置，再看有没有之后的变化。 */
  delivered(meta: unknown): void {
    const s = this.d.store;
    if (!s || !isDigestMeta(meta)) return;
    try {
      s.advanceCursor(meta.role, { seq: meta.upTo, seenAt: meta.seenAt });
    } catch (e) {
      this.d.log(`brain: advancing the digest cursor of ${meta.role} failed`, e);
    }
    this.soon();
  }

  private refreshRole(s: BrainStore, r: DigestRole, queued: Map<string, QueuedDigest>, p: PerfParts): void {
    const now = this.d.now();
    const en = this.d.en();
    const ref = brainDigestRef(r.role);
    const cursor = s.cursor(r.role) ?? s.ensureCursor(r.role, { seq: s.baselineSeq(r.since), seenAt: now });
    const kinds = r.role === "shipherd" ? GLOBAL_DIGEST_KINDS : undefined;
    const filter = { kinds, excludeOrigins: ["archive", "report"] as const, excludeHistory: true };
    const { rows, more, top, ahead } = p.run("ledger", () => s.read((db) => {
      const page = brainChangeRows(db, r.caller, { afterSeq: cursor.seq, ...filter }, { now, en });
      // 一页装不下：后面的更正、撤回、重要的也先拿来（不然攒了 200 条普通变化，之后的更正永远叫不醒总控）。
      // 游标照样只推到这一页的末尾，它们下一份还会再出现一次。
      const last = page.rows.at(-1)?.row.seq;
      const later = page.more && last !== undefined ? brainChangeRows(db, r.caller, { afterSeq: last, ...filter, urgent: true }, { now, en }).rows.filter((x) => x.row.seq <= page.top) : [];
      return { ...page, ahead: later };
    }));
    // 后面还有没取的：只算到取到的最后一条；否则到查的那一刻账本的末尾（这个角色看不到的变化不用再看）。
    const upTo = more && rows.length > 0 ? rows[rows.length - 1].row.seq : Math.max(top, cursor.seq);
    const mine = (session: string | null) => session !== null && this.d.roleOf(session) === r.role;
    const shown = p.run("filter", () => [...rows, ...ahead].filter((x) => {
      if (mine(x.row.sourceSession)) return false;
      const direct = this.d.sentTo(x.row.origin, x.row.originRef).some(mine);
      if (x.change.status === "active") return !direct;
      // 作废的：总控见过（信息流直接送到过它，或者记下时已经在送到的摘要里）才说。
      return x.change.kind !== "status" && (direct || x.row.storedAt <= cursor.seenAt);
    }));
    if (shown.length === 0) {
      // 没有要说的（都是自己记的、或者还没见过就撤回了）：排着的旧摘要撤掉，游标直接往前走。
      queued.delete(ref);
      this.d.withdraw(ref);
      if (upTo > cursor.seq) s.advanceCursor(r.role, { seq: upTo, seenAt: cursor.seenAt });
      return;
    }
    // 说的变化、收件人、语言都没变：不重写（重写会让正在送的那份对不上、送不算数，还会再叫醒一次）；只是隔久了才更新时间。
    const sig = `${en ? "en" : "zh"}|${more ? 1 : 0}|${shown.map((x) => x.row.seq).join(",")}`;
    const old = queued.get(ref);
    const was = old && isDigestMeta(old.meta) ? old.meta : null;
    if (old && was && was.sig === sig && old.to === r.to && now - was.seenAt < DIGEST_STALE_MS) return;
    // 叫醒只看真正写进正文的（超长时裁掉的不算）；渲染时更正、撤回、重要的先占位置，不会被普通笔记挤掉。
    const { body, wake } = p.run("render", () => this.render(s.directory(), shown, more, brainCursor(cursor.seq), now, en));
    const meta: BrainDigestMeta = { role: r.role, upTo, seenAt: now, wake, sig };
    this.d.send({ to: r.to, featureId: r.featureId, body, ref, meta });
    queued.set(ref, { ref, to: r.to, body, meta });
  }

  private render(dir: BrainDirectory, shown: BrainChangeRow[], more: boolean, from: string, now: number, en: boolean): { body: string; wake: boolean } {
    const t = this.d.strings();
    const groupOf = (scope: string): { key: string; title: string; order: number } => {
      const row = dir.get(scope);
      if (scope === "global") return { key: "global", title: t.group.global, order: 3 };
      if (scope.startsWith("product:") || scope.startsWith("repo:")) return { key: scope, title: t.group.product(row?.label ?? scope), order: 2 };
      const epicId = scope.startsWith("epic:") ? Number(scope.slice(5)) : (row?.epicId ?? null);
      if (epicId !== null) {
        const e = `epic:${epicId}`;
        return { key: e, title: t.group.epic(dir.get(e)?.label ?? e), order: 1 };
      }
      return { key: scope, title: t.group.ticket(row?.label ?? scope.slice("ticket:".length)), order: 1 };
    };
    const clip = (text: string, max: number) => {
      const one = text.replace(/\s+/g, " ").trim();
      return one.length > max ? `${one.slice(0, max)}…` : one;
    };
    const line = (x: BrainChangeRow, max: number): string => {
      const c = x.change;
      if (c.status === "superseded") return `- ${t.superseded(c.id, clip(c.text, max), c.supersededBy?.id ?? null)}`;
      if (c.status === "retracted") return `- ${t.retracted(c.id, clip(c.text, max))}`;
      const where = c.scope.id.startsWith("ticket:") ? `${c.scope.id.slice("ticket:".length)} · ` : "";
      return `- ${t.entry(`${t.kinds[c.kind] ?? c.kind}${c.important ? ` · ${t.important}` : ""}`, clip(c.text, max), `${where}${c.age} · #${c.id}`)}`;
    };
    const urgent = (x: BrainChangeRow) => x.change.status !== "active" || x.change.important === true;
    const groups = new Map<string, { title: string; order: number; items: BrainChangeRow[] }>();
    for (const x of shown) {
      const g = groupOf(x.change.scope.id);
      const had = groups.get(g.key) ?? { title: g.title, order: g.order, items: [] };
      had.items.push(x);
      groups.set(g.key, had);
    }
    const ordered = [...groups.values()].sort((a, b) => a.order - b.order);
    const groupOfRow = new Map(ordered.flatMap((g) => g.items.map((x) => [x, g] as const)));
    const earliest = Math.min(...shown.map((x) => Date.parse(x.change.changedAt)));
    const head = t.head(shown.length, brainAge(earliest, now, en));
    const build = (max: number, budget: number | null): { text: string; kept: Set<BrainChangeRow> } => {
      // 先定哪些放得下：更正、撤回、重要的先占（不管在哪一组），再按分组顺序放普通的；放不下一条就停。
      const kept = new Set<BrainChangeRow>();
      const titled = new Set<object>();
      let size = head.length;
      const queue = [...ordered.flatMap((g) => g.items.filter(urgent)), ...ordered.flatMap((g) => g.items.filter((x) => !urgent(x)))];
      for (const x of queue) {
        const g = groupOfRow.get(x);
        const cost = line(x, max).length + 1 + (g && !titled.has(g) ? (g.title.length + 4) : 0);
        if (budget !== null && size + cost > budget) break;
        kept.add(x);
        if (g) titled.add(g);
        size += cost;
      }
      // 再按分组、原来的顺序写出来。
      const out = ordered.flatMap((g) => {
        const lines = g.items.filter((x) => kept.has(x)).map((x) => line(x, max));
        return lines.length > 0 ? [`${g.title}\n${lines.join("\n")}`] : [];
      });
      return { text: out.join("\n\n"), kept };
    };
    let list = build(FULL_TEXT, null);
    let titles = false;
    if (head.length + list.text.length > DIGEST_MAX_CHARS) {
      titles = true;
      list = build(TITLE_TEXT, DIGEST_MAX_CHARS - 300);
    }
    const left = shown.length - list.kept.size;
    const tail = [titles ? t.titlesOnly : "", left > 0 || more ? t.more(left) : "", t.tail(from)].filter(Boolean).join(" ");
    return { body: `${head}\n\n${list.text}\n\n${tail}`, wake: [...list.kept].some(urgent) };
  }
}
