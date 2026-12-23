import { restates } from "./dedupe";
import { describe, expect, it } from "vitest";
import type { Session } from "../../shared/types";
import { BrainDigest, digestRoles, roleOfSession } from "../brain/brain-digest";
import { openBrainDb } from "../brain/brain-db";
import { brainSearch } from "../brain/brain-search";
import { BrainService } from "../brain/brain-service";
import { BrainStore } from "../brain/brain-store";
import { ConvRepo } from "../db/conv-repo";
import { InfoflowRepo } from "../db/infoflow-repo";
import { SessionMessagesRepo } from "../db/session-messages-repo";
import { MAIN_STRINGS } from "../strings";
import { memDb } from "../test-utils";
import type { ExtractedItem } from "./extract";
import { FLOW_SETTLE_MS, InfoflowService } from "./infoflow-service";

/** BTL-316：信息只往上走。真的账本、真的摘要、真的信箱表，只有模型是假的。 */

const sess = (id: string, o: Partial<Session> = {}): Session => ({
  id, ticketKey: null, cwd: "/", origin: "shipherd", gitBranch: null, firstPrompt: null, lastActivityAt: 0, waitingForInput: false, replacedBy: null,
  dismissed: false, createdAt: 0, repoId: null, coordinator: false, spawnedBy: null, featureId: null, fixesSession: null, model: null, shipherd: false,
  lessonRunId: null, ...o,
});

const item = (text: string): ExtractedItem => ({
  text, kind: "convention", speaker: "user", quote: text, targets: ["epic:4"], importance: "high", confidence: 0.95, change: null,
});

function world(leadSince = 0) {
  let now = 10_000_000;
  const db = memDb();
  const conv = new ConvRepo(db);
  const msgs = new SessionMessagesRepo(db);
  const ledger = openBrainDb(":memory:");
  const store = new BrainStore(ledger, () => now);
  store.startDigests();
  store.upsertScope({ scope: "epic:4", kind: "epic", label: "Checkout", productIds: [], epicId: 4, ticketStatus: null });
  for (const key of ["BTL-1", "BTL-2"]) store.upsertScope({ scope: `ticket:${key}`, kind: "ticket", label: key, productIds: [], epicId: 4, ticketStatus: "active" });
  const sessions = new Map<string, Session>([
    ["lead", sess("lead", { featureId: 4, coordinator: true, createdAt: leadSince })],
    ["a", sess("a", { ticketKey: "BTL-1" })],
    ["b", sess("b", { ticketKey: "BTL-2" })],
  ]);
  const featureOf = (k: string) => (k.startsWith("BTL-") ? 4 : null);
  const memory = new Map<string, string[]>();
  const brain = new BrainService({
    store, head: (id) => sessions.get(id) ?? null, ticketFeature: featureOf,
    facts: (scope) => Promise.resolve((memory.get(scope) ?? []).map((text, i) => ({ factKey: `${scope}#${i}`, factId: null, text, createdAt: null, group: "Notes" }))),
    tickets: () => [], features: () => [], archive: () => [], slugOf: () => Promise.resolve(null), productsOf: () => [], products: () => [], now: () => now, log: () => {},
  });
  const digest = new BrainDigest({
    store,
    roles: () => digestRoles({ features: [4], coordinator: () => sessions.get("lead")!, shipherd: () => null, history: () => [sessions.get("lead")!] }),
    roleOf: (id) => roleOfSession(sessions.get(id) ?? null),
    send: (m) => msgs.enqueue({ id: `d${now}-${m.to}`, kind: "brain", fromSession: null, toSession: m.to, featureId: m.featureId, body: m.body, ref: m.ref, meta: m.meta, queuedAt: now }),
    withdraw: (ref) => msgs.withdraw(ref),
    queued: () => msgs.queuedWithRefPrefix("brain:").flatMap((m) => (m.ref ? [{ ref: m.ref, to: m.toSession, body: m.body, meta: m.meta }] : [])),
    strings: () => MAIN_STRINGS.zh.brainDigest, en: () => false, now: () => now, log: () => {},
  });
  let next: ExtractedItem[] = [];
  const svc = new InfoflowService({
    brain, repo: new InfoflowRepo(db), conv, head: (id) => sessions.get(id) ?? null, enabled: () => true, autoApply: () => true,
    sourceOf: (s) => ({ ticketKey: s.ticketKey, featureId: s.featureId ?? (s.ticketKey ? featureOf(s.ticketKey) : null), shipherd: s.shipherd }),
    nameOf: (id) => id,
    context: () => ({ source: "x", epics: [], tickets: [], features: [] }),
    known: () => [],
    targets: { ticket: (k) => (featureOf(k) === null ? null : { key: k, featureId: 4 }), epic: (s) => (s === "4" ? 4 : null) },
    epicOfTicket: featureOf,
    extract: async () => ({ ok: true, items: next, dropped: 0 }),
    cwdOf: () => "/",
    paused: () => false,
    remember: async (scope, text) => {
      memory.set(scope, [...(memory.get(scope) ?? []), text]);
      return { result: "written", dupOf: null };
    },
    forget: async () => 0,
    world: { ticket: () => null, block: () => null, blockOrder: () => [] },
    act: {} as never,
    strings: () => MAIN_STRINGS.zh.infoflow, blockName: () => null, notify: () => {}, now: () => now, log: () => {},
  });
  /** session 说完一轮，模型抽出这些。 */
  const say = async (sessionId: string, items: ExtractedItem[]) => {
    next = items;
    now += 60_000;
    const endedAt = now - FLOW_SETTLE_MS - 1;
    const id = conv.openTurn({ rootSessionId: sessionId, sessionId, sourceKey: `k${now}`, forkId: null, kind: "user", at: endedAt - 10, asked: false });
    conv.addMessage({ turnId: id, rootSessionId: sessionId, sessionId, role: "user", text: `以后这个 epic 都这样做：${items[0].text}`, at: endedAt - 10, forkId: null, sourceKey: null });
    conv.addMessage({ turnId: id, rootSessionId: sessionId, sessionId, role: "assistant", text: "好的，记下了。", at: endedAt - 5, forkId: null, sourceKey: null });
    conv.touchTurn(id, { at: endedAt, endedAt });
    svc.poke();
    await svc.idle();
    await brain.idle();
    digest.refresh();
  };
  const inbox = (to: string) => db.prepare(`SELECT kind, body FROM session_messages WHERE to_session = ?`).all(to) as { kind: string; body: string }[];
  /** 账本里直接记一条（回填的历史用 history）。 */
  const record = (text: string, history: boolean) => {
    now += 60_000;
    store.record({ scope: "epic:4", kind: "convention", text, speaker: "user", sourceSession: "a", sourceEpic: 4, origin: "brain", originRef: `t${now}`, saidAt: now, history });
  };
  return { store, ledger, say, inbox, record, digest, at: () => now };
}

