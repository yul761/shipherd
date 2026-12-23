import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MAIN_STRINGS } from "../strings";
import { tempDir } from "../test-utils";
import { BRAIN_MIGRATIONS, openBrainDb } from "./brain-db";
import type { Session } from "../../shared/types";
import { infoflowLookups, type InfoflowLookupDeps } from "../infoflow/wiring";
import { BrainDigest, brainDigestRef, DIGEST_MIN_INTERVAL_MS, digestRoles, roleOfSession, type BrainDigestMeta, type DigestRole } from "./brain-digest";
import { brainChanges, type BrainCaller } from "./brain-search";
import { BrainStore, type BrainKind, type BrainScopeRow, type NewBrainEntry } from "./brain-store";

const NOW = Date.parse("2026-11-28T12:00:00.000Z");
const MIN = 60_000;
const LEAD7: BrainCaller = { featureId: 7 };
const SHIPHERD: BrainCaller = { shipherd: true };

const row = (scope: string, kind: BrainScopeRow["kind"], label: string | null, productIds: string[] = [], epicId: number | null = null): BrainScopeRow => ({ scope, kind, label, productIds, epicId, ticketStatus: kind === "ticket" ? "active" : null });

/** Web（product:1）里的 epic:7 Auth → A-1；Mobile（product:2）里的 epic:8 Pay → B-1。总控：lead7 是 epic:7 的，ship 是全局的。 */
function world(o: { started?: boolean } = {}) {
  let t = NOW;
  const db = openBrainDb(":memory:");
  const store = new BrainStore(db, () => t);
  // 默认账本已经回填完（摘要已经开始）；started: false 是升级后第一次启动、回填还没跑完。
  if (o.started !== false) store.startDigests();
  for (const r of [
    row("global", "global", null),
    row("product:1", "product", "Web"),
    row("product:2", "product", "Mobile"),
    row("epic:7", "epic", "Auth", ["product:1"], 7),
    row("epic:8", "epic", "Pay", ["product:2"], 8),
    row("ticket:A-1", "ticket", "A-1 login", ["product:1"], 7),
    row("ticket:B-1", "ticket", "B-1 checkout", ["product:2"], 8),
  ]) store.upsertScope(r);
  let n = 0;
  const add = (scope: string, kind: BrainKind, text: string, o: Partial<NewBrainEntry> = {}) => {
    t += MIN;
    return store.record({ scope, kind, text, speaker: "agent", sourceSession: "s-a1", origin: "brain", originRef: `r${++n}`, saidAt: t, ...o }).entry.id;
  };
  let roles: DigestRole[] = [
    { role: "epic:7", caller: LEAD7, to: "lead7", featureId: 7, since: NOW - 60 * MIN },
    { role: "shipherd", caller: SHIPHERD, to: "ship", featureId: null, since: NOW - 60 * MIN },
  ];
  const roleOf = new Map([["lead7", "epic:7"], ["lead7-old", "epic:7"], ["ship", "shipherd"]]);
  const box = new Map<string, { to: string; body: string; meta: BrainDigestMeta }>();
  let queuedReads = 0;
  const digest = new BrainDigest({
    store,
    roles: () => roles,
    roleOf: (s) => roleOf.get(s) ?? null,
    send: (m) => box.set(m.ref, { to: m.to, body: m.body, meta: m.meta }),
    withdraw: (ref) => box.delete(ref),
    queued: () => (queuedReads++, [...box].map(([ref, m]) => ({ ref, to: m.to, body: m.body, meta: m.meta }))),
    strings: () => MAIN_STRINGS.zh.brainDigest,
    en: () => false,
    now: () => t,
    log: () => {},
  });
  const body = (role: string) => box.get(brainDigestRef(role))?.body ?? null;
  /** hook 把排着的那份送进去了：信箱删掉它、回调送达。 */
  /** 送到以后过一阵（默认过了两份之间的最短间隔）。 */
  const deliver = (role: string, wait = DIGEST_MIN_INTERVAL_MS) => {
    const m = box.get(brainDigestRef(role));
    if (!m) throw new Error(`nothing queued for ${role}`);
    box.delete(brainDigestRef(role));
    digest.delivered(m.meta);
    t += wait;
    return m;
  };
  return { db, store, digest, add, box, body, deliver, tick: (ms: number) => (t += ms), now: () => t, setRoles: (r: DigestRole[]) => (roles = r), queuedReads: () => queuedReads };
}

afterEach(() => vi.useRealTimers());

