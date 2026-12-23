import { statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { noteText, type MemoryItem } from "../../shared/memory";
import type { MemoryWrite } from "../../shared/memory-write";
import type { FlowItemRow } from "../db/infoflow-repo";
import { tempDir } from "../test-utils";
import { BRAIN_MIGRATIONS, BrainVersionError, openBrainDb, type BrainDb } from "./brain-db";
import { MAIN_STRINGS } from "../strings";
import { BrainDigest, brainDigestRef, type BrainDigestMeta } from "./brain-digest";
import { BrainService, type BrainServiceDeps } from "./brain-service";
import { BrainStore } from "./brain-store";

const TOKEN = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";

const note = (factKey: string, text: string, createdAt: string | null = "2026-11-01T00:00:00.000Z", group = "Notes"): MemoryItem => ({ factKey, factId: null, text, createdAt, group });

type Ticket = ReturnType<BrainServiceDeps["tickets"]>[number];
type Feature = ReturnType<BrainServiceDeps["features"]>[number];

function world(db: BrainDb = openBrainDb(":memory:")) {
  let t = 1_000;
  const facts = new Map<string, MemoryItem[]>();
  const reads: string[] = [];
  const sessions = new Map([
    ["s-ticket", { id: "s-ticket", ticketKey: "A-1", featureId: null }],
    ["s-lead", { id: "s-lead", ticketKey: null, featureId: 7 }],
  ]);
  const tickets: Ticket[] = [{ key: "A-1", title: "login", status: "active", statusManual: null, featureId: 7, archivedAt: null, repos: [{ repoPath: "/r/app" }] as Ticket["repos"] }];
  const features: Feature[] = [{ id: 7, name: "Auth", archivedAt: null, repos: [] }];
  const archive = new Map<number, { id: number; featureId: number; text: string; source: string; notedAt: number; archivedAt: number }[]>();
  const slugs = new Map<string, string | null>([["/r/app", "o/app"]]);
  const products = new Map<string, { id: number; name: string }[]>();
  const logs: string[] = [];
  const store = new BrainStore(db, () => t);
  const deps: BrainServiceDeps = {
    store,
    facts: (scope) => {
      reads.push(scope);
      return Promise.resolve(facts.get(scope) ?? []);
    },
    head: (id) => sessions.get(id) ?? null,
    ticketFeature: (key) => tickets.find((x) => x.key === key)?.featureId ?? null,
    tickets: () => tickets,
    features: () => features,
    archive: (id) => archive.get(id) ?? [],
    slugOf: (p) => Promise.resolve(slugs.get(p) ?? null),
    productsOf: (slug) => products.get(slug) ?? [],
    products: () => [...new Map([...products.values()].flat().map((p) => [p.id, p])).values()],
    now: () => t,
    log: (m) => logs.push(m),
    pause: () => Promise.resolve(),
  };
  const brain = new BrainService(deps);
  return { db, store, brain, deps, facts, reads, tickets, features, archive, slugs, products, logs, tick: (ms = 1) => (t += ms) };
}

const flowItem = (over: Partial<FlowItemRow> = {}): FlowItemRow =>
  ({
    id: 1, turnId: 1, idx: 0, sessionId: "s-ticket", rootSessionId: "s-ticket", featureId: 7, targetFeatures: [], text: "用 pnpm，不用 npm", kind: "convention",
    speaker: "user", quote: "", targets: [], importance: "normal", confidence: 0.9, scope: "ticket:A-1", memory: "written", note: "用 pnpm，不用 npm（用户说的）",
    dupOf: null, area: "ticket:A-1", routable: true, changeRaw: null, ...over,
  }) as FlowItemRow;

const MIN = 60_000;
/** 修复版第一次启动的时刻：StateCore 里 note() 默认的时间（11-01）在它之前。 */
const START = Date.parse("2026-11-29T00:00:00.000Z");

/** epic:7 的总控（s-lead，很早以前建的）收到的摘要。 */
function digestOf(w: ReturnType<typeof world>) {
  const box = new Map<string, { body: string; meta: BrainDigestMeta }>();
  const digest = new BrainDigest({
    store: w.store,
    roles: () => [{ role: "epic:7", caller: { featureId: 7 }, to: "s-lead", featureId: 7, since: 0 }],
    roleOf: (id) => (id === "s-lead" ? "epic:7" : null),
    send: (m) => box.set(m.ref, { body: m.body, meta: m.meta }),
    withdraw: (ref) => box.delete(ref),
    queued: () => [...box].map(([ref, m]) => ({ ref, to: "s-lead", body: m.body, meta: m.meta })),
    strings: () => MAIN_STRINGS.zh.brainDigest,
    en: () => false,
    now: () => w.tick(0),
    log: () => {},
  });
  return { digest, body: () => box.get(brainDigestRef("epic:7"))?.body ?? null };
}

const remember = (server: MemoryWrite["server"], author: string, text: string, superseded: string | null = null): Extract<MemoryWrite, { op: "remember" }> => ({ server, op: "remember", author, text, consolidate: false, superseded, at: 500 });

describe("brain.db", () => {
  it("is private to the user, reopens without re-migrating, and refuses a version from a newer build", () => {
    const file = join(tempDir(), "brain.db");
    const db = openBrainDb(file);
    new BrainStore(db, () => 1).record({ scope: "global", kind: "note", text: "x", speaker: "agent", origin: "statecore", originRef: "r", saidAt: 1 });
    db.close();
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    const again = openBrainDb(file);
    expect(new BrainStore(again, () => 1).count()).toBe(1);
    again.close();
    expect(() => openBrainDb(file, BRAIN_MIGRATIONS.slice(0, 0))).toThrow(BrainVersionError);
  });
});

describe("BrainStore", () => {
  it("records once per origin, never keeps a raw secret, and still matches the unmasked StateCore note", () => {
    const { store } = world();
    const raw = `部署用 ${TOKEN}`;
    const a = store.record({ scope: "global", kind: "note", text: raw, speaker: "agent", origin: "statecore", originRef: "global:k", saidAt: 1, note: raw });
    const b = store.record({ scope: "global", kind: "note", text: "别的", speaker: "agent", origin: "statecore", originRef: "global:k", saidAt: 2 });
    expect(a.created).toBe(true);
    expect(b).toEqual({ entry: a.entry, created: false });
    expect(a.entry.text).not.toContain(TOKEN);
    expect(store.activeNote("global", { note: raw })?.id).toBe(a.entry.id);
  });

  it("supersedes and retracts only an active entry", () => {
    const { store } = world();
    const mk = (ref: string) => store.record({ scope: "global", kind: "note", text: ref, speaker: "agent", origin: "statecore", originRef: ref, saidAt: 1 }).entry.id;
    const [a, b, c] = [mk("a"), mk("b"), mk("c")];
    expect(store.retract(a, "undo")).toBe(true);
    expect(store.supersede(a, b, "x")).toBe(false);
    expect(store.supersede(b, c, "x")).toBe(true);
    expect(store.retract(b, "undo")).toBe(false);
    expect(store.get(b)).toMatchObject({ status: "superseded", supersededBy: c });
    expect(store.active("global").map((e) => e.id)).toEqual([c]);
  });
});

describe("BrainService", () => {
  it("backfills every scope once; a restart adds nothing, and a note squeezed out of StateCore stays in the ledger", async () => {
    const w = world();
    w.facts.set("workspace", [note("w1", "全局：提交信息用中文")]);
    w.facts.set("feature:7", [note("f1", "epic：登录走 OAuth"), note("f2", "[followup:pr-12] 等 CI")]);
    w.facts.set("ticket:A-1", [note("t1", "ticket：先改表单"), note("t2", "进度", null, "Progress")]);
    w.archive.set(7, [{ id: 3, featureId: 7, text: "存档里的旧决定", source: "notes", notedAt: 50, archivedAt: 60 }, { id: 4, featureId: 7, text: "epic：登录走 OAuth", source: "notes", notedAt: 40, archivedAt: 60 }]);
    await w.brain.backfill();
    expect(w.store.active("global").map((e) => e.text)).toEqual(["全局：提交信息用中文"]);
    // followup 是待办状态、Progress 不是笔记位；存档里和 StateCore 同一句的不重记。
    expect(w.store.active("epic:7").map((e) => [e.text, e.origin]).sort()).toEqual([["epic：登录走 OAuth", "statecore"], ["存档里的旧决定", "archive"]]);
    expect(w.store.active("ticket:A-1").map((e) => e.text)).toEqual(["ticket：先改表单"]);
    expect(w.store.active("epic:7").find((e) => e.origin === "archive")?.saidAt).toBe(50);

    // 重启：同一个库，新的服务。笔记被 30 条上限挤掉了一条。
    w.facts.set("ticket:A-1", []);
    const restarted = new BrainService(w.deps);
    await restarted.backfill();
    expect(w.store.count()).toBe(4);
    expect(w.store.active("ticket:A-1").map((e) => e.text)).toEqual(["ticket：先改表单"]);
  });

  it("pushes what a session writes while the first backfill runs, but none of the history the backfill reads", async () => {
    const w = world();
    const lead = digestOf(w);
    w.tick(START - 1_000);
    // 修复版启动：起点定在回填开始以前。账本是空的（4.3.0 没有账本），StateCore 里早就有 22 天前的笔记。
    w.store.startDigests();
    w.facts.set("workspace", [note("w1", "全局：提交信息用中文")]);
    w.facts.set("feature:7", [note("f1", "22 天前的 epic 决定")]);
    w.facts.set("ticket:A-1", [note("a1", "以前定的：用 npm")]);
    // 回填排到一半（全局读完、歇一下的时候），ticket 的 session remember 了一条新的；它的对账也读到了这个 ticket 以前的笔记。
    let paused = 0;
    w.deps.pause = async () => {
      if (++paused !== 1) return;
      w.tick(MIN);
      w.facts.set("ticket:A-1", [note("a1", "以前定的：用 npm"), note("a2", "[decision:d1] 回填时新定的：用 pnpm", new Date(w.tick(0)).toISOString())]);
      void w.brain.memoryWrite({ ...remember("shipherd-memory", "s-ticket", "[decision:d1] 回填时新定的：用 pnpm"), at: w.tick(0) });
    };
    await new BrainService(w.deps).backfill();
    await w.brain.refreshScopes();
    expect(w.store.maxSeq()).toBe(4);
    lead.digest.refresh();
    expect(lead.body()).toContain("【大脑 · 1 条变化】");
    expect(lead.body()).toContain("回填时新定的：用 pnpm");
    // 下次启动读到的、关着 Shipherd 时新记的：照常推。
    w.tick(MIN);
    w.facts.set("feature:7", [note("f1", "22 天前的 epic 决定"), note("f2", "[decision:d2] 关着时记的", new Date(w.tick(0)).toISOString())]);
    await new BrainService(w.deps).backfill();
    lead.digest.refresh();
    expect(lead.body()).toContain("【大脑 · 2 条变化】");
    expect(lead.body()).toContain("关着时记的");
    expect(lead.body()).not.toMatch(/22 天前|以前定的|提交信息/);
  });

  it("marks a scope's history when a later backfill reads it, after the first one failed to read it or to write it", async () => {
    const w = world();
    const lead = digestOf(w);
    w.tick(START - 1_000);
    w.store.startDigests();
    w.tickets.push({ key: "OLD-1", title: "", status: "done", statusManual: null, featureId: 7, archivedAt: 5, repos: [] });
    w.facts.set("feature:7", [note("f1", "22 天前的 epic 决定")]);
    w.facts.set("ticket:OLD-1", [note("o1", "归档 ticket 的旧笔记")]);
    // 第一次：epic 读不到，归档 ticket 读到了、写账本时出错。
    const read = w.deps.facts;
    w.deps.facts = (scope) => (scope === "feature:7" ? Promise.reject(new Error("statecore down")) : read(scope));
    const tx = w.store.tx.bind(w.store);
    let failOnce = true;
    w.store.tx = <T>(fn: () => T): T => {
      if (failOnce && w.reads.at(-1) === "ticket:OLD-1") {
        failOnce = false;
        throw new Error("disk full");
      }
      return tx(fn);
    };
    await new BrainService(w.deps).backfill();
    expect(w.store.active("epic:7")).toHaveLength(0);
    expect(w.store.active("ticket:OLD-1")).toHaveLength(0);
    // 没写进去的归档 ticket 不记成回填过，下次还读。
    expect(w.store.meta("backfilled:ticket:OLD-1")).toBeNull();
    w.deps.facts = read;
    w.reads.length = 0;
    await new BrainService(w.deps).backfill();
    expect(w.reads).toContain("ticket:OLD-1");
    expect([...w.store.active("epic:7"), ...w.store.active("ticket:OLD-1")].map((e) => e.history)).toEqual([true, true]);
    await w.brain.refreshScopes();
    lead.digest.refresh();
    expect(lead.body()).toBeNull();
  });

  it("knows a note is the coordinator's own when it remembered two at once and the first reconcile already read both", async () => {
    const w = world();
    // 同一轮里并行的两次 remember：第一个 hook 对账读 StateCore 时，两条都已经在里面了。
    w.facts.set("feature:7", [note("f1", "epic：第一条"), note("f2", "epic：第二条")]);
    await Promise.all([
      w.brain.memoryWrite(remember("shipherd-feature", "s-lead", "epic：第一条")),
      w.brain.memoryWrite({ ...remember("shipherd-feature", "s-lead", "epic：第二条"), at: 501 }),
    ]);
    expect(w.store.active("epic:7").map((e) => [e.text, e.sourceSession, e.sourceEpic]).sort()).toEqual([
      ["epic：第一条", "s-lead", 7],
      ["epic：第二条", "s-lead", 7],
    ]);
    expect(w.store.activeNote("epic:7", { note: "epic：第二条" })?.saidAt).toBe(501);
  });

  it("reads an archived ticket or epic only until one backfill succeeds", async () => {
    const w = world();
    w.tickets.push({ key: "OLD-1", title: "", status: "done", statusManual: null, featureId: null, archivedAt: 5, repos: [] });
    w.facts.set("ticket:OLD-1", [note("o1", "旧的")]);
    await w.brain.backfill();
    w.reads.length = 0;
    await new BrainService(w.deps).backfill();
    expect(w.reads).not.toContain("ticket:OLD-1");
    expect(w.reads).toContain("ticket:A-1");
    expect(w.store.active("ticket:OLD-1")).toHaveLength(1);
  });

  it("follows a model's remember / forget in the scope its server writes to, with the revision StateCore reported", async () => {
    const w = world();
    w.facts.set("ticket:A-1", [note("k-old", "用 npm")]);
    await w.brain.memoryWrite(remember("shipherd-memory", "s-ticket", "用 npm"));
    w.tick();
    w.facts.set("ticket:A-1", [note("k-new", "用 pnpm")]);
    await w.brain.memoryWrite(remember("shipherd-memory", "s-ticket", "用 pnpm", "用 npm"));
    const [now] = w.store.active("ticket:A-1");
    expect(now).toMatchObject({ text: "用 pnpm", sourceSession: "s-ticket", sourceTicket: "A-1", sourceEpic: 7, saidAt: 500, factKey: "k-new" });
    expect(w.store.byOrigin("statecore", "ticket:A-1:k-old:2026-11-01T00:00:00.000Z")).toMatchObject({ status: "superseded", supersededBy: now.id });

    // 总控的 feature server 写进 epic，workspace 写进全局。
    w.facts.set("feature:7", [note("f1", "epic 约定")]);
    await w.brain.memoryWrite(remember("shipherd-feature", "s-lead", "epic 约定"));
    expect(w.store.active("epic:7").map((e) => e.sourceSession)).toEqual(["s-lead"]);
    await w.brain.memoryWrite({ server: "shipherd-feature", op: "forget", author: "s-lead", factKey: "f1", at: 9 });
    expect(w.store.active("epic:7")).toEqual([]);
    // forget 没成功、StateCore 里还是那条（没给时间）：对 scope 时不把撤回翻回来。
    w.facts.set("feature:7", [note("f1", "epic 约定", null)]);
    w.tick();
    w.brain.scopeWritten("feature:7");
    await w.brain.idle();
    expect(w.store.active("epic:7")).toEqual([]);
    // 忘掉以后模型又记了同一句（StateCore 没给时间）：又是有效的，再忘、再记也一样。
    await w.brain.memoryWrite({ ...remember("shipherd-feature", "s-lead", "epic 约定"), at: w.tick() });
    expect(w.store.active("epic:7").map((e) => e.text)).toEqual(["epic 约定"]);
    await w.brain.memoryWrite({ server: "shipherd-feature", op: "forget", author: "s-lead", factKey: "f1", at: 9 });
    w.tick();
    await w.brain.memoryWrite({ ...remember("shipherd-feature", "s-lead", "epic 约定"), at: w.tick() });
    expect(w.store.active("epic:7").map((e) => e.text)).toEqual(["epic 约定"]);
    // 长对话上下文、找不到 session 的：不记。
    await w.brain.memoryWrite({ ...remember("shipherd-workspace", "s-ticket", "很长的上下文"), consolidate: true });
    await w.brain.memoryWrite(remember("shipherd-workspace", "nobody", "x"));
    expect(w.reads).not.toContain("workspace");
  });

  it("merges a flow item with the StateCore note it wrote, whichever arrives first, and undo retracts it", async () => {
    const a = world();
    a.facts.set("ticket:A-1", [note("k1", flowItem().note!)]);
    a.brain.scopeWritten("ticket:A-1");
    await a.brain.idle();
    a.brain.flow(flowItem(), flowItem().note, 400);
    const [adopted] = a.store.active("ticket:A-1");
    expect(a.store.count()).toBe(1);
    expect(adopted).toMatchObject({ origin: "infoflow", originRef: "1", kind: "convention", speaker: "user", text: "用 pnpm，不用 npm", factKey: "k1", saidAt: 400 });

    const b = world();
    b.brain.flow(flowItem(), flowItem().note, 400);
    b.brain.flow(flowItem(), flowItem().note, 400);
    b.facts.set("ticket:A-1", [note("k1", flowItem().note!)]);
    b.brain.scopeWritten("ticket:A-1");
    await b.brain.idle();
    expect(b.store.active("ticket:A-1")).toEqual([expect.objectContaining({ origin: "infoflow", factKey: "k1" })]);
    b.brain.flowRetracted(flowItem());
    expect(b.store.count()).toBe(0);

    // 撞上了别的笔记、StateCore 里存的是带「 #2」区分后缀的那句：还是同一条。
    b.facts.set("ticket:A-1", [note("k3", "先跑 lint #2")]);
    b.brain.flow(flowItem({ id: 3, note: "先跑 lint" }), "先跑 lint", 420);
    b.brain.scopeWritten("ticket:A-1");
    await b.brain.idle();
    expect(b.store.active("ticket:A-1")).toEqual([expect.objectContaining({ originRef: "3", factKey: "k3" })]);

    // 对 scope 读 StateCore 还没返回时要点被撤销了：读到的是撤销前的结果，这条还是撤回的。
    const c = world();
    c.brain.flow(flowItem(), flowItem().note, 400);
    let release!: () => void;
    let reading!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const started = new Promise<void>((r) => (reading = r));
    const read = c.deps.facts;
    c.deps.facts = async () => {
      reading();
      await gate;
      return [note("k1", flowItem().note!, null)];
    };
    c.brain.scopeWritten("ticket:A-1");
    await started;
    c.brain.flowRetracted(flowItem());
    release();
    await c.brain.idle();
    c.deps.facts = read;
    expect(c.store.active("ticket:A-1")).toEqual([]);
    expect(c.store.byOrigin("infoflow", "1")).toMatchObject({ status: "retracted" });

    // 没写进记忆的要点（fyi、low）也记，范围按它比较去重的 area。
    b.brain.flow(flowItem({ id: 2, kind: "fyi", memory: "skipped", note: null, scope: null, area: "feature:7" }), null, 410);
    expect(b.store.active("epic:7")).toEqual([expect.objectContaining({ kind: "fyi", originRef: "2" })]);
  });

  it("dates a retraction when it happened, not when the queue got to it, and keeps an undo that came before any entry", async () => {
    const w = world();
    let release!: () => void;
    let reading!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const started = new Promise<void>((r) => (reading = r));
    const read = w.deps.facts;
    w.deps.facts = async (sc) => {
      if (sc !== "ticket:A-1") return read(sc);
      reading();
      await gate;
      return [note("k1", flowItem().note!, null)];
    };
    w.facts.set("feature:7", [note("f1", "epic 约定", null)]);
    await w.brain.memoryWrite({ ...remember("shipherd-feature", "s-lead", "epic 约定"), at: w.tick() });

    // 队列被一次对账占住：forget、又一次 remember 排在后面，执行时 remember 的 hook 时间已经比执行时刻早了。
    w.brain.scopeWritten("ticket:A-1");
    await started;
    void w.brain.memoryWrite({ server: "shipherd-feature", op: "forget", author: "s-lead", factKey: "f1", at: w.tick() });
    void w.brain.memoryWrite({ ...remember("shipherd-feature", "s-lead", "epic 约定"), at: w.tick() });
    // 等记忆时要点被撤销：账本里还没有这条要点、也没有对 scope 记进来的那句，StateCore 里却已经写进去了。
    w.brain.flowRetracted(flowItem());
    w.tick(100);
    release();
    await w.brain.idle();
    expect(w.store.active("epic:7").map((e) => e.text)).toEqual(["epic 约定"]);
    expect(w.store.active("ticket:A-1")).toEqual([]);
    w.brain.flow(flowItem(), flowItem().note, 400);
    expect(w.store.active("ticket:A-1")).toEqual([]);
  });

  it("chains revisions queued before one reconcile, and never revives a revised note from the epic archive", async () => {
    const w = world();
    w.facts.set("ticket:A-1", [note("a", "用 npm", null)]);
    await w.brain.memoryWrite({ ...remember("shipherd-memory", "s-ticket", "用 npm"), at: w.tick() });
    // A → B → C 连着排在一次挂起的对账后面，等轮到它们时 StateCore 里只剩 C。
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const read = w.deps.facts;
    w.deps.facts = async (sc) => {
      await gate;
      return read(sc);
    };
    w.brain.scopeWritten("ticket:A-1");
    void w.brain.memoryWrite({ ...remember("shipherd-memory", "s-ticket", "用 pnpm", "用 npm"), at: w.tick() });
    void w.brain.memoryWrite({ ...remember("shipherd-memory", "s-ticket", "用 bun", "用 pnpm"), at: w.tick() });
    w.facts.set("ticket:A-1", [note("c", "用 bun", null)]);
    release();
    await w.brain.idle();
    w.deps.facts = read;
    expect(w.store.active("ticket:A-1").map((e) => e.text)).toEqual(["用 bun"]);
    expect(w.store.activeNote("ticket:A-1", { note: "用 pnpm" })).toBeNull();

    // 存档里也有的那句被改写了：之后 epic 再同步，存档里的旧说法不会翻回有效。
    w.facts.set("feature:7", [note("e1", "登录走 OAuth", null)]);
    w.archive.set(7, [{ id: 9, featureId: 7, text: "登录走 OAuth", source: "notes", notedAt: 40, archivedAt: 60 }]);
    w.brain.scopeWritten("feature:7");
    await w.brain.idle();
    w.facts.set("feature:7", [note("e2", "登录走 SSO", null)]);
    await w.brain.memoryWrite({ ...remember("shipherd-feature", "s-lead", "登录走 SSO", "登录走 OAuth"), at: w.tick() });
    w.brain.scopeWritten("feature:7");
    await w.brain.idle();
    expect(w.store.active("epic:7").map((e) => e.text)).toEqual(["登录走 SSO"]);
  });

  it("keeps only the newest handoff of a scope active, even when an older one is replayed later", () => {
    const w = world();
    const h = (id: number, saidAt: number, origin: "handoff" | "report" = "handoff") =>
      w.brain.status({ scope: "ticket:A-1", origin, originRef: `ticket:${id}`, text: `交接 ${id}`, saidAt, sourceTicket: "A-1" });
    h(2, 200);
    h(1, 100);
    h(3, 300, "report");
    expect(w.store.active("ticket:A-1").map((e) => e.text)).toEqual(["交接 3", "交接 2"]);
    h(4, 400);
    expect(w.store.byOrigin("handoff", "ticket:2")).toMatchObject({ status: "superseded", supersedeReason: "newer_status" });
  });

  it("treats a rewritten Shipherd decision note as a revision of the old wording", async () => {
    const w = world();
    const v1 = noteText({ kind: "decision", id: "db", body: "用 sqlite" });
    const v2 = noteText({ kind: "decision", id: "db", body: "用 postgres" }, 2);
    w.facts.set("feature:7", [note("d1", v1)]);
    w.brain.scopeWritten("feature:7");
    await w.brain.idle();
    w.facts.set("feature:7", [note("d2", v2)]);
    w.brain.scopeWritten("feature:7");
    await w.brain.idle();
    const [now] = w.store.active("epic:7");
    expect(now).toMatchObject({ kind: "decision", text: v2 });
    expect(w.store.count("epic:7")).toBe(1);
  });

  it("files each ticket and epic under the products of its repos", async () => {
    const w = world();
    w.slugs.set("/r/lib", "o/lib");
    w.slugs.set("/r/new", null);
    w.products.set("o/app", [{ id: 1, name: "Web" }]);
    w.tickets[0].statusManual = "closed";
    w.tickets.push({ key: "B-1", title: "", status: "blocked", statusManual: null, featureId: 7, archivedAt: null, repos: [{ repoPath: "/r/app" }, { repoPath: "/r/lib" }] as Ticket["repos"] });
    w.features[0].repos = [{ repoPath: "/r/new" }] as Feature["repos"];
    await w.brain.refreshScopes();
    expect(w.store.scopeRow("ticket:B-1")).toMatchObject({ kind: "ticket", label: "B-1", productIds: ["product:1", "repo:o/lib"], epicId: 7, ticketStatus: "blocked" });
    // 手动关掉的 ticket：按实际状态（手动改的优先）记。
    expect(w.store.scopeRow("ticket:A-1")).toMatchObject({ ticketStatus: "closed" });
    expect(w.store.scopeRow("epic:7")?.productIds.sort()).toEqual(["product:1", "repo:?", "repo:o/lib"]);
    expect(w.store.scopeRow("product:1")).toMatchObject({ label: "Web" });
    expect(w.store.scopeRow("repo:o/lib")).toMatchObject({ kind: "repo" });

    w.tickets.splice(1, 1);
    w.slugs.set("/r/new", "o/new");
    await w.brain.refreshScopes();
    expect(w.store.scopeRow("ticket:B-1")).toBeNull();
    expect(w.store.scopeRow("repo:o/lib")).toBeNull();
    expect(w.store.scopeRow("epic:7")?.productIds.sort()).toEqual(["product:1", "repo:o/new"]);
  });

  it("does nothing, and throws nothing, without a ledger", async () => {
    const w = world();
    const brain = new BrainService({ ...w.deps, store: null });
    brain.flow(flowItem(), "x", 1);
    brain.status({ scope: "global", origin: "report", originRef: "1", text: "x", saidAt: 1 });
    brain.scopeWritten("workspace");
    await brain.memoryWrite(remember("shipherd-workspace", "s-ticket", "x"));
    await brain.backfill();
    await brain.refreshScopes();
    expect(w.reads).toEqual([]);
  });
});