describe("restates (BTL-316)", () => {
  it.each([
    ["用 npm 管理依赖", "用 pnpm 管理依赖"],
    ["每周五发版", "每周四发版"],
    ["BTL-12 已合并", "BTL-12 已关闭"],
    ["界面文案默认用中文", "界面文案默认用英文"],
    ["缓存只放在内存里面", "缓存只放在磁盘里面"],
    ["The service uses PostgreSQL for storage", "The service uses MySQL for storage"],
    ["We release every Friday afternoon", "We release every Thursday afternoon"],
  ])("tells apart a changed value: %s → %s", (a, b) => {
    expect(restates(a, b)).toBe(false);
  });

  it.each([
    ["接口返回值统一用 camelCase 命名", "接口返回值一律用 camelCase 命名"],
    ["BTL-310 这个 PR 不需要预审、也不用交证据，两个平台 CI 全绿后向总控 report done。", "BTL-310 的 PR 不需要预审，也不用交证据；两个平台 CI 全绿后向 epic 总控 report done。"],
  ])("still counts a rephrasing as the same: %s", (a, b) => {
    expect(restates(a, b)).toBe(true);
  });
});

describe("restates keeps additions (BTL-316)", () => {
  it.each([
    ["All production deployments require review and must include a database backup", "All production deployments require review"],
    ["Every production deployment requires review and a database backup", "All production deployments require review"],
    ["所有生产环境上线都必须复核，并且要先备份数据库", "所有生产环境上线都必须复核"],
    ["上线生产环境一律必须复核，还要备份数据库", "所有生产环境上线都必须复核"],
  ])("does not swallow an added requirement: %s", (a, b) => {
    expect(restates(a, b)).toBe(false);
  });

  it("still suppresses a later entry that says less than the earlier one", () => {
    expect(restates("All production deployments require review", "All production deployments require review and must include a database backup")).toBe(true);
  });
});

describe("information only goes up (BTL-316)", () => {
  it("records a ticket session's convention, sends nothing to sibling sessions, and tells the coordinator once", async () => {
    const w = world();
    await w.say("a", [item("接口返回值统一用 camelCase 命名")]);
    expect(w.store.active("epic:4").map((e) => e.text)).toEqual(["接口返回值统一用 camelCase 命名"]);
    expect(brainSearch(w.ledger, { featureId: 4 }, { query: "camelCase" }, { now: w.at(), en: false }).results.map((r) => JSON.stringify(r)).join()).toContain("camelCase");
    expect(w.inbox("b")).toEqual([]);
    expect(w.inbox("a")).toEqual([]);
    expect(w.inbox("lead").map((m) => m.kind)).toEqual(["brain"]);
    expect(w.inbox("lead")[0].body.match(/camelCase/g)).toHaveLength(1);
  });

  it("tells the coordinator once when the same decision is extracted again in other words", async () => {
    const w = world();
    await w.say("a", [item("接口返回值统一用 camelCase 命名")]);
    await w.say("b", [item("接口返回值一律用 camelCase 命名")]);
    const lead = w.inbox("lead");
    expect(lead).toHaveLength(1);
    expect(lead[0].body.match(/camelCase/g)).toHaveLength(1);
  });

  it("does not dedupe against history the coordinator was never sent", async () => {
    const w = world();
    w.record("接口返回值统一用 camelCase 命名", true);
    await w.say("b", [item("接口返回值一律用 camelCase 命名")]);
    expect(w.inbox("lead").map((m) => m.body).join()).toContain("一律用 camelCase");
  });

  it("does not dedupe against what was recorded before the coordinator existed", async () => {
    const w = world(10_090_000);
    w.record("接口返回值统一用 camelCase 命名", false);
    await w.say("b", [item("接口返回值一律用 camelCase 命名")]);
    expect(w.inbox("lead").map((m) => m.body).join()).toContain("一律用 camelCase");
  });
});
