import { DodRepo } from "../evidence/dod-repo";
import { DodService } from "../evidence/dod-service";
import { EvidenceRepo } from "../evidence/evidence-repo";
import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { SessionActivity } from "../../shared/activity";
import { MemoryAdmission, PENDING_MS } from "../sessions/memory-admission";
import type { RefreshRefusal } from "../../shared/types";
import { FeaturesRepo } from "../db/features-repo";
import { SessionsRepo } from "../db/sessions-repo";
import { SettingsRepo } from "../db/settings-repo";
import { TicketsRepo } from "../db/tickets-repo";
import { PtyManager } from "../sessions/pty-manager";
import type { RefreshResult, RefreshTrigger } from "../sessions/session-refresher";
import { SessionService } from "../sessions/session-service";
import { parseControlRequest } from "../../shared/control";
import { fakePtyFactory, makeRepo, memDb, tempDir } from "../test-utils";
import { FeatureService } from "../tickets/feature-service";
import { TicketService } from "../tickets/ticket-service";
import { currentLang } from "../i18n";
import { MAIN_STRINGS } from "../strings";
import { controlHandler, type ControlHandlerDeps } from "./control-handler";
import { sessionModelChoice } from "../routing/model-fallback";

/** 内存准入（工作流 W）：可用内存可以改，设置是保留 2048 MB、每个 1024 MB。 */
function fakeAdmission(o: { availableMb: number; now?: () => number }) {
  const mem = { availableMb: o.availableMb };
  const admission = new MemoryAdmission({
    read: async () => ({ totalKb: 64 * 1024 * 1024, availableKb: mem.availableMb * 1024, source: "vm_stat", pressure: "normal" }),
    settings: () => ({ reserveMb: 2048, sessionMb: 1024, maxRunning: 0 }),
    running: () => 0,
    now: o.now ?? (() => 0),
    log: () => undefined,
  });
  return { admission, mem };
}

async function setup(o: { memoryEnabled?: () => boolean; sessionModel?: ControlHandlerDeps["sessionModel"]; admission?: ControlHandlerDeps["admission"] } = {}) {
  const db = memDb();
  const tickets = new TicketsRepo(db);
  const sessions = new SessionsRepo(db);
  const settings = new SettingsRepo(db);
  const features = new FeaturesRepo(db);
  const ticketService = new TicketService({ tickets, features, settings, now: () => 1, workspacesDir: tempDir("shipherd-ws-") });
  const featureService = new FeatureService({ features, tickets, now: () => 1 });
  const { factory, spawned } = fakePtyFactory();
  const pty = new PtyManager(factory, { data: () => undefined, exit: () => undefined });
  let n = 0;
  const sessionService = new SessionService({
    tickets, sessions, settings, ticketService, pty, features,
    ready: async () => undefined,
    transcriptExists: () => false,
    transcriptState: () => "absent",
    claude: () => ({ path: "/bin/claude", pathValue: "/bin" }),
    newId: () => `s-${++n}`,
    now: () => 1000,
    platform: "darwin",
    baseEnv: {},
  });
  const submitted: [string, string][] = [];
  let notified = 0;
  const activities = new Map<string, SessionActivity>();
  const outputs = new Map<string, string>();
  const killed: string[] = [];
  const logs: string[] = [];
  /** 假的换新：precheck 返回 refusal；refresh 永远不结束（证明 refresh_session 不等它）。 */
  const refresh = { refusal: null as RefreshRefusal | null, prechecked: [] as [string, RefreshTrigger][], started: [] as [string, RefreshTrigger][] };
  const dod = new DodService({
    dod: new DodRepo(db), evidence: new EvidenceRepo(db), prs: { byTicket: () => [] }, now: () => 1, changed: () => undefined,
  });
  const handle = controlHandler({
    tickets, sessions, features, ticketService, sessionService, dod,
    refresher: {
      precheck: (id, trigger) => (refresh.prechecked.push([id, trigger]), refresh.refusal),
      refresh: (id, trigger) => (refresh.started.push([id, trigger]), new Promise<RefreshResult>(() => undefined)),
    },
    activity: (id) => activities.get(id) ?? null,
    activityOutput: async (id) => outputs.get(id) ?? "",
    submit: async (termId, task) => (submitted.push([termId, task]), "sent" as const),
    notify: () => notified++,
    kill: (termId) => void killed.push(termId),
    screenNeedsUser: () => false,
    lastReply: () => null,
    memoryEnabled: o.memoryEnabled,
    sessionModel: o.sessionModel,
    admission: o.admission,
    log: (msg) => void logs.push(msg),
  });
  // 仓库名固定成 web / api，start_session 里按名字选。
  const parent = join(tempDir("shipherd-code-"), "full");
  mkdirSync(parent);
  const web = join(parent, "web");
  const api = join(parent, "api");
  renameSync(makeRepo(), web);
  renameSync(makeRepo(), api);
  const feature = await featureService.create({ name: "full", repoPaths: [web, api] });
  await ticketService.create({ key: "FULL-1", featureId: feature.id, repoPaths: [web, api], workMode: "worktree" });
  return { handle, dod, sessionService, sessions, tickets, spawned, submitted, notified: () => notified, web, api, activities, outputs, ticketService, killed, refresh, logs, feature };
}