describe("brain.db version 3", () => {
  it("numbers the entries already there, starts digests from the upgrade, and numbers every later change after them", () => {
    const file = join(tempDir(), "brain.db");
    const old = openBrainDb(file, BRAIN_MIGRATIONS.slice(0, 2));
    for (const [i, ref] of ["a", "b"].entries()) {
      old.prepare(
        `INSERT INTO entries (scope, kind, text, speaker, origin, origin_ref, said_at, stored_at, status, changed_at) VALUES ('global', 'note', ?, 'agent', 'brain', ?, 1, ?, 'active', ?)`,
      ).run(ref, ref, 100 + i, 100 + i);
    }
    // 第 2 步时就撤回过的：changed_at 是 hook 的时间，比记下的还早。
    old.exec(`UPDATE entries SET status = 'retracted', changed_at = 50 WHERE origin_ref = 'b'`);
    old.close();

    const db = openBrainDb(file);
    expect(db.prepare(`SELECT origin_ref, seq, seq_at FROM entries ORDER BY id`).all().map((r) => ({ ...r }))).toEqual([
      { origin_ref: "a", seq: 1, seq_at: 100 },
      { origin_ref: "b", seq: 2, seq_at: 101 },
    ]);
    const store = new BrainStore(db, () => 200);
    expect(store.meta("digest_from")).toBe("2");
    // 一个总控在升级以前很久就建了：也只从升级那一刻开始收。
    expect(store.baselineSeq(0)).toBe(2);
    const c = store.record({ scope: "global", kind: "note", text: "c", speaker: "agent", origin: "brain", originRef: "c", saidAt: 200 }).entry;
    expect(c.seq).toBe(3);
    store.retract(1, "undo");
    expect(store.get(1)?.seq).toBe(4);
    db.close();
  });
});