/** 新库里第一个 feature 的 id；ticket FULL-1 在它下面。 */
const base = { v: 1 as const, featureId: 1, from: null };
const start = { ticket: "FULL-1" };


describe("controlHandler", () => {
  // ticket 总控已经没有了：ticketKey 只剩收件箱和预审的请求，会话类的请求在解析时就被拒绝。
  it("rejects every session request that carries a ticketKey instead of a feature", () => {
    const ticket = { v: 1, ticketKey: "FULL-1", from: "s-1" };
    for (const rest of [
      { op: "start_session", repo: "api", task: "t" }, { op: "list_sessions" }, { op: "list_repos" },
      { op: "session_activity", session: "s-2" }, { op: "end_session", session: "s-2", reason: "r" }, { op: "refresh_session", session: "s-2" },
    ]) expect(parseControlRequest({ ...ticket, ...rest }), rest.op).toBeNull();
    expect(parseControlRequest({ v: 1, featureId: 1, from: "s-1", op: "start_session", ticket: "FULL-1", repo: "api", task: "t" })).not.toBeNull();
  });

  it("create_ticket stores the acceptance criteria, splitting a pasted list; edit_dod changes them (BTL-318)", async () => {
    const { handle, sessionService, sessions, dod } = await setup();
    await sessionService.openFeature({ featureId: 1 });
    const texts = (key: string) => dod.view(key).items.map((i) => i.text);
    const req = (o: object) => parseControlRequest({ ...base, from: "s-1", ...o })!;
    expect((await handle(req({ op: "create_ticket", ticket: "FULL-2", repos: ["api"], dod: "- login works\n- returns 200" }))).ok).toBe(true);
    expect(texts("FULL-2")).toEqual(["login works", "returns 200"]);
    expect((await handle(req({ op: "create_ticket", ticket: "FULL-3", repos: ["api"], dod: ["one"] }))).ok).toBe(true);
    expect(texts("FULL-3")).toEqual(["one"]);
    // 超过上限：什么都不建，不悄悄截掉要求
    const tooMany = await handle(req({ op: "create_ticket", ticket: "FULL-4", repos: ["api"], dod: Array.from({ length: 51 }, (_, i) => `c${i}`) }));
    expect(tooMany.ok).toBe(false);
    expect(dod.view("FULL-4").total).toBe(0);

    const [first, second] = dod.view("FULL-2").items;
    const r = await handle(req({ op: "edit_dod", ticket: "FULL-2", add: ["new one"], update: [{ id: first.id, text: "login screen works" }], remove: [second.id] }));
    expect(r).toMatchObject({ ok: true, value: { items: [{ id: first.id, text: "login screen works", met: false }, { text: "new one", met: false }] } });
    expect(await handle(req({ op: "edit_dod", ticket: "FULL-2", remove: [999] }))).toMatchObject({ ok: false });
    // 别的 epic 的 ticket 动不了；不是开着的总控发的只能读
    expect((await handle(req({ op: "edit_dod", ticket: "NOPE-1", add: ["x"] }))).ok).toBe(false);
    const dev = await handle(req({ op: "start_session", ...start, repo: "api", task: "写接口" }));
    const devId = (dev as { value: { sessionId: string } }).value.sessionId;
    expect(sessions.head(devId)).toMatchObject({ ticketKey: "FULL-1", coordinator: false });
    expect(sessionService.termIdOf(devId)).not.toBeNull();
    for (const from of [devId, "someone"]) {
      expect(await handle({ ...req({ op: "edit_dod", ticket: "FULL-2", add: ["x"] }), from })).toMatchObject({ ok: false, error: MAIN_STRINGS[currentLang()].ctlDodCoordinatorOnly });
      expect(await handle({ ...req({ op: "edit_dod", ticket: "FULL-2" }), from })).toMatchObject({ ok: true });
    }
    expect(texts("FULL-2")).toEqual(["login screen works", "new one"]);
  });

  it("hands the task without the recall hint while memory is off (R36)", async () => {
    let on = false;
    const { handle, sessionService, submitted } = await setup({ memoryEnabled: () => on });
    await sessionService.openFeature({ featureId: 1 });
    await handle({ ...base, from: "s-1", op: "start_session", ...start, repo: "api", task: "写接口" });
    await new Promise((res) => setTimeout(res, 0));
    expect(submitted).toHaveLength(1);
    expect(submitted[0][1]).toContain("写接口");
    expect(submitted[0][1]).not.toContain("recall");
    on = true;
    await handle({ ...base, from: "s-1", op: "start_session", ...start, repo: "api", task: "写接口" });
    await new Promise((res) => setTimeout(res, 0));
    expect(submitted[1][1]).toContain("recall");
  });

  it("starts a session in the named repo, records the coordinator as its spawner and hands it the task", async () => {
    const { handle, sessionService, sessions, tickets, ticketService, spawned, submitted, notified } = await setup();
    await sessionService.openFeature({ featureId: 1 });
    const apiRepo = tickets.get("FULL-1")!.repos[1];
    const apiDir = ticketService.workDir(apiRepo);
    const r = await handle({ ...base, from: "s-1", op: "start_session", ...start, repo: "API", task: "写接口\x1b[201~\r\n加测试" });
    expect(r).toMatchObject({ ok: true, value: { sessionId: "s-2", ticket: "FULL-1", repo: "api", dir: apiDir } });
    expect(spawned[1].opts.cwd).toBe(apiDir);
    expect(sessions.get("s-2")).toMatchObject({ ticketKey: "FULL-1", repoId: apiRepo.id, spawnedBy: "s-1", coordinator: false });
    await new Promise((res) => setTimeout(res, 0));
    // 任务里的控制字符被清掉：不会提前结束粘贴，也不会多出回车。
    expect(submitted).toHaveLength(1);
    expect(submitted[0][0]).toBe("s-2");
    expect(submitted[0][1]).toContain("写接口[201~\n加测试");
    expect(submitted[0][1]).not.toContain("\x1b");
    expect(submitted[0][1]).not.toContain("\r");
    expect(notified()).toBe(1);

    const listed = await handle({ ...base, op: "list_sessions" });
    expect(listed.ok && (listed.value as { id: string; running: boolean; startedByCoordinator: boolean; repo: string | null }[])).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "s-1", repo: "总控", running: true, startedByCoordinator: false }),
        expect.objectContaining({ id: "s-2", running: true, startedByCoordinator: true }),
      ]),
    );
  });

  it("passes the model to the new session and echoes it", async () => {
    const { handle, sessionService, sessions, spawned } = await setup();
    await sessionService.openFeature({ featureId: 1 });
    const r = await handle({ ...base, from: "s-1", op: "start_session", ...start, repo: "api", task: "补测试", model: "sonnet" });
    expect(r).toMatchObject({ ok: true, value: { sessionId: "s-2", model: "sonnet" } });
    expect(sessions.get("s-2")).toMatchObject({ model: "sonnet" });
    expect(spawned[1].args).toEqual(expect.arrayContaining(["--model", "sonnet"]));
  });

  it("passes the model of start_session to --model, refuses a bad one, and drops it when claude has no --model", async () => {
    let modelFlag = true;
    const { handle, sessionService, sessions, spawned } = await setup({ sessionModel: (req: string) => sessionModelChoice(req, modelFlag) });
    await sessionService.openFeature({ featureId: 1 });
    const open = { ...base, from: "s-1", op: "start_session" as const, ...start, repo: "api" };
    const r = await handle({ ...open, task: "查原因", model: "claude-sonnet-5-6" });
    expect(r).toMatchObject({ ok: true, value: { sessionId: "s-2", model: "claude-sonnet-5-6" } });
    expect(sessions.get("s-2")).toMatchObject({ model: "claude-sonnet-5-6" });
    expect(spawned[1].args).toEqual(expect.arrayContaining(["--model", "claude-sonnet-5-6"]));

    const bad = await handle({ ...open, task: "x", model: "high" });
    expect(bad).toMatchObject({ v: 1, ok: false, error: expect.stringContaining("high") });
    expect(spawned).toHaveLength(2);

    // CLI 不支持 --model：照常开，不传 --model，结果里 model 为 null。
    modelFlag = false;
    const noFlag = await handle({ ...open, task: "y", model: "sonnet" });
    expect(noFlag).toMatchObject({ ok: true, value: { model: null, requestedModel: "sonnet" } });
    expect(spawned[2].args).not.toContain("--model");
  });

  it("accepts the repo's working directory, and does not trust a spawner that is not the feature's coordinator", async () => {
    const { handle, sessions, tickets, ticketService } = await setup();
    const web = tickets.get("FULL-1")!.repos[0];
    const r = await handle({ ...base, from: "someone-else", op: "start_session", ...start, repo: join(ticketService.workDir(web), "."), task: "做前端" });
    expect(r.ok).toBe(true);
    expect(sessions.get("s-1")).toMatchObject({ repoId: web.id, spawnedBy: null });
  });

  it("refuses unknown tickets and repos, empty tasks and an archived feature", async () => {
    const { handle, tickets, ticketService } = await setup();
    const dir = ticketService.workDir(tickets.get("FULL-1")!.repos[0]);
    expect(await handle({ ...base, op: "start_session", ticket: "NOPE-1", repo: "web", task: "x" })).toMatchObject({ ok: false });
    expect(await handle({ ...base, op: "start_session", ...start, repo: "mobile", task: "x" })).toMatchObject({ ok: false, error: expect.stringContaining("没有仓库 mobile") });
    expect(await handle({ ...base, op: "start_session", ...start, repo: dir, task: "\x07\x1b" })).toMatchObject({ ok: false });
    expect(await handle({ ...base, featureId: 999, op: "list_sessions" })).toMatchObject({ ok: false });
  });

  it("has no per-ticket cap any more: memory decides, and says how many more fit (workstream W)", async () => {
    let now = 0;
    const { admission, mem } = fakeAdmission({ availableMb: 100_000, now: () => now });
    const { handle, tickets, ticketService, spawned } = await setup({ admission });
    const dir = ticketService.workDir(tickets.get("FULL-1")!.repos[0]);
    // 以前每个 ticket 最多 6 个：现在 8 个照样开。
    for (let i = 0; i < 8; i++) expect((await handle({ ...base, op: "start_session", ...start, repo: dir, task: `t${i}` })).ok, String(i)).toBe(true);
    const started = await handle({ ...base, op: "start_session", ...start, repo: dir, task: "t8" });
    // 100000 − 8 个还在启动的 × 1024 − 这一个 = 90784；(90784 − 2048) / 1024 = 86
    expect(started).toMatchObject({ ok: true, capacity: { canStart: 86, pending: 9, estimate: "setting" } });
    const listed = await handle({ ...base, op: "list_sessions" });
    expect(listed).toMatchObject({ ok: true, capacity: { canStart: 86 } });
    expect(Array.isArray(listed.ok && listed.value)).toBe(true);

    // 内存不够了：不开终端，说清楚还剩多少、要多少。
    now += PENDING_MS;
    mem.availableMb = 2500;
    const count = spawned.length;
    const r = await handle({ ...base, op: "start_session", ...start, repo: dir, task: "one more" });
    expect(r).toMatchObject({ ok: false, error: expect.stringContaining("内存不够") });
    expect(!r.ok && r.error).toContain("2.4 GB");
    expect(!r.ok && r.error).toContain("1.0 GB");
    expect(!r.ok && r.error).toContain("2.0 GB");
    expect(spawned.length).toBe(count);
    expect(await handle({ ...base, op: "list_sessions" })).toMatchObject({ capacity: { canStart: 0, availableMb: 2500 } });
  });

  it("asks memory only after validation, and counts an opened session as pending", async () => {
    const { admission } = fakeAdmission({ availableMb: 4000 });
    const admit = vi.spyOn(admission, "admit");
    const { handle, tickets, ticketService } = await setup({ admission, sessionModel: (m) => (m === "nope" ? { ok: false, error: "no such model" } : { ok: true, model: m, tier: null, fallbackFrom: null } as never) });
    const dir = ticketService.workDir(tickets.get("FULL-1")!.repos[0]);
    expect((await handle({ ...base, op: "start_session", ...start, repo: dir, task: "t", model: "nope" })).ok).toBe(false);
    expect(admit).not.toHaveBeenCalled();
    expect((await handle({ ...base, op: "start_session", ...start, repo: dir, task: "t" })).ok).toBe(true);
    expect((await admission.capacity()).pending).toBe(1);
    // 4000 − 1024 刚开的 − 1024 < 2048：第二个不放行。
    expect((await handle({ ...base, op: "start_session", ...start, repo: dir, task: "t2" })).ok).toBe(false);
  });

  describe("live activity", () => {
    const activity = (sessionId: string, over: Partial<SessionActivity> = {}): SessionActivity => ({
      sessionId, kind: "test", detail: "pnpm test", background: false, startedAt: 5, lastOutputAt: 6, stuck: null, reason: null, action: null, lastOutput: ["a", "b"], ...over,
    });

    it("returns the activity and the output of a session of this feature's ticket, also by an id from before /clear", async () => {
      const { handle, sessionService, sessions, activities, outputs } = await setup();
      await sessionService.open({ ticketKey: "FULL-1", repoId: 1 });
      activities.set("s-1", activity("s-1"));
      outputs.set("s-1", "tail");
      const shown: Partial<SessionActivity> = activity("s-1");
      delete shown.lastOutput;
      expect(await handle({ ...base, op: "session_activity", session: "s-1" })).toEqual({ v: 1, ok: true, value: { ...shown, output: "tail", mailbox: null, last_reply: null, waiting_on_user: null } });
      // /clear：旧 id 指向新 id
      await sessionService.open({ ticketKey: "FULL-1", repoId: 1 });
      sessions.setReplacedBy("s-1", "s-2");
      activities.set("s-2", activity("s-2", { kind: "ci" }));
      expect(await handle({ ...base, op: "session_activity", session: "s-1" })).toMatchObject({ ok: true, value: { sessionId: "s-2", kind: "ci" } });
    });

    it("answers a session the monitor has not seen with the same keys, all null", async () => {
      const { handle, sessionService } = await setup();
      await sessionService.open({ ticketKey: "FULL-1", repoId: 1 });
      expect(await handle({ ...base, op: "session_activity", session: "s-1" })).toEqual({
        v: 1, ok: true,
        value: { sessionId: "s-1", kind: null, detail: null, background: null, startedAt: null, lastOutputAt: null, stuck: null, reason: null, action: null, limit: null, output: "", mailbox: null, last_reply: null, waiting_on_user: null },
      });
    });
  });

  describe("end_session (task 11)", () => {
  });

  describe("refresh_session (plan 16)", () => {
    /** feature 总控 s-1 开了 s-2。 */
    async function withChild() {
      const t = await setup();
      await t.sessionService.openFeature({ featureId: 1 });
      await t.handle({ ...base, from: "s-1", op: "start_session", ...start, repo: "web", task: "做前端" });
      const refresh = (session: string, from: string | null = "s-1") => t.handle({ ...base, from, op: "refresh_session", session });
      return { ...t, refreshSession: refresh };
    }

    it("refresh_session starts a refresh for a managed session and returns at once", async () => {
      const t = await withChild();
      // refresh 永远不结束：能拿到结果就说明没有等它。
      expect(await t.refreshSession("s-2")).toEqual({ v: 1, ok: true, value: { started: true } });
      expect(t.refresh.prechecked).toEqual([["s-2", "coordinator"]]);
      expect(t.refresh.started).toEqual([["s-2", "coordinator"]]);
      // /clear 之前的旧 id 也认：按 head 换新。
      t.sessions.insertIfAbsent({ id: "s-2b", ticketKey: "FULL-1", cwd: "/w", origin: "shipherd", createdAt: 2 });
      t.sessions.setReplacedBy("s-2", "s-2b", "clear");
      expect(await t.refreshSession("s-2")).toMatchObject({ ok: true });
      expect(t.refresh.started.at(-1)).toEqual(["s-2b", "coordinator"]);
    });

    it("refresh_session turns a precheck refusal into an error and starts nothing", async () => {
      const t = await withChild();
      const errors: string[] = [];
      for (const refusal of ["busy", "already", "cooldown", "memory_off", "failed"] as const) {
        t.refresh.refusal = refusal;
        const r = await t.refreshSession("s-2");
        if (r.ok) throw new Error(`${refusal} was accepted`);
        expect(r.error).toContain("s-2");
        errors.push(r.error);
      }
      expect(new Set(errors).size).toBe(5);
      expect(t.refresh.started).toEqual([]);
    });
  });
});