describe("brain.db version 4", () => {
  it("adds history marks without marking anything already there", () => {
    const file = join(tempDir(), "brain.db");
    const old = openBrainDb(file, BRAIN_MIGRATIONS.slice(0, 3));
    old.prepare(
      `INSERT INTO entries (scope, kind, text, speaker, origin, origin_ref, said_at, stored_at, status, changed_at, seq, seq_at) VALUES ('global', 'note', 'a', 'agent', 'statecore', 'a', 1, 1, 'active', 1, 1, 1)`,
    ).run();
    old.close();
    const db = openBrainDb(file);
    expect((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version).toBe(BRAIN_MIGRATIONS.length);
    expect(new BrainStore(db, () => 2).get(1)).toMatchObject({ seq: 1, history: false });
    db.close();
  });
});

describe("digests after an upgrade", () => {
  /** 升级前就有的笔记：回填进账本（来源是 StateCore，没有 session），seq_at 是回填那一刻。marked：修复版回填时标成了历史。 */
  const history = (w: ReturnType<typeof world>, n: number, marked: boolean) => {
    for (let i = 0; i < n; i++) w.add("epic:7", "decision", `22 天前的决定 ${i}`, { origin: "statecore", sourceSession: null, history: marked });
  };

  it("skips the history the backfill reads but sends what was written meanwhile, to coordinators that existed long before", () => {
    const w = world();
    // 起点在回填开始以前（账本是新建的，是 0）；回填在后台把历史写进来，中间有 session 新记了一条；总控早就建好了（since 是一小时前）。
    expect(w.store.meta("digest_from")).toBe("0");
    history(w, 5, true);
    w.add("ticket:A-1", "decision", "回填时新定的");
    history(w, 3, true);
    w.digest.refresh();
    expect(w.body("epic:7")).toContain("【大脑 · 1 条变化】");
    expect(w.body("epic:7")).toContain("回填时新定的");
    expect(w.body("epic:7")).not.toContain("22 天前");
    // 历史之后又被新的说法取代：不再是历史，总控照常知道（它从 StateCore 记忆里读得到那条旧的）。
    const id = w.store.active("epic:7").find((e) => e.text === "22 天前的决定 0")?.id ?? 0;
    const by = w.add("epic:7", "decision", "新的说法");
    w.store.supersede(id, by, "statecore_revision");
    expect(w.store.get(id)?.history).toBe(false);
    w.digest.refresh();
    expect(w.body("epic:7")).toContain("【大脑 · 3 条变化】");
    expect(w.body("epic:7")).toContain("新的说法");
    expect(w.body("epic:7")).toContain("22 天前的决定 0");
    // 回填读到的历史里本来就换过说法：这次取代也是历史，不推。
    const [a, b] = w.store.active("epic:7").filter((e) => e.history);
    w.store.supersede(b.id, a.id, "statecore_revision", { history: true });
    w.digest.refresh();
    expect(w.body("epic:7")).toContain("【大脑 · 3 条变化】");
  });

  it("sends a note first read in as history once a session's remember claims it, though the coordinator's cursor is already past it", () => {
    const w = world();
    const id = w.add("epic:7", "decision", "并行记的第二条", { origin: "statecore", sourceSession: null, history: true });
    w.digest.refresh();
    // 没什么要说的：游标直接越过了这条。
    expect(w.body("epic:7")).toBeNull();
    const seq = w.store.get(id)?.seq ?? 0;
    expect(w.store.cursor("epic:7")?.seq).toBe(seq);
    expect(w.store.claimSource(id, { sourceSession: "s-a1", sourceTicket: "A-1", sourceEpic: 7, saidAt: w.now() })).toBe(true);
    expect(w.store.get(id)).toMatchObject({ history: false, sourceSession: "s-a1" });
    expect(w.store.get(id)?.seq).toBeGreaterThan(seq);
    w.digest.refresh();
    expect(w.body("epic:7")).toContain("并行记的第二条");
  });

  it("moves a 4.4.0 cursor still at the empty-ledger floor to the end and withdraws its queued history page at start, but keeps a cursor that has moved", () => {
    const w = world({ started: false });
    // 4.4.0 回填进来的历史没有标记。
    history(w, 6, false);
    // 4.4.0 的样子：两个总控的游标都建在 0；epic:7 的送出过几页、推到了 4，shipherd 的从没送出过，排着一页历史。
    w.store.ensureCursor("epic:7", { seq: 0, seenAt: w.now() });
    w.store.ensureCursor("shipherd", { seq: 0, seenAt: w.now() });
    w.store.advanceCursor("epic:7", { seq: 4, seenAt: w.now() });
    w.box.set(brainDigestRef("shipherd"), { to: "ship", body: "【大脑 · 6 条变化】历史", meta: { role: "shipherd", upTo: 6, seenAt: w.now(), wake: false } });
    // 修复版启动：起点定下、游标挪好，排着的历史页当场撤掉（不等定时器，hook 来不及把它送出去）。
    vi.useFakeTimers();
    w.digest.start();
    w.digest.stop();
    expect(w.store.digestsStarted()).toBe(true);
    expect(w.store.cursor("shipherd")?.seq).toBe(6);
    expect(w.store.cursor("epic:7")?.seq).toBe(4);
    expect(w.body("shipherd")).toBeNull();
    // epic:7 已经送到 4：5、6 是它还没看过的，照常推。
    expect(w.body("epic:7")).toContain("【大脑 · 2 条变化】");
    // 只定一次：之后的启动不再挪。
    expect(w.store.startDigests()).toBe(false);
  });

  it("drops an entry from the queued digest once it turns out the coordinator wrote it itself", () => {
    const w = world();
    // 对账先读到了 StateCore 里的这条（还不知道是谁写的），总控的 remember hook 后到。
    const id = w.add("epic:7", "decision", "总控自己刚记的", { origin: "statecore", sourceSession: null });
    w.digest.refresh();
    expect(w.body("epic:7")).toContain("总控自己刚记的");
    const seq = w.store.get(id)?.seq;
    expect(w.store.claimSource(id, { sourceSession: "lead7", sourceTicket: null, sourceEpic: 7, saidAt: w.now() })).toBe(true);
    w.digest.refresh();
    expect(w.body("epic:7")).toBeNull();
    // 不算一次新的变化：别的总控（全局）不会再看到它一遍。
    expect(w.store.get(id)).toMatchObject({ sourceSession: "lead7", seq });
    // 已经有来源的不改。
    expect(w.store.claimSource(id, { sourceSession: "other", sourceTicket: null, sourceEpic: 7, saidAt: w.now() })).toBe(false);
  });
});

describe("brainChanges", () => {
  it("lists a forget whose hook time is before the entry was stored, after the cursor and by when it happened", () => {
    const w = world();
    const id = w.add("ticket:A-1", "decision", "登录走 OAuth");
    const after = brainChanges(w.db, LEAD7, { since: w.now() - MIN }, { now: w.now(), en: false });
    expect(after.changes.map((c) => c.id)).toEqual([id]);
    w.tick(10 * MIN);
    // 模型的 forget 是在记下之前就发出的（hook 时间更早）。
    w.store.retract(id, "forget", w.now() - 60 * MIN);
    const next = brainChanges(w.db, LEAD7, { afterSeq: Number(after.nextCursor.slice(1)) }, { now: w.now(), en: false });
    expect(next.changes.map((c) => [c.id, c.status])).toEqual([[id, "retracted"]]);
    expect(next.changes[0].changedAt).toBe(new Date(w.now()).toISOString());
    expect(brainChanges(w.db, LEAD7, { since: w.now() - MIN }, { now: w.now(), en: false }).changes.map((c) => c.id)).toEqual([id]);
  });

  it("shows only what brain_search would show the caller, and pages through everything with nextCursor", () => {
    const w = world();
    const mine = [w.add("ticket:A-1", "note", "A-1 的笔记"), w.add("global", "convention", "用 pnpm")];
    w.add("ticket:B-1", "decision", "支付走 Stripe");
    for (let i = 0; i < 30; i++) mine.push(w.add("epic:7", "decision", `Auth 的长笔记 ${i} ${"很长的一段话".repeat(20)}`));
    const o = { now: w.now(), en: false };
    const seen: number[] = [];
    let since: string | undefined;
    for (let page = 0; page < 20; page++) {
      const r = brainChanges(w.db, LEAD7, since ? { afterSeq: Number(since.slice(1)), maxChars: 2000 } : { maxChars: 2000 }, o);
      seen.push(...r.changes.map((c) => c.id));
      if (!r.omitted) break;
      expect(r.omitted.why).toContain(r.nextCursor);
      since = r.nextCursor;
    }
    expect(seen).toEqual(mine);
    // 都看完了：游标在账本末尾，接着看什么都没有。
    const end = brainChanges(w.db, LEAD7, { afterSeq: Number(since?.slice(1) ?? 0) }, o);
    expect(brainChanges(w.db, LEAD7, { afterSeq: Number(end.nextCursor.slice(1)) }, o)).toMatchObject({ changes: [], omitted: null });
    // 不给 since：最近 24 小时。
    w.tick(25 * 60 * MIN);
    expect(brainChanges(w.db, LEAD7, {}, { now: w.now(), en: false }).changes).toEqual([]);
  });
});

describe("digestRoles", () => {
  const s = (id: string, o: Partial<Session> = {}): Session => ({
    id, ticketKey: null, cwd: "/", origin: "shipherd", gitBranch: null, firstPrompt: null, lastActivityAt: 0, waitingForInput: false, replacedBy: null,
    dismissed: false, createdAt: 100, repoId: null, coordinator: true, spawnedBy: null, featureId: 7, fixesSession: null, model: null, shipherd: false,
    lessonRunId: null, ...o,
  });
  /** 用信息流真正的收件人选法（infoflowLookups）：摘要和要点必须送到同一个总控。 */
  function roles(all: Session[], live: Set<string>) {
    const head = (id: string): Session | null => {
      let h = all.find((x) => x.id === id) ?? null;
      while (h?.replacedBy) h = all.find((x) => x.id === h?.replacedBy) ?? null;
      return h;
    };
    const coordinators = (f: number) => all.filter((x) => x.featureId === f && x.ticketKey === null && !x.shipherd);
    const ships = () => all.filter((x) => x.shipherd);
    const r = infoflowLookups({
      tickets: { get: () => null, listByFeature: () => [] },
      features: { get: () => null, list: () => [] },
      blocks: { list: () => [], get: () => null },
      sessions: { head, listByTicket: () => [], listByFeature: coordinators, listFeatureCoordinators: coordinators, listShipherd: ships, listByTickets: () => new Map() } as InfoflowLookupDeps["sessions"],
      live: (id) => live.has(id),
      closed: () => false,
    }).coordinators;
    const out = digestRoles({
      features: [7, 8, 9],
      coordinator: (f) => r.coordinator(f),
      shipherd: () => r.shipherd(),
      history: (role) => (role === "shipherd" ? ships() : coordinators(Number(role.slice(5)))),
    });
    return { out, flow: r };
  }

  it("addresses each role to the coordinator infoflow sends its points to: hibernated before a newer closed one, along the replacement chain, never a dismissed one", () => {
    // 最近活动的在前：gone 被用户关掉了；newer 关着；sleepy 休眠着（live）；old 换新成了 sleepy。
    const all = [
      s("gone", { dismissed: true, createdAt: 400 }), s("newer", { createdAt: 300 }), s("sleepy", { createdAt: 200 }), s("old", { replacedBy: "sleepy", createdAt: 50 }),
      s("gone8", { featureId: 8, dismissed: true }), s("ship", { shipherd: true, coordinator: false, featureId: null, createdAt: 5 }),
    ];
    const { out, flow } = roles(all, new Set(["sleepy"]));
    // epic 8 只有被用户关掉的：没有角色（排着的摘要会被撤回）；epic 9 没有总控。
    expect(out).toEqual([
      { role: "epic:7", caller: { featureId: 7 }, to: "sleepy", featureId: 7, since: 50 },
      { role: "shipherd", caller: { shipherd: true }, to: "ship", featureId: null, since: 5 },
    ]);
    expect(flow.coordinator(7)?.id).toBe("sleepy");
    // 都关着：和信息流一样排给最近的那个。
    const closed = roles(all, new Set());
    expect(closed.out[0].to).toBe("newer");
    expect(closed.flow.coordinator(7)?.id).toBe("newer");
    expect([roleOfSession(all[1]), roleOfSession(s("t", { ticketKey: "A-1", coordinator: false })), roleOfSession(all[5]), roleOfSession(null)]).toEqual(["epic:7", null, "shipherd", null]);
  });
});

describe("BrainDigest", () => {
  it("reads the queued digests once per refresh, however many roles there are, and still sees what it rewrote in the same pass (BTL-305)", () => {
    const w = world();
    w.setRoles([
      ...[7, 8, 9, 10, 11, 12].map((f) => ({ role: `epic:${f}`, caller: { featureId: f }, to: `lead${f}`, featureId: f, since: NOW - 60 * MIN })),
      { role: "shipherd", caller: SHIPHERD, to: "ship", featureId: null, since: NOW - 60 * MIN },
    ]);
    w.add("epic:7", "convention", "提交信息用中文");
    w.digest.refresh();
    expect(w.queuedReads()).toBe(1);
    const queued = [...w.box.keys()].sort();
    expect(queued).toContain(brainDigestRef("epic:7"));
    // 再算一遍：说的没变，不重写（按这一遍读到的那份比）。
    const before = new Map([...w.box].map(([k, v]) => [k, v.meta.seenAt]));
    w.tick(MIN);
    w.digest.refresh();
    expect(w.queuedReads()).toBe(2);
    expect(new Map([...w.box].map(([k, v]) => [k, v.meta.seenAt]))).toEqual(before);
  });

  it("gives an epic coordinator its epic and tickets, rewrites the queued one in place, and moves on only past what was delivered", () => {
    const w = world();
    const login = w.add("ticket:A-1", "decision", "登录接口返回 session cookie");
    w.add("global", "convention", "提交信息用中文");
    w.add("ticket:B-1", "decision", "支付走 Stripe");
    w.add("product:2", "constraint", "Mobile 最低 iOS 16");
    w.add("ticket:A-1", "note", "A-1 进度一半");
    w.digest.refresh();
    const lead = w.body("epic:7") ?? "";
    expect(lead).toContain("登录接口返回 session cookie");
    expect(lead).not.toContain("提交信息用中文");
    expect(lead).not.toContain("A-1 进度一半");
    expect(lead).not.toContain("Stripe");
    expect(lead).not.toContain("iOS 16");
    expect(lead).toContain(`#${login}`);
    // 全局总控：epic 和更大范围的；ticket 范围的不要。
    const ship = w.body("shipherd") ?? "";
    expect(ship).toContain("提交信息用中文");
    expect(ship).not.toContain("Stripe");
    expect(ship).toContain("iOS 16");
    expect(ship).not.toContain("A-1 进度一半");

    // 排着的时候又有变化：还是一条，原地改写成两条都有的。
    const first = w.box.get(brainDigestRef("epic:7"))?.meta as BrainDigestMeta;
    const later = w.add("epic:7", "decision", "Auth 先不做注册");
    // hook 在改写之前就把旧的那份送进去了：游标只推到旧那份算到的位置。
    w.box.set(brainDigestRef("epic:7"), { to: "lead7", body: lead, meta: first });
    w.deliver("epic:7");
    w.digest.refresh();
    expect(w.box.size).toBe(2);
    const again = w.body("epic:7") ?? "";
    expect(again).toContain("Auth 先不做注册");
    expect(again).not.toContain("session cookie");
    expect(again).toContain(`brain_changes({ since: "c${first.upTo}" })`);
    expect(w.store.cursor("epic:7")?.seq).toBe(first.upTo);

    w.deliver("epic:7");
    expect(w.store.cursor("epic:7")?.seq).toBeGreaterThanOrEqual(w.store.get(later)?.seq ?? Infinity);
    w.digest.refresh();
    expect(w.body("epic:7")).toBeNull();
  });

  it("leaves out its own, reports, archived notes, handoffs and what it never saw; and withdraws when nothing is left", () => {
    const w = world();
    w.add("epic:7", "decision", "总控自己定的", { sourceSession: "lead7-old" });
    w.add("ticket:A-1", "decision", "汇报：做完了", { origin: "report" });
    w.add("epic:7", "decision", "存档里的旧笔记", { origin: "archive" });
    w.add("ticket:A-1", "status", "交接一", { origin: "handoff" });
    const old = w.add("ticket:A-1", "decision", "接口版本号放在路径里");
    w.digest.refresh();
    expect(w.body("epic:7")).toContain("接口版本号放在路径里");
    for (const text of ["总控自己定的", "汇报：做完了", "存档里的旧笔记", "交接一"]) expect(w.body("epic:7")).not.toContain(text);
    // 全局总控照样看得到 epic 总控自己定的。
    expect(w.body("shipherd")).toContain("总控自己定的");
    w.deliver("epic:7");

    // 送到以后才记下、还没送就撤回了：总控没见过，不用告诉它撤回。
    const brief = w.add("ticket:A-1", "decision", "一闪而过的决定");
    w.store.retract(brief, "undo");
    const fix = w.add("ticket:A-1", "decision", "版本号改放在请求头里");
    w.store.supersede(old, fix, "revised");
    w.digest.refresh();
    const body = w.body("epic:7") ?? "";
    expect(body).not.toContain("一闪而过");
    expect(body).toContain(`更正：#${old}「接口版本号放在路径里」作废，以 #${fix} 为准`);

    // 这份送进去了；之后又记了一条，排着还没送就撤回了：总控没见过它，排着的那份撤掉，游标直接走到末尾。
    w.deliver("epic:7");
    const flash = w.add("ticket:A-1", "decision", "缓存只放内存");
    w.digest.refresh();
    expect(w.body("epic:7")).toContain("缓存只放内存");
    w.store.retract(flash, "undo");
    w.digest.refresh();
    expect(w.body("epic:7")).toBeNull();
    expect(w.store.cursor("epic:7")?.seq).toBe(w.store.maxSeq());
    // 送进去过的那条后来撤回：要告诉它。
    w.store.retract(fix, "undo");
    w.digest.refresh();
    expect(w.body("epic:7")).toContain(`撤回：#${fix}「版本号改放在请求头里」`);
  });

  it("does not rewrite the queued digest while what it says is unchanged, only refreshes its ages after a while", () => {
    const w = world();
    w.add("ticket:A-1", "decision", "接口用 snake_case");
    w.digest.refresh();
    const first = w.box.get(brainDigestRef("epic:7"));
    w.tick(5 * MIN);
    // 别的范围的变化（epic:7 看不到）、只是时间过去：都不重写，正在送的那份还对得上。
    w.add("ticket:B-1", "decision", "支付走 Stripe");
    w.digest.refresh();
    expect(w.box.get(brainDigestRef("epic:7"))).toBe(first);
    w.tick(30 * MIN);
    w.digest.refresh();
    expect(w.box.get(brainDigestRef("epic:7"))).not.toBe(first);
    expect(w.body("epic:7")).toContain("接口用 snake_case");
  });

  it("starts a new role when its first coordinator was created, without dropping what changed later in an older entry", () => {
    const w = world();
    const before = w.add("ticket:A-1", "decision", "建总控之前定的");
    w.add("ticket:A-1", "decision", "也是之前定的");
    w.tick(MIN);
    w.setRoles([{ role: "epic:7", caller: LEAD7, to: "lead7", featureId: 7, since: w.now() }]);
    w.tick(MIN);
    const after = w.add("ticket:A-1", "decision", "建了以后定的");
    w.store.supersede(before, after, "revised");
    w.digest.refresh();
    const body = w.body("epic:7") ?? "";
    expect(body).toContain("建了以后定的");
    expect(body).toContain(`更正：#${before}「建总控之前定的」作废`);
    expect(body).not.toContain("也是之前定的");
    // 起点当场记下：重启以后从同一个地方接着算。
    const cursor = w.store.cursor("epic:7");
    expect(cursor).not.toBeNull();
    w.digest.refresh();
    expect(w.store.cursor("epic:7")).toEqual(cursor);
  });

  it("wakes a closed coordinator only for a correction or an important point", () => {
    const w = world();
    const a = w.add("ticket:A-1", "decision", "普通的决定");
    w.digest.refresh();
    expect(w.box.get(brainDigestRef("epic:7"))?.meta.wake).toBe(false);
    w.add("ticket:A-1", "constraint", "生产库只读", { important: true });
    w.digest.refresh();
    expect(w.box.get(brainDigestRef("epic:7"))?.meta.wake).toBe(true);
    expect(w.body("epic:7")).toContain("[限制 · 重要] 生产库只读");
    w.deliver("epic:7");
    w.store.retract(a, "undo");
    w.digest.refresh();
    expect(w.box.get(brainDigestRef("epic:7"))?.meta.wake).toBe(true);
  });

  it("follows the coordinator that now holds the role, and withdraws the digest of a role that has none", () => {
    const w = world();
    w.add("ticket:A-1", "decision", "登录走 OAuth");
    w.digest.refresh();
    w.setRoles([{ role: "epic:7", caller: LEAD7, to: "lead7-new", featureId: 7, since: NOW }]);
    w.digest.refresh();
    expect(w.box.get(brainDigestRef("epic:7"))?.to).toBe("lead7-new");
    expect(w.body("shipherd")).toBeNull();
  });

  it("lists a few of many changes, clipped, and says how to read the rest", () => {
    const w = world();
    for (let i = 0; i < 80; i++) w.add("ticket:A-1", "decision", `第 ${i} 条决定：${"细节".repeat(200)}`);
    w.digest.refresh();
    const body = w.body("epic:7") ?? "";
    expect(body.length).toBeLessThanOrEqual(3500);
    expect(body.split("\n").filter((l) => l.startsWith("- "))).toHaveLength(8);
    expect(body).toContain("还有 72 条没列出来");
    expect(body).toContain("【大脑 · 80 条变化】");
  });

  it("keeps corrections and important points in a crowded digest, and wakes only for what it actually lists", () => {
    const w = world();
    const old = w.add("epic:7", "decision", "先做注册");
    w.digest.refresh();
    w.deliver("epic:7");
    // 一次取得完（不到 200 条），但正文放不下。
    for (let i = 0; i < 120; i++) w.add("ticket:A-1", "decision", `第 ${i} 条笔记：${"细节".repeat(100)}`);
    // 排在最后一组（全局）、最后记下的：以前会被前面的笔记挤掉，但照样叫醒总控。
    w.add("epic:7", "constraint", "生产库只读", { important: true });
    w.store.retract(old, "undo");
    w.digest.refresh();
    const m = w.box.get(brainDigestRef("epic:7"));
    const body = m?.body ?? "";
    expect(body.length).toBeLessThanOrEqual(3600);
    expect(body).toContain("生产库只读");
    expect(body).toContain("先做注册");
    expect(m?.meta.wake).toBe(true);
    // 列出来的加上没列的，正好是全部。
    const listed = body.split("\n").filter((l) => l.startsWith("- ")).length;
    expect(listed + Number(/还有 (\d+) 条没列出来/.exec(body)?.[1])).toBe(122);
    // 只有普通笔记：再多也不叫醒。
    const quiet = world();
    for (let i = 0; i < 120; i++) quiet.add("ticket:A-1", "decision", `第 ${i} 条笔记：${"细节".repeat(100)}`);
    quiet.digest.refresh();
    expect(quiet.box.get(brainDigestRef("epic:7"))?.meta.wake).toBe(false);
  });

  it("wakes for a correction or an important point that comes after more than one page of ordinary changes, without moving the cursor past the page", () => {
    const w = world();
    const old = w.add("epic:7", "decision", "先做注册");
    w.digest.refresh();
    w.deliver("epic:7");
    for (let i = 0; i < 205; i++) w.add("ticket:A-1", "decision", `普通决定 ${i}`);
    const late = w.add("epic:7", "constraint", "生产库只读", { important: true });
    w.store.retract(old, "undo");
    w.digest.refresh();
    const m = w.box.get(brainDigestRef("epic:7"));
    expect(m?.meta.wake).toBe(true);
    expect(m?.body).toContain("生产库只读");
    expect(m?.body).toContain("先做注册");
    // 游标只推到第一页的末尾：没列的普通决定下一份接着送。
    w.deliver("epic:7");
    expect(w.store.cursor("epic:7")?.seq).toBeLessThan(w.store.get(late)?.seq ?? 0);
    w.digest.refresh();
    expect(w.body("epic:7")).toContain("普通决定 204");
  });

  it("merges the changes of a short while into one refresh", () => {
    vi.useFakeTimers();
    const w = world();
    const refresh = vi.spyOn(w.digest, "refresh");
    w.store.onChange = () => w.digest.soon();
    w.add("ticket:A-1", "decision", "一");
    w.add("ticket:A-1", "decision", "二");
    vi.advanceTimersByTime(1999);
    expect(refresh).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(w.body("epic:7")).toContain("二");
  });
});

describe("BrainDigest upward only (BTL-316)", () => {
  const items = (body: string) => body.split("\n").filter((l) => l.startsWith("- ")).length;

  it("gives an epic coordinator only the decisions, conventions, constraints and state changes of its own epic and tickets", () => {
    const w = world();
    w.add("ticket:A-1", "decision", "登录接口返回 session cookie");
    w.add("ticket:A-1", "state_change", "A-1 的 PR 已经合了");
    w.add("ticket:A-1", "note", "A-1 进度一半");
    w.add("ticket:A-1", "fyi", "顺带一提测试机换了");
    w.add("global", "convention", "提交信息用中文");
    w.add("product:1", "constraint", "Web 要兼容 Safari");
    // 在自己的 ticket 里说的、记到了产品范围的：也是它管的 ticket 里出现的。
    w.add("product:1", "constraint", "登录页不能用第三方脚本", { sourceEpic: 7 });
    w.digest.refresh();
    const body = w.body("epic:7") ?? "";
    expect(items(body)).toBe(3);
    for (const t of ["session cookie", "PR 已经合了", "第三方脚本"]) expect(body).toContain(t);
  });

  it("gives the global coordinator only epic-level and wider changes, and extracted points only when important", () => {
    const w = world();
    w.add("ticket:A-1", "decision", "按钮改成蓝色");
    w.add("epic:7", "convention", "同步来的普通记忆", { origin: "statecore" });
    w.add("global", "convention", "提交信息用中文", { origin: "remember" });
    w.add("epic:7", "decision", "从对话抽出的小决定", { origin: "infoflow" });
    w.add("epic:7", "decision", "从对话抽出的大决定是砍掉注册", { origin: "infoflow", important: true });
    w.add("epic:7", "state_change", "Auth 这个 epic 暂停了", { origin: "infoflow" });
    w.add("epic:8", "decision", "支付先只接一家渠道");
    w.digest.refresh();
    const body = w.body("shipherd") ?? "";
    expect(items(body)).toBe(3);
    for (const t of ["砍掉注册", "暂停了", "一家渠道"]) expect(body).toContain(t);
  });

  it("tells a coordinator the same thing once, however it is rephrased", () => {
    const w = world();
    w.add("ticket:A-1", "decision", "BTL-310 这个 PR 不需要预审、也不用交证据，两个平台 CI 全绿后向总控 report done。");
    w.add("ticket:A-1", "decision", "BTL-310 的 PR 不需要预审，也不用交证据；两个平台 CI 全绿后向 epic 总控 report done。");
    w.add("epic:7", "decision", "BTL-310 的修复 PR 不需要交性能证据、不等预审；两个平台 CI 全绿后 report done。");
    w.digest.refresh();
    expect(items(w.body("epic:7") ?? "")).toBe(1);
    w.deliver("epic:7");
    w.tick(20 * MIN);
    w.add("ticket:A-1", "decision", "BTL-310 这个 PR 不需要预审，也不用交证据，两个平台 CI 全绿后向总控 report done");
    w.digest.refresh();
    expect(w.body("epic:7")).toBeNull();
    // 改了主意的不算同一件事。
    w.add("ticket:A-1", "decision", "BTL-310 这个 PR 需要预审、也要交证据，两个平台 CI 全绿后向总控 report done。");
    w.digest.refresh();
    expect(items(w.body("epic:7") ?? "")).toBe(1);
  });

  it("never sends a coordinator what it said or recorded itself, also when a ticket repeats it", () => {
    const w = world();
    w.add("epic:7", "decision", "登录统一走 OAuth，不再支持密码登录", { sourceSession: "lead7" });
    w.add("ticket:A-1", "decision", "登录统一走 OAuth，不再支持密码登录方式", { origin: "infoflow" });
    w.digest.refresh();
    expect(w.body("epic:7")).toBeNull();
    // 先从 ticket 抽到、总控随后自己也记了一遍：也不用告诉它。
    w.add("ticket:A-1", "decision", "会话有效期定为 30 天");
    w.add("epic:7", "decision", "会话有效期定为 30 天", { sourceSession: "lead7" });
    w.digest.refresh();
    expect(w.body("epic:7")).toBeNull();
  });

  it("caps how many changes one digest lists and how often a coordinator gets one", () => {
    const w = world();
    const texts = [
      "缓存只放内存", "列表一页五十个", "登录走 OAuth", "日志保留两周", "接口限流每秒十次", "失败重试三回", "请求超时设八秒", "文件统一 UTF-8",
      "时间按协调世界时存", "金额用分记账", "头像裁成正方形", "验证邮件当天过期",
    ];
    for (const t of texts) w.add("ticket:A-1", "decision", t);
    w.digest.refresh();
    const body = w.body("epic:7") ?? "";
    expect(items(body)).toBe(8);
    expect(body).toContain("【大脑 · 12 条变化】");
    expect(body).toMatch(/还有 4 条没列出来/);
    w.deliver("epic:7", 0);
    w.add("ticket:A-1", "constraint", "生产库只读", { important: true });
    w.tick(5 * MIN);
    w.digest.refresh();
    expect(w.body("epic:7")).toBeNull();
    w.tick(6 * MIN);
    w.digest.refresh();
    expect(w.body("epic:7")).toContain("生产库只读");
  });
});
