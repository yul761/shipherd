import { fakeMailbox } from "../mailbox/fake-mailbox";
import { describe, expect, it } from "vitest";
import { memDb } from "../test-utils";
import type { BgJobContext } from "../background/queue";
import type { HeadlessExecResult } from "../handoff/headless-exec";
import { PreReviewRepo } from "../db/prereview-repo";
import { TicketPrsRepo, type TicketPr } from "../db/ticket-prs-repo";
import { TicketsRepo } from "../db/tickets-repo";
import type { ProfileProject } from "../../shared/baselines";
import type { CheckHitView } from "../../shared/checks";
import type { Lesson } from "../../shared/lessons";
import { defaultPrPolicy } from "../../shared/pr-policy";
import type { ExecRun } from "./model";
import { makePreReviewHandler, summarizeHits, verdictOf, type RunnerDeps } from "./runner";
import { PreReviewService, type PreReviewServiceDeps } from "./service";

const SHA = "a".repeat(40);
const route = { task: "pre_review" as const, requestedTier: "high" as const, actualModel: "rev", fallbackFrom: null, degraded: false, sameModelReview: false };
const ok = (value: unknown): HeadlessExecResult => ({ ok: true, value, rawText: "", result: {} as never, route });
const proj: ProfileProject = { dir: "", langs: [], install: null, build: null, testAll: "pnpm test", testOne: null, fastest: null, lint: null, typecheck: null, inferred: [] };
const lesson = (id: number, text: string): Lesson => ({ id, text, strength: "must", scopeGlobs: [], scopeLang: null } as unknown as Lesson);

function setup(o: { allowed?: boolean; enabled?: boolean | ((ticketKey?: string | null) => boolean); dirty?: string; guardOk?: boolean; review?: unknown; verify?: unknown; placeOf?: PreReviewServiceDeps["placeOf"]; shipherdPr?: boolean; lang?: "zh" | "en" } = {}) {
  const db = memDb();
  const repo = new PreReviewRepo(db);
  const tickets = new TicketsRepo(db);
  tickets.insert({ key: "T-1", title: "Add thing", status: "active", statusManual: null, createdAt: 1, archivedAt: null });
  const prs = new TicketPrsRepo(db);
  const jobs: { kind: string; payload: { preReviewId: number }; dedupeKey: string | null | undefined }[] = [];
  const cancelled: number[] = [];
  const fronted: number[] = [];
  let changes = 0;
  const sent: string[] = [];
  const logs: string[] = [];
  let guardOk = o.guardOk ?? true;
  const git = async (_cwd: string, args: string[]) => (args[0] === "rev-parse" ? (args[1] === "HEAD" ? SHA : "feat/x") : (o.dirty ?? ""));
  const mailbox = fakeMailbox({ canDeliver: () => guardOk, deliver: (_to, body) => void sent.push(body) });
  const deliverQueued = mailbox.deliverQueued;
  const sd: PreReviewServiceDeps = {
    repo,
    queue: { enqueue: (kind, payload, x) => (jobs.push({ kind, payload, dedupeKey: x.dedupeKey }), jobs.length), cancel: (id) => (cancelled.push(id), true), moveToFront: (id) => (fronted.push(id), true) },
    placeOf: o.placeOf,
    allowed: o.allowed ?? true,
    enabled: (k) => (typeof o.enabled === "function" ? o.enabled(k) : (o.enabled ?? true)),
    place: (sid) => (sid === "s1" ? { cwd: "/w", ticketKey: "T-1", slug: "o/app" } : null),
    // s1 被 /clear 以后换成 s1b：同一条链。
    sessionChain: (sid) => (sid === "s1" || sid === "s1b" ? ["s1b", "s1"] : [sid]),
    sessionTicket: (sid) => (sid === "s1" || sid === "s1b" ? "T-1" : null),
    git,
    recipient: () => "s1",
    cwdOf: () => "/w",
    isShipherdPr: () => o.shipherdPr ?? true,
    openPrFor: (k, t) => prs.byTicket(k ?? "").find((p) => p.state === "open" && p.slug === t.repoSlug && p.headBranch === t.branch) ?? null,
    profile: () => ({ projects: [proj], dirs: [], ci: [], pitfalls: [] }),
    policy: () => defaultPrPolicy(),
    mailbox,
    lang: () => o.lang ?? "en",
    changed: () => void changes++,
    now: () => 1000,
    log: (m) => void logs.push(String(m)),
  };
  const service = new PreReviewService(sd);
  const run: ExecRun = async (x) => (x.task === "pre_review" ? ok(o.review ?? { violations: [], summary: "fine" }) : ok(o.verify ?? { items: [] }));
  const after: number[] = [];
  const rd: RunnerDeps = {
    repo,
    diff: async () => ({ base: "b".repeat(40), files: [{ path: "src/a.ts", added: 5, deleted: 1, binary: false }], patches: new Map([["src/a.ts", "+x"]]), source: "git" }),
    lessons: () => [lesson(7, "FULL RULE TEXT: never swallow errors")],
    checks: () => ({ absent: null, hits: [] }),
    ci: () => null,
    profile: sd.profile,
    policy: sd.policy,
    ticketTitle: () => "Add thing",
    producer: () => ({ model: "dev", tier: "high" }),
    exec: run,
    rerun: { git, run: async () => ({ kind: "pass" }) },
    lang: () => "en",
    after: async (row) => void after.push(row.id),
    deliver: async (row) => void (await service.deliver(row)),
    changed: () => void changes++,
    now: () => 2000,
    log: () => undefined,
  };
  const handler = makePreReviewHandler(rd);
  const ctx = (id: number, checkpoint: unknown = null, signal = new AbortController().signal) => {
    const saved: unknown[] = [];
    const c = { id: 1, kind: "pre_review", payload: { preReviewId: id }, checkpoint, ticketKey: "T-1", attempts: 1, signal, save: (x: unknown) => saved.push(x), sessionAwake: () => true, admitSession: async () => ({ ok: false, reason: "x" }) } as BgJobContext;
    return { c, saved };
  };
  // 重启：同一个库、同一个信箱，新的 service（进程内的状态全没了）
  const restart = () => new PreReviewService(sd);
  return { db, repo, prs, service, handler, ctx, jobs, cancelled, fronted, sent, logs, restart, after, setGuard: (v: boolean) => (guardOk = v), deliverQueued, mailbox, changes: () => changes, rd };
}

const evidence = { checks: [{ name: "unit tests", category: "test", command: "echo ok", result: "pass", output: "12 passed" }], acceptance: [{ criterion: "AC1", how: "added X" }] };

describe("PreReviewService.submitEvidence", () => {
  it("records the evidence against HEAD and queues a pre-review", async () => {
    const s = setup();
    const r = await s.service.submitEvidence("s1", evidence);
    expect(r).toMatchObject({ ok: true });
    if (!r.ok) return;
    expect(r.message).toContain("aaaaaaa");
    const row = s.repo.get(r.preReviewId)!;
    expect(row).toMatchObject({ trigger: "evidence", status: "queued", target: { repoSlug: "o/app", branch: "feat/x", headSha: SHA }, jobId: 1 });
    expect(s.repo.evidenceOf(row.id).map((e) => [e.kind, e.category, e.claimed])).toEqual([["check", "test", "pass"], ["acceptance", null, null]]);
    expect(s.jobs[0]!.dedupeKey).toBe(`session:s1:${SHA}:${row.id}`);
  });
  it("ties evidence to an already open PR on the same branch (PR id and base)", async () => {
    const s = setup();
    const open = s.prs.link({ ticketKey: "T-1", url: "https://github.com/o/app/pull/9", slug: "o/app", repoId: null, number: 9, headBranch: "feat/x", state: "open", source: "branch", linkedAt: 1 }).pr;
    s.db.prepare("UPDATE ticket_prs SET base_branch = 'develop' WHERE id = ?").run(open.id);
    const r = await s.service.submitEvidence("s1", evidence);
    if (!r.ok) throw new Error(r.message);
    expect(s.repo.get(r.preReviewId)).toMatchObject({ prId: open.id, base: "develop" });
    expect(s.repo.evidenceOf(r.preReviewId).every((e) => e.prId === open.id)).toBe(true);
  });
  it("refuses a dirty worktree, an unknown session, junk evidence, and does nothing when pre-review is off", async () => {
    expect((await setup({ dirty: " M a.ts" }).service.submitEvidence("s1", evidence)).message).toMatch(/uncommitted/);
    expect((await setup().service.submitEvidence("nope", evidence)).ok).toBe(false);
    expect((await setup().service.submitEvidence("s1", { checks: "x" })).ok).toBe(false);
    const off = setup({ enabled: false });
    expect((await off.service.submitEvidence("s1", evidence)).message).toMatch(/off/);
    expect(off.jobs).toHaveLength(0);
  });
  it("a second submission for the same commit supersedes the queued one", async () => {
    const s = setup();
    const a = await s.service.submitEvidence("s1", evidence);
    const b = await s.service.submitEvidence("s1", evidence);
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect(s.repo.get(a.preReviewId)).toMatchObject({ status: "skipped", detail: "superseded" });
    expect(s.cancelled).toEqual([1]);
  });
});

describe("pre-review runner and delivery", () => {
  it("clean: verifies the evidence by rerun, finishes, runs the assessment and delivers one line", async () => {
    const s = setup();
    const r = await s.service.submitEvidence("s1", evidence);
    if (!r.ok) throw new Error(r.message);
    const { c } = s.ctx(r.preReviewId);
    expect(await s.handler(c)).toEqual({ done: true });
    const row = s.repo.get(r.preReviewId)!;
    expect(row).toMatchObject({ status: "done", verdict: "clean", model: "rev", lessonIds: [7] });
    expect(row.checks?.rerun).toEqual([expect.objectContaining({ category: "test", command: "pnpm test", ok: true })]);
    const ev = s.repo.evidenceOf(row.id);
    expect(ev[0]).toMatchObject({ verified: "rerun_pass" });
    // the acceptance item went to the cross-check, which did not judge it.
    expect(ev[1]).toMatchObject({ verified: "unverifiable" });
    expect(s.after).toEqual([row.id]);
    expect(s.sent).toEqual(["Shipherd pre-review of aaaaaaa passed."]);
    expect(s.repo.get(row.id)!.deliveredAt).toBe(1000);
  });
  it("violations: delivers the list without the rule's full text", async () => {
    const s = setup({ review: { violations: [{ lessonId: 7, checkKey: null, file: "src/a.ts", line: 3, severity: "must", what: "swallows the error", fix: "rethrow it" }], summary: "1 issue" } });
    const r = await s.service.submitEvidence("s1", evidence);
    if (!r.ok) throw new Error(r.message);
    await s.handler(s.ctx(r.preReviewId).c);
    expect(s.repo.get(r.preReviewId)!.verdict).toBe("violations");
    expect(s.sent[0]).toContain("src/a.ts:3: swallows the error → rethrow it");
    expect(s.sent[0]).not.toContain("FULL RULE TEXT");
    expect(s.sent[0]).toContain("submit_evidence");
  });
  it("lists should items apart, numbered S1…, and asks for an answer to each before the PR (BTL-296)", async () => {
    const should = (what: string, line = 3) => ({ lessonId: 7, checkKey: null, file: "src/a.ts", line, severity: "should", what, fix: "" });
    const s = setup({ review: { violations: [should("name it better"), should("add a test", 9)], summary: "2 notes" } });
    const r = await s.service.submitEvidence("s1", evidence);
    if (!r.ok) throw new Error(r.message);
    await s.handler(s.ctx(r.preReviewId).c);
    expect(s.repo.get(r.preReviewId)!.verdict).toBe("clean");
    const text = s.sent[0]!;
    expect(text).toContain("Should fix (2;");
    expect(text).toContain("- S1 src/a.ts:3: name it better");
    expect(text).toContain("- S2 src/a.ts:9: add a test");
    expect(text).toContain("pre_review_respond");
    expect(text).not.toContain("Must fix");
    expect(text).toContain("mark the PR ready only after");
  });
  it("answers to should items: recorded for the latest finished pre-review, refused while it runs, unknown numbers refuse the whole call (BTL-296)", async () => {
    const should = (what: string, line = 3) => ({ lessonId: 7, checkKey: null, file: "src/a.ts", line, severity: "should", what, fix: "" });
    const s = setup({ review: { violations: [should("a"), should("b", 9)], summary: "2 notes" } });
    expect(s.service.respondShould("s1", { answers: [{ item: "S1", status: "fixed" }] })).toMatchObject({ ok: false });
    const r = await s.service.submitEvidence("s1", evidence);
    if (!r.ok) throw new Error(r.message);
    expect(s.service.respondShould("s1", { answers: [{ item: "S1", status: "fixed" }] })).toMatchObject({ ok: false, message: expect.stringContaining("still queued") });
    await s.handler(s.ctx(r.preReviewId).c);
    expect(s.service.respondShould("s1", { answers: [{ item: "S1", status: "fixed" }, { item: "S3", status: "fixed" }] })).toMatchObject({ ok: false, message: expect.stringContaining("S3") });
    expect(s.repo.shouldAnswers(r.preReviewId)).toEqual([]);
    expect(s.service.respondShould("s1", { answers: [{ item: "S2", status: "declined" }] })).toMatchObject({ ok: false, message: expect.stringContaining("reason") });
    const before = s.changes();
    const ok = s.service.respondShould("s1", { answers: [{ item: "S1", status: "fixed" }] });
    expect(ok).toEqual({ ok: true, message: expect.stringContaining("Still to answer: S2") });
    expect(s.changes()).toBe(before + 1);
    expect(s.service.respondShould("s1", { answers: [{ item: "s2", status: "declined", reason: "belongs to another ticket" }] }).message).toContain("All should-fix items are answered");
    expect(s.service.latestForSession("s1")!.shouldAnswers.map((a) => [a.item, a.status])).toEqual([[1, "fixed"], [2, "declined"]]);
  });
  it("a repo rule's should item (lessonId and checkKey null, repoRule set) is numbered, delivered and answered like any other (BTL-296 × BTL-297)", async () => {
    const lesson = { lessonId: 7, checkKey: null, file: "src/a.ts", line: 3, severity: "should", what: "name it better", fix: "" };
    const rule = { lessonId: null, checkKey: null, repoRule: "CLAUDE.md#2", file: "src/a.ts", line: 5, severity: "should", what: "use the repo logger", fix: "" };
    const s = setup({ review: { violations: [lesson, rule], summary: "2 notes" } });
    const r = await s.service.submitEvidence("s1", evidence);
    if (!r.ok) throw new Error(r.message);
    const h = makePreReviewHandler({ ...s.rd, repoRules: async () => ({ rules: [{ id: "CLAUDE.md#2", source: "CLAUDE.md", text: "Use the repo logger", paths: [] }], omitted: 0 }) });
    await h(s.ctx(r.preReviewId).c);
    expect(s.repo.get(r.preReviewId)!.violations[1]).toMatchObject({ repoRule: "CLAUDE.md#2", lessonId: null });
    const text = s.sent[0]!;
    expect(text).toContain("- S2 src/a.ts:5: use the repo logger");
    expect(s.service.respondShould("s1", { answers: [{ item: "S2", status: "declined", reason: "logger lands in BTL-300" }] })).toMatchObject({ ok: true });
    expect(s.repo.shouldAnswers(r.preReviewId)).toEqual([expect.objectContaining({ item: 2, status: "declined" })]);
  });
  it("after /clear the session's new id still fetches and answers the pre-review it asked for (BTL-296)", async () => {
    const should = (what: string, line = 3) => ({ lessonId: 7, checkKey: null, file: "src/a.ts", line, severity: "should", what, fix: "" });
    const s = setup({ guardOk: false, review: { violations: [should("a")], summary: "1 note" } });
    const r = await s.service.submitEvidence("s1", evidence);
    if (!r.ok) throw new Error(r.message);
    await s.handler(s.ctx(r.preReviewId).c);
    expect(s.service.latestForSession("s1b")!.deliveredAt).toBe(1000);
    expect(s.mailbox.queuedByRef(`prereview:${r.preReviewId}`)).toBeFalsy();
    expect(s.service.respondShould("s1b", { answers: [{ item: "S1", status: "fixed" }] }, { sha: SHA.slice(0, 7) })).toMatchObject({ ok: true });
    expect(s.repo.shouldAnswers(r.preReviewId)).toHaveLength(1);
    expect(s.service.respondShould("s1b", { answers: [{ item: "S1", status: "fixed" }] }, { sha: "deadbee" })).toEqual({ ok: false, message: expect.stringContaining("deadbee") });
    // 别的 session 拿不到
    expect(s.service.latestForSession("s9")).toBeNull();
  });
  it("by sha, a session answers what the PR gate held it on: another session's run of the same ticket, and the finished run over a newer queued or failed resubmission (BTL-296 follow-up)", () => {
    const s = setup();
    const sha = SHA;
    const should = { lessonId: 7, checkKey: null, file: "src/a.ts", line: 3, severity: "should" as const, what: "w", fix: "" };
    const t = { repoSlug: "o/app", branch: "feat", headSha: sha };
    // 总控（boss）给 T-1 的分支交的证据
    const boss = s.repo.insert({ ticketKey: "T-1", sessionId: "boss", target: t, cwd: "/w", base: null, prId: null, trigger: "evidence", createdAt: 1 });
    s.repo.update(boss, { status: "done", violations: [should], finishedAt: 5, verdict: "clean" });
    expect(s.service.respondShould("s1", { answers: [{ item: "S1", status: "fixed" }] }, { sha: sha.slice(0, 7) })).toMatchObject({ ok: true });
    expect(s.repo.shouldAnswers(boss)).toHaveLength(1);
    // 别的 ticket 的 session 答不了
    expect(s.service.respondShould("s9", { answers: [{ item: "S1", status: "fixed" }] }, { sha: sha.slice(0, 7) })).toMatchObject({ ok: false });
    // 同一个提交又交了一次、还在排队：按 sha 答的还是跑完的那次；看结果取最新的（闸门「结果没送到」看的那次）
    const again = s.repo.insert({ ticketKey: "T-1", sessionId: "s1", target: t, cwd: "/w", base: null, prId: null, trigger: "evidence", createdAt: 2 });
    expect(s.service.respondShould("s1", { answers: [{ item: "S1", status: "declined", reason: "no" }] }, { sha: sha.slice(0, 7) })).toMatchObject({ ok: true });
    expect(s.repo.shouldAnswers(boss)[0]).toMatchObject({ status: "declined" });
    expect(s.service.latestForSession("s1", { sha: sha.slice(0, 7) })!.id).toBe(again);
    s.repo.update(again, { status: "failed", finishedAt: 6 });
    expect(s.service.respondShould("s1", { answers: [{ item: "S1", status: "fixed" }] }, { sha: sha.slice(0, 7) })).toMatchObject({ ok: true });
    expect(s.repo.shouldAnswers(boss)[0]).toMatchObject({ status: "fixed" });
    // 不给 sha：还是自己最近的一次
    expect(s.service.latestForSession("s1")!.id).toBe(again);
  });

  it("pre_review_result by sha takes the failed resubmission the gate waits on and counts it delivered (BTL-296 follow-up)", () => {
    const s = setup();
    const t = { repoSlug: "o/app", branch: "feat", headSha: SHA };
    const done = s.repo.insert({ ticketKey: "T-1", sessionId: "s1", target: t, cwd: "/w", base: null, prId: null, trigger: "evidence", createdAt: 1 });
    s.repo.update(done, { status: "done", violations: [], finishedAt: 5, deliveredAt: 6, verdict: "clean" });
    const failed = s.repo.insert({ ticketKey: "T-1", sessionId: "s1", target: t, cwd: "/w", base: null, prId: null, trigger: "evidence", createdAt: 2 });
    s.repo.update(failed, { status: "failed", finishedAt: 7 });
    s.mailbox.send({ kind: "review", from: null, to: "s1", featureId: null, body: "failed", ref: `prereview:${failed}` });
    expect(s.service.latestForSession("s1", { sha: SHA.slice(0, 7) })!.id).toBe(failed);
    expect(s.repo.get(failed)!.deliveredAt).toBe(1000);
    expect(s.mailbox.queuedByRef(`prereview:${failed}`)).toBeFalsy();
  });

  it("by number (id), result and respond take exactly that pre-review: the same commit on another branch doesn't get the answers; out of scope is refused (BTL-296 follow-up)", () => {
    const s = setup();
    const should = { lessonId: 7, checkKey: null, file: "src/a.ts", line: 3, severity: "should" as const, what: "w", fix: "" };
    const mk = (branch: string, createdAt: number, ticketKey = "T-1", sessionId = "s1") => {
      const id = s.repo.insert({ ticketKey, sessionId, target: { repoSlug: "o/app", branch, headSha: SHA }, cwd: "/w", base: null, prId: null, trigger: "evidence", createdAt });
      s.repo.update(id, { status: "done", violations: [should], finishedAt: createdAt, deliveredAt: createdAt, verdict: "clean" });
      return id;
    };
    const held = mk("layer-1", 1);
    const newer = mk("layer-2", 2);
    expect(s.service.respondShould("s1", { answers: [{ item: "S1", status: "fixed" }] }, { id: held })).toMatchObject({ ok: true });
    expect(s.repo.shouldAnswers(held)).toHaveLength(1);
    expect(s.repo.shouldAnswers(newer)).toHaveLength(0);
    expect(s.service.latestForSession("s1", { id: held })!.id).toBe(held);
    // sha 和编号对不上、别的 ticket 的、没有的：都找不到
    expect(s.service.latestForSession("s1", { id: held, sha: "bbbbbbb" })).toBeNull();
    const foreign = mk("x", 3, "T-9", "s9");
    expect(s.service.respondShould("s1", { answers: [{ item: "S1", status: "fixed" }] }, { id: foreign })).toEqual({ ok: false, message: expect.stringContaining(`#${foreign}`) });
    expect(s.service.respondShould("s1", { answers: [{ item: "S1", status: "fixed" }] }, { id: 999 })).toMatchObject({ ok: false });
    expect(s.service.canAnswer("s1b", s.repo.get(held)!)).toBe(true);
    expect(s.service.canAnswer("s1", s.repo.get(foreign)!)).toBe(false);
  });

  it("another session of the same ticket can read a result but doesn't take its delivery away from the recipient (BTL-296 follow-up)", () => {
    const s = setup();
    const id = s.repo.insert({ ticketKey: "T-1", sessionId: "boss", target: { repoSlug: "o/app", branch: "feat", headSha: SHA }, cwd: "/w", base: null, prId: null, trigger: "evidence", createdAt: 1 });
    s.repo.update(id, { status: "done", violations: [], finishedAt: 5, verdict: "clean" });
    s.mailbox.send({ kind: "review", from: null, to: "boss", featureId: null, body: "result", ref: `prereview:${id}` });
    expect(s.service.latestForSession("s1", { sha: SHA.slice(0, 7) })!.id).toBe(id);
    expect(s.repo.get(id)!.deliveredAt).toBeNull();
    expect(s.mailbox.queuedByRef(`prereview:${id}`)).toBeTruthy();
  });

  it("the stack-held notice is withdrawn once every item is answered, and flush drops it when answered or past the delivery window (BTL-296 follow-up)", async () => {
    // session 一直在忙：信箱里的都排着不送。
    const s = setup({ guardOk: false });
    const should = { lessonId: 7, checkKey: null, file: "src/a.ts", line: 3, severity: "should" as const, what: "w", fix: "" };
    // 各在各的分支：不互相取代（取代另测）
    let n = 0;
    const mk = (finishedAt: number) => {
      const id = s.repo.insert({ ticketKey: "T-1", sessionId: "s1", target: { repoSlug: "o/app", branch: `feat-${++n}`, headSha: SHA }, cwd: "/w", base: null, prId: null, trigger: "evidence", createdAt: 1 });
      s.repo.update(id, { status: "done", violations: [should, { ...should, line: 4 }], finishedAt, deliveredAt: finishedAt, verdict: "clean" });
      s.service.heldBy(s.repo.get(id)!, "held");
      return id;
    };
    const a = mk(900);
    expect(s.service.respondShould("s1", { answers: [{ item: "S1", status: "fixed" }] }, { id: a })).toMatchObject({ ok: true });
    expect(s.mailbox.queuedByRef(`prereview-held:${a}`)).toBeTruthy();
    expect(s.service.respondShould("s1", { answers: [{ item: "S2", status: "fixed" }] }, { id: a })).toMatchObject({ ok: true });
    expect(s.mailbox.queuedByRef(`prereview-held:${a}`)).toBeFalsy();
    // 别处答完（直接写库）的、过了送达期限的：flush 撤回；还卡着的留着
    const b = mk(900);
    const c = mk(1000 - 25 * 3_600_000);
    const d = mk(950);
    s.repo.answerShould(b, [{ item: 1, status: "fixed", reason: "" }, { item: 2, status: "fixed", reason: "" }], "s1", 960);
    await s.service.flush();
    expect(s.mailbox.queuedByRef(`prereview-held:${b}`)).toBeFalsy();
    expect(s.mailbox.queuedByRef(`prereview-held:${c}`)).toBeFalsy();
    expect(s.mailbox.queuedByRef(`prereview-held:${d}`)).toBeTruthy();
  });

  it("a newer finished pre-review on the same branch supersedes the held notice: withdrawn even while the session can't be reached (BTL-296 follow-up)", async () => {
    // 收件 session 一直送不到：信箱里的都排着
    const s = setup({ guardOk: false });
    const should = { lessonId: 7, checkKey: null, file: "src/a.ts", line: 3, severity: "should" as const, what: "w", fix: "" };
    const mk = (o: { ticketKey?: string | null; sessionId?: string; repoSlug?: string; branch?: string; sha?: string; done?: boolean } = {}) => {
      const id = s.repo.insert({ ticketKey: o.ticketKey === undefined ? "T-1" : o.ticketKey, sessionId: o.sessionId ?? "s1", target: { repoSlug: o.repoSlug ?? "o/app", branch: o.branch ?? "feat", headSha: o.sha ?? SHA }, cwd: "/w", base: null, prId: null, trigger: "evidence", createdAt: 1 });
      if (o.done !== false) s.repo.update(id, { status: "done", violations: [should], finishedAt: 950, deliveredAt: 950, verdict: "clean" });
      return id;
    };
    const old = mk();
    s.service.heldBy(s.repo.get(old)!, "held old");
    expect(s.mailbox.queuedByRef(`prereview-held:${old}`)).toBeTruthy();
    // 还没跑完的新一次、别的仓库同名分支、别的 ticket 跑完的：都不取代
    mk({ sha: "b".repeat(40), done: false });
    mk({ repoSlug: "o/other" });
    mk({ ticketKey: "T-2" });
    await s.service.flush();
    expect(s.mailbox.queuedByRef(`prereview-held:${old}`)).toBeTruthy();
    // 同一分支、同一 ticket 后来跑完一次：flush 撤回旧的
    const next = mk({ sha: "c".repeat(40) });
    await s.service.flush();
    expect(s.mailbox.queuedByRef(`prereview-held:${old}`)).toBeFalsy();
    // 新的那次又卡住：照发；旧的那次若再拿来说也会重新说（撤回时「说过了」的记号清了）
    s.service.heldBy(s.repo.get(next)!, "held next");
    expect(s.mailbox.queuedRefs("prereview-held")).toEqual([`prereview-held:${next}`]);

    // 发新提醒之前也先撤：不等 flush
    const t2 = mk({ ticketKey: "T-9", branch: "b2" });
    s.service.heldBy(s.repo.get(t2)!, "held t2");
    const t2b = mk({ ticketKey: "T-9", branch: "b2", sha: "d".repeat(40) });
    s.service.heldBy(s.repo.get(t2b)!, "held t2b");
    expect(s.mailbox.queuedByRef(`prereview-held:${t2}`)).toBeFalsy();
    expect(s.mailbox.queuedByRef(`prereview-held:${t2b}`)).toBeTruthy();

    // 没有 ticket：别的 session 后来在同名分支跑完的不取代；同一条链的取代
    const lone = mk({ ticketKey: null, branch: "b3" });
    s.service.heldBy(s.repo.get(lone)!, "held lone");
    mk({ ticketKey: null, branch: "b3", sessionId: "s9", sha: "e".repeat(40) });
    await s.service.flush();
    expect(s.mailbox.queuedByRef(`prereview-held:${lone}`)).toBeTruthy();
    mk({ ticketKey: null, branch: "b3", sessionId: "s1b", sha: "f".repeat(40) });
    await s.service.flush();
    expect(s.mailbox.queuedByRef(`prereview-held:${lone}`)).toBeFalsy();
  });

  it("a run that finishes withdraws the held notice it supersedes right away, without flush, even when its own result isn't sent (BTL-296 follow-up)", async () => {
    // 收件 session 送不到：新结果和旧提醒都只能排着
    const s = setup({ guardOk: false });
    const should = { lessonId: 7, checkKey: null, file: "src/a.ts", line: 3, severity: "should" as const, what: "w", fix: "" };
    const old = s.repo.insert({ ticketKey: "T-1", sessionId: "s1", target: { repoSlug: "o/app", branch: "feat/x", headSha: "b".repeat(40) }, cwd: "/w", base: null, prId: null, trigger: "evidence", createdAt: 1 });
    s.repo.update(old, { status: "done", violations: [should], finishedAt: 900, deliveredAt: 900, verdict: "clean" });
    s.service.heldBy(s.repo.get(old)!, "held old");
    expect(s.mailbox.queuedByRef(`prereview-held:${old}`)).toBeTruthy();
    const r = await s.service.submitEvidence("s1", evidence);
    if (!r.ok) throw new Error(r.message);
    expect(s.repo.get(r.preReviewId)).toMatchObject({ ticketKey: "T-1", target: { repoSlug: "o/app", branch: "feat/x" } });
    // 跑完前还在
    expect(s.mailbox.queuedByRef(`prereview-held:${old}`)).toBeTruthy();
    expect(await s.handler(s.ctx(r.preReviewId).c)).toEqual({ done: true });
    expect(s.repo.get(r.preReviewId)!.status).toBe("done");
    expect(s.mailbox.queuedByRef(`prereview-held:${old}`)).toBeFalsy();
    // 提前 return 的分支（没有 session 可送）也先撤
    s.service.heldBy(s.repo.get(r.preReviewId)!, "held mid");
    const last = s.repo.insert({ ticketKey: "T-1", sessionId: null, target: { repoSlug: "o/app", branch: "feat/x", headSha: "d".repeat(40) }, cwd: "/w", base: null, prId: null, trigger: "pr", createdAt: 3 });
    s.repo.update(last, { status: "done", violations: [], finishedAt: 990, verdict: "clean" });
    expect(await s.service.deliver(s.repo.get(last)!)).toBe("no_session");
    expect(s.mailbox.queuedByRef(`prereview-held:${r.preReviewId}`)).toBeFalsy();
  });

  it("the held notice is said once per pre-review across a restart, and again after it was withdrawn (BTL-296 follow-up)", async () => {
    // session 在线：提醒当场送到，信箱里不再排着
    const s = setup();
    const should = { lessonId: 7, checkKey: null, file: "src/a.ts", line: 3, severity: "should" as const, what: "w", fix: "" };
    const id = s.repo.insert({ ticketKey: "T-1", sessionId: "s1", target: { repoSlug: "o/app", branch: "feat", headSha: SHA }, cwd: "/w", base: null, prId: null, trigger: "evidence", createdAt: 1 });
    s.repo.update(id, { status: "done", violations: [should], finishedAt: 950, deliveredAt: 950, verdict: "clean" });
    const heldLogs = () => s.logs.filter((l) => l.startsWith(`pre-review ${id}: a stack layer`)).length;
    s.service.heldBy(s.repo.get(id)!, "held");
    await Promise.resolve();
    expect(s.sent.filter((b) => b === "held")).toHaveLength(1);
    expect(s.mailbox.queuedByRef(`prereview-held:${id}`)).toBeFalsy();
    expect(s.repo.heldNotified(id)).toBe(1000);
    // 重启后还被同一次卡住：不再发、不再记日志
    const after = s.restart();
    after.heldBy(s.repo.get(id)!, "held");
    await Promise.resolve();
    expect(s.sent.filter((b) => b === "held")).toHaveLength(1);
    expect(s.mailbox.queuedRefs("prereview-held")).toEqual([]);
    expect(heldLogs()).toBe(1);
    // 答复完撤回、记号清掉；之后（比如改答复以后）再被这一次卡住会重新说
    expect(after.respondShould("s1", { answers: [{ item: "S1", status: "fixed" }] }, { id })).toMatchObject({ ok: true });
    expect(s.repo.heldNotified(id)).toBeNull();
    s.restart().heldBy(s.repo.get(id)!, "held");
    await Promise.resolve();
    expect(s.sent.filter((b) => b === "held")).toHaveLength(2);
    expect(heldLogs()).toBe(2);
  });

  it("a stack held by should items tells the pre-review's session once (BTL-296 follow-up)", () => {
    const s = setup();
    const id = s.repo.insert({ ticketKey: "T-1", sessionId: "s1", target: { repoSlug: "o/app", branch: "feat", headSha: SHA }, cwd: "/w", base: null, prId: null, trigger: "evidence", createdAt: 1 });
    const row = s.repo.get(id)!;
    s.service.heldBy(row, "held: S1 a.ts:1");
    s.service.heldBy(row, "held: S1 a.ts:1");
    expect(s.mailbox.queuedByRef(`prereview-held:${id}`)).toMatchObject({ toSession: "s1", body: expect.stringContaining("S1 a.ts:1") });
    expect(s.mailbox.queuedRefs("prereview-held")).toHaveLength(1);
    // 不是预审结果：不算送达
    expect(s.repo.get(id)!.deliveredAt).toBeNull();
  });

  it("a result the session fetches itself counts as delivered: the queued copy is withdrawn (BTL-296)", async () => {
    const s = setup({ guardOk: false });
    const r = await s.service.submitEvidence("s1", evidence);
    if (!r.ok) throw new Error(r.message);
    await s.handler(s.ctx(r.preReviewId).c);
    expect(s.mailbox.queuedByRef(`prereview:${r.preReviewId}`)).toBeTruthy();
    expect(s.repo.get(r.preReviewId)!.deliveredAt).toBeNull();
    expect(s.service.latestForSession("s1")!.deliveredAt).toBe(1000);
    expect(s.mailbox.queuedByRef(`prereview:${r.preReviewId}`)).toBeFalsy();
    s.setGuard(true);
    s.deliverQueued();
    expect(s.sent).toEqual([]);
  });
  it("a busy session gets it later from its mailbox, and flush does not queue it twice (BTL-245)", async () => {
    const s = setup({ guardOk: false });
    const r = await s.service.submitEvidence("s1", evidence);
    if (!r.ok) throw new Error(r.message);
    await s.handler(s.ctx(r.preReviewId).c);
    expect(s.sent).toEqual([]);
    await s.service.flush();
    s.setGuard(true);
    s.deliverQueued();
    expect(s.sent).toHaveLength(1);
    expect(s.repo.get(r.preReviewId)!.deliveredAt).toBe(1000);
    await s.service.flush();
    expect(s.sent).toHaveLength(1);
  });
  it("defers when told to yield and resumes from the checkpoint", async () => {
    const s = setup();
    const r = await s.service.submitEvidence("s1", evidence);
    if (!r.ok) throw new Error(r.message);
    const ctl = new AbortController();
    ctl.abort();
    expect(await s.handler(s.ctx(r.preReviewId, null, ctl.signal).c)).toEqual({ defer: true });
    // 让路后放回 queued：同一份代码再交证据时会取代它（不会两次都跑、都送）。
    expect(s.repo.get(r.preReviewId)!.status).toBe("queued");
    expect(await s.handler(s.ctx(r.preReviewId).c)).toEqual({ done: true });
    expect(s.repo.get(r.preReviewId)!.status).toBe("done");
  });
  it("new evidence for the same commit replaces a pre-review that yielded", async () => {
    const s = setup();
    const a = await s.service.submitEvidence("s1", evidence);
    if (!a.ok) throw new Error(a.message);
    const ctl = new AbortController();
    ctl.abort();
    await s.handler(s.ctx(a.preReviewId, null, ctl.signal).c);
    const b = await s.service.submitEvidence("s1", evidence);
    if (!b.ok) throw new Error(b.message);
    expect(s.repo.get(a.preReviewId)).toMatchObject({ status: "skipped", detail: "superseded" });
    expect(s.cancelled).toEqual([1]);
  });
  it("a throw mid-run ends the pre-review as failed instead of leaving it running", async () => {
    const s = setup();
    const r = await s.service.submitEvidence("s1", evidence);
    if (!r.ok) throw new Error(r.message);
    const h = makePreReviewHandler({
      ...({} as RunnerDeps), repo: s.repo, now: () => 1, log: () => undefined, after: async () => undefined, deliver: async () => undefined,
      diff: async () => ({ base: "b", files: [], patches: new Map(), source: "git" }),
      policy: () => defaultPrPolicy(), profile: () => null, lessons: () => { throw new Error("db locked"); },
    });
    expect(await h(s.ctx(r.preReviewId).c)).toEqual({ done: true });
    expect(s.repo.get(r.preReviewId)).toMatchObject({ status: "failed", verdict: "error", detail: "error: db locked" });
  });
  it("flush retries a failed evidence pre-review and never sends a row twice", async () => {
    const s = setup({ guardOk: false });
    const r = await s.service.submitEvidence("s1", evidence);
    if (!r.ok) throw new Error(r.message);
    s.repo.update(r.preReviewId, { status: "failed", verdict: "error", detail: "diff unavailable", finishedAt: 1000 });
    s.setGuard(true);
    const stale = s.repo.get(r.preReviewId)!;
    await s.service.flush();
    s.deliverQueued();
    expect(s.sent).toHaveLength(1);
    expect(await s.service.deliver(stale)).toBe("already");
    expect(s.sent).toHaveLength(1);
  });
  it("a failed diff ends the pre-review as an error", async () => {
    const s = setup();
    const r = await s.service.submitEvidence("s1", evidence);
    if (!r.ok) throw new Error(r.message);
    const h = makePreReviewHandler({ ...({} as RunnerDeps), repo: s.repo, diff: async () => null, now: () => 1, log: () => undefined, after: async () => undefined, deliver: async () => undefined });
    await h(s.ctx(r.preReviewId).c);
    expect(s.repo.get(r.preReviewId)).toMatchObject({ status: "failed", verdict: "error", detail: "diff unavailable" });
  });
});

describe("PreReviewService.onPrSeen", () => {
  const pr = (s: ReturnType<typeof setup>, p: Partial<TicketPr> = {}): TicketPr => {
    const row = s.prs.link({ ticketKey: "T-1", url: "https://github.com/o/app/pull/4", slug: "o/app", repoId: null, number: 4, headBranch: "feat/x", state: "open", source: "branch", linkedAt: 1 }).pr;
    return { ...row, headSha: SHA, ...p };
  };
  it("manual and rerun reuse this ticket's session and worktree, not those of another ticket on the same code", async () => {
    const s = setup();
    const r = await s.service.submitEvidence("s1", evidence);
    if (!r.ok) throw new Error(r.message);
    // 同一份代码后来又挂在另一个 epic 的 ticket T-2 上交过一次（更新的一行）。
    const other = s.repo.insert({ ticketKey: "T-2", sessionId: "s-other", target: { repoSlug: "o/app", branch: "feat/x", headSha: SHA }, cwd: "/elsewhere", base: null, prId: null, trigger: "evidence", createdAt: 1500 });
    expect(other).toBeGreaterThan(r.preReviewId);
    const m = s.service.manual(pr(s))!;
    expect(s.repo.get(m)).toMatchObject({ ticketKey: "T-1", sessionId: "s1", cwd: "/w" });
    const again = s.service.rerun(r.preReviewId)!;
    expect(s.repo.get(again)).toMatchObject({ ticketKey: "T-1", sessionId: "s1", cwd: "/w" });
    // 证据也是这个 ticket 的那一次。
    expect(s.repo.evidenceOf(again).map((e) => e.sessionId)).toEqual(["s1", "s1"]);
  });
  it("attaches the PR to earlier work on the same commit and queues once per commit", async () => {
    const s = setup();
    const r = await s.service.submitEvidence("s1", evidence);
    if (!r.ok) throw new Error(r.message);
    const p = pr(s);
    expect(s.service.onPrSeen(p)).toBeNull();
    expect(s.repo.get(r.preReviewId)!.prId).toBe(p.id);
    const p2 = { ...p, headSha: "c".repeat(40) };
    const id = s.service.onPrSeen(p2);
    expect(id).not.toBeNull();
    expect(s.repo.get(id!)).toMatchObject({ trigger: "pr", prId: p.id, sessionId: "s1" });
    expect(s.service.onPrSeen(p2)).toBeNull();
  });
  it("queues a pr-triggered review per new sha, skips non-Shipherd PRs, and spreads a backlog (at most a few per window)", () => {
    const s = setup();
    const p = pr(s);
    const shas = ["c", "d", "e", "f"].map((c) => c.repeat(40));
    const ids = shas.map((headSha) => s.service.onPrSeen({ ...p, headSha }));
    expect(ids.slice(0, 3).every((i) => i !== null)).toBe(true);
    expect(ids[3]).toBeNull();
    expect(s.service.onPrSeen({ ...p, headSha: shas[0] })).toBeNull();
    expect(s.repo.get(ids[0]!)).toMatchObject({ trigger: "pr" });
    const other = setup({ shipherdPr: false });
    expect(other.service.onPrSeen({ ...pr(other), headSha: shas[0] })).toBeNull();
  });
  it("skips drafts, closed PRs and everything when pre-review is off; manual runs anyway", () => {
    const s = setup();
    expect(s.service.onPrSeen(pr(s, { isDraft: true }))).toBeNull();
    expect(s.service.onPrSeen({ ...pr(s), state: "merged" })).toBeNull();
    const off = setup({ enabled: false });
    expect(off.service.onPrSeen(pr(off))).toBeNull();
    expect(off.service.manual(pr(off))).not.toBeNull();
  });
  it("asks whether pre-review is on for this PR's / session's ticket (epic automation level, BTL-247)", async () => {
    const asked: (string | null | undefined)[] = [];
    const s = setup({ enabled: (k) => (asked.push(k), false) });
    expect(s.service.onPrSeen(pr(s))).toBeNull();
    expect((await s.service.submitEvidence("s1", {})).ok).toBe(false);
    expect(asked).toEqual(["T-1", "T-1"]);
  });
});

describe("pre-review switched off by the internal switch (BTL-308)", () => {
  const pr = (s: ReturnType<typeof setup>): TicketPr => ({ ...s.prs.link({ ticketKey: "T-1", url: "https://github.com/o/app/pull/4", slug: "o/app", repoId: null, number: 4, headBranch: "feat/x", state: "open", source: "branch", linkedAt: 1 }).pr, headSha: SHA });
  it("no entry queues one: evidence, a new PR commit, a manual run, a rerun", async () => {
    const on = setup();
    const r = await on.service.submitEvidence("s1", evidence);
    if (!r.ok) throw new Error(r.message);
    // 同一个库，开关关着重新起服务（重启后）。
    const s = setup({ allowed: false });
    const sub = await s.service.submitEvidence("s1", evidence);
    expect(sub.ok).toBe(false);
    expect(s.service.onPrSeen(pr(s))).toBeNull();
    expect(s.service.manual(pr(s))).toBeNull();
    expect(s.service.rerun(s.repo.insert({ ticketKey: "T-1", sessionId: "s1", target: { repoSlug: "o/app", branch: "feat/x", headSha: SHA }, cwd: "/w", base: null, prId: null, trigger: "evidence", createdAt: 1 }))).toBeNull();
    expect(s.jobs).toEqual([]);
    // 跑完没送的结果：flush 不再送。
    const fin = s.repo.insert({ ticketKey: "T-1", sessionId: "s1", target: { repoSlug: "o/app", branch: "feat/q", headSha: "e".repeat(40) }, cwd: "/w", base: null, prId: null, trigger: "evidence", createdAt: 1 });
    s.repo.update(fin, { status: "done", verdict: "clean", finishedAt: 999 });
    s.setGuard(false);
    await s.service.flush();
    expect(s.mailbox.queuedByRef(`prereview:${fin}`)).toBeFalsy();
    expect(s.sent).toEqual([]);
  });
  it("withdrawAll takes every queued and running one off the queue, keeps the rows as history and tells the waiting session", async () => {
    const s = setup();
    const a = await s.service.submitEvidence("s1", evidence);
    if (!a.ok) throw new Error(a.message);
    const b = s.repo.insert({ ticketKey: "T-1", sessionId: null, target: { repoSlug: "o/app", branch: "feat/y", headSha: "c".repeat(40) }, cwd: "/w", base: null, prId: null, trigger: "pr", createdAt: 900 });
    s.repo.update(b, { status: "running", startedAt: 950 });
    const done = s.repo.insert({ ticketKey: "T-1", sessionId: null, target: { repoSlug: "o/app", branch: "feat/z", headSha: "d".repeat(40) }, cwd: "/w", base: null, prId: null, trigger: "pr", createdAt: 800 });
    s.repo.update(done, { status: "done", verdict: "clean", finishedAt: 850 });
    // 信箱里还排着的旧结果、栈卡住提醒：停用后不再送。
    s.mailbox.send({ kind: "review", from: null, to: "s1", featureId: null, body: "old result", ref: `prereview:${done}` });
    s.mailbox.send({ kind: "review", from: null, to: "s1", featureId: null, body: "held", ref: `prereview-held:${done}` });
    expect(s.service.withdrawAll()).toBe(2);
    expect(s.mailbox.queuedByRef(`prereview:${done}`)).toBeFalsy();
    expect(s.mailbox.queuedByRef(`prereview-held:${done}`)).toBeFalsy();
    expect(s.repo.get(a.preReviewId)).toMatchObject({ status: "skipped", detail: "cancelled" });
    expect(s.repo.get(b)).toMatchObject({ status: "skipped", detail: "cancelled" });
    expect(s.repo.get(done)).toMatchObject({ status: "done", verdict: "clean" });
    expect(s.cancelled).toEqual([1]);
    expect(s.mailbox.queuedByRef(`prereview:${a.preReviewId}`)).toBeTruthy();
    expect(s.service.withdrawAll()).toBe(0);
  });
});

describe("runner helpers", () => {
  const hit = (p: Partial<CheckHitView>): CheckHitView => ({ id: 1, checkId: 1, checkKey: "k", repoSlug: null, file: "a.ts", line: null, stage: "edit", mode: "enforce", severity: "block", outcome: "fail", blocked: true, detail: "", sessionId: "s1", verdict: null, at: 1, ...p } as CheckHitView);
  it("summarizeHits keeps the latest outcome per check and file and skips false positives", () => {
    const out = summarizeHits([hit({ id: 1, at: 1 }), hit({ id: 2, at: 2, outcome: "resolved" }), hit({ id: 3, file: "b.ts" }), hit({ id: 4, checkKey: "fp", verdict: "false_positive" })]);
    expect(out).toEqual([{ checkKey: "k", name: "k", severity: "block", mode: "enforce", files: ["b.ts"], count: 1 }]);
  });
  it("verdictOf: must violations or enforced blocking failures make it violations", () => {
    const f = summarizeHits([hit({})]);
    expect(verdictOf([], f)).toBe("violations");
    expect(verdictOf([], summarizeHits([hit({ mode: "shadow" })]))).toBe("clean");
    expect(verdictOf([{ lessonId: 1, checkKey: null, file: "a", line: null, severity: "should", what: "", fix: "" }], [])).toBe("clean");
  });
});

describe("pre-review visibility and queue actions (BTL-271)", () => {
  it("submit_evidence tells the session its place in the queue and why the queue is stopped", async () => {
    const zh = setup({ lang: "zh", placeOf: () => ({ position: 3, ahead: 2, running: 2, reason: null, waiting: null }) });
    const r = await zh.service.submitEvidence("s1", evidence);
    expect(r.message).toContain("排在预审队列第 3 个（前面还有 2 个）");
    expect(r.message).toContain("现在有 2 个在跑");
    const paused = setup({ lang: "zh", placeOf: () => ({ position: 1, ahead: 0, running: 0, reason: "cost", waiting: null }) });
    expect((await paused.service.submitEvidence("s1", evidence)).message).toContain("预审现在停着（花费熔断了），恢复后才开始");
    const en = setup({ placeOf: () => ({ position: 2, ahead: 1, running: 1, reason: "memory", waiting: null }) });
    expect((await en.service.submitEvidence("s1", evidence)).message).toMatch(/number 2 in the pre-review queue \(1 ahead\); pre-review is paused right now \(memory is short\)/);
    // 马上就开跑了（不在排队里）
    const running = setup({ placeOf: () => null });
    expect((await running.service.submitEvidence("s1", evidence)).message).toContain("Shipherd is pre-reviewing it.");
  });

  it("cancel takes a queued pre-review off the queue and tells the waiting session", async () => {
    const s = setup();
    const r = await s.service.submitEvidence("s1", evidence);
    if (!r.ok) throw new Error(r.message);
    expect(s.service.cancel(r.preReviewId)).toEqual({ ok: true });
    expect(s.repo.get(r.preReviewId)).toMatchObject({ status: "skipped", detail: "cancelled" });
    expect(s.cancelled).toEqual([1]);
    expect(s.mailbox.queuedByRef(`prereview:${r.preReviewId}`)).toBeTruthy();
    expect(s.service.cancel(r.preReviewId)).toEqual({ ok: false, reason: "not_queued" });
    expect(s.service.cancel(999)).toEqual({ ok: false, reason: "not_found" });
  });

  it("cancelling a running pre-review: the runner neither puts it back nor writes its late result", async () => {
    const s = setup();
    const r = await s.service.submitEvidence("s1", evidence);
    if (!r.ok) throw new Error(r.message);
    const ctl = new AbortController();
    const { c } = s.ctx(r.preReviewId, null, ctl.signal);
    // 模型调用期间取消：中止信号、行改成 skipped
    let release!: () => void;
    const gate = new Promise<void>((res) => (release = res));
    const slow = makePreReviewHandler({ ...s.rd, exec: async (x) => (await gate, ok(x.task === "pre_review" ? { violations: [], summary: "late" } : { items: [] })) });
    const run = slow(c);
    await new Promise((res) => setTimeout(res, 0));
    expect(s.repo.get(r.preReviewId)).toMatchObject({ status: "running", startedAt: 2000 });
    expect(s.service.cancel(r.preReviewId)).toEqual({ ok: true });
    ctl.abort();
    release();
    await run;
    expect(s.repo.get(r.preReviewId)).toMatchObject({ status: "skipped", detail: "cancelled", summary: null });
  });

  it("a cancel that lands while the model runs drops the result even without the abort signal", async () => {
    const s = setup();
    const r = await s.service.submitEvidence("s1", evidence);
    if (!r.ok) throw new Error(r.message);
    let release!: () => void;
    const gate = new Promise<void>((res) => (release = res));
    const slow = makePreReviewHandler({ ...s.rd, exec: async (x) => (await gate, ok(x.task === "pre_review" ? { violations: [], summary: "late" } : { items: [] })) });
    const run = slow(s.ctx(r.preReviewId).c);
    await new Promise((res) => setTimeout(res, 0));
    s.service.cancel(r.preReviewId);
    release();
    expect(await run).toEqual({ done: true });
    expect(s.repo.get(r.preReviewId)).toMatchObject({ status: "skipped", summary: null });
    expect(s.after).toEqual([]);
  });

  it("the runner records the start time when it marks running and notifies at start and at the verdict", async () => {
    const s = setup();
    const r = await s.service.submitEvidence("s1", evidence);
    if (!r.ok) throw new Error(r.message);
    const before = s.changes();
    await s.handler(s.ctx(r.preReviewId).c);
    expect(s.repo.get(r.preReviewId)).toMatchObject({ status: "done", startedAt: 2000 });
    expect(s.changes() - before).toBeGreaterThanOrEqual(2);
  });

  it("a yielded pre-review goes back to the queue with no start time", async () => {
    const s = setup();
    const r = await s.service.submitEvidence("s1", evidence);
    if (!r.ok) throw new Error(r.message);
    const ctl = new AbortController();
    ctl.abort();
    expect(await s.handler(s.ctx(r.preReviewId, null, ctl.signal).c)).toEqual({ defer: true });
    expect(s.repo.get(r.preReviewId)).toMatchObject({ status: "queued", startedAt: null });
  });

  it("moveToFront moves the queued job; finished or unknown ones are refused", async () => {
    const s = setup();
    const r = await s.service.submitEvidence("s1", evidence);
    if (!r.ok) throw new Error(r.message);
    expect(s.service.moveToFront(r.preReviewId)).toEqual({ ok: true });
    expect(s.fronted).toEqual([1]);
    await s.handler(s.ctx(r.preReviewId).c);
    expect(s.service.moveToFront(r.preReviewId)).toEqual({ ok: false, reason: "not_queued" });
    expect(s.service.moveToFront(12345)).toEqual({ ok: false, reason: "not_found" });
  });

  it("startup sweep: a row left running whose job went back to the queue is queued again with no start time, and can move to the front", () => {
    const s = setup();
    const target = { repoSlug: "o/app", branch: "feat/x", headSha: SHA };
    const mk = (jobId: number | null) => {
      const id = s.repo.insert({ ticketKey: "T-1", sessionId: "s1", target, cwd: "/w", base: null, prId: null, trigger: "evidence", createdAt: 1 });
      s.repo.update(id, { status: "running", startedAt: 500, jobId });
      return id;
    };
    // 上次退出时：任务被 resetRunning 放回排队、行没来得及改；一条任务还在跑（这次启动刚取走）；一条任务没了。
    const requeued = mk(7);
    const live = mk(8);
    const gone = mk(9);
    const before = s.changes();
    s.service.sweep((jobId) => (jobId === 7 ? "queued" : jobId === 8 ? "running" : null));
    expect(s.repo.get(requeued)).toMatchObject({ status: "queued", startedAt: null });
    expect(s.repo.get(live)).toMatchObject({ status: "running", startedAt: 500 });
    expect(s.repo.get(gone)).toMatchObject({ status: "failed", verdict: "error", detail: "interrupted" });
    expect(s.changes()).toBeGreaterThan(before);
    expect(s.service.moveToFront(requeued)).toEqual({ ok: true });
    expect(s.fronted).toEqual([7]);
  });

  it("moveToFront goes by the job even while the row still says running (the queue refuses a job that really runs)", () => {
    const s = setup();
    const id = s.repo.insert({ ticketKey: "T-1", sessionId: "s1", target: { repoSlug: "o/app", branch: "feat/x", headSha: SHA }, cwd: "/w", base: null, prId: null, trigger: "evidence", createdAt: 1 });
    s.repo.update(id, { status: "running", startedAt: 500, jobId: 3 });
    expect(s.service.moveToFront(id)).toEqual({ ok: true });
    expect(s.fronted).toEqual([3]);
  });
});

describe("pre-review input quality (BTL-297)", () => {
  const many = (n: number) => Array.from({ length: n }, (_, i) => lesson(100 + i, `rule ${100 + i}`));
  const answer = (violations: unknown[] = [], summary = "fine") => ok({ violations, summary });
  const promptOf = (x: { prompt: string }) => x.prompt;

  async function start(s: ReturnType<typeof setup>) {
    const r = await s.service.submitEvidence("s1", evidence);
    if (!r.ok) throw new Error(r.message);
    return r.preReviewId;
  }

  it("gives every applicable rule, in batches of 80, one model call at a time, and merges the findings", async () => {
    const s = setup();
    const id = await start(s);
    const calls: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const exec: ExecRun = async (x) => {
      if (x.task !== "pre_review") return ok({ items: [] });
      calls.push(promptOf(x));
      maxInFlight = Math.max(maxInFlight, ++inFlight);
      await new Promise((res) => setTimeout(res, 1));
      inFlight--;
      // 第三批里的规矩被报了。
      return calls.length === 3 ? answer([{ lessonId: 265, checkKey: null, file: "src/a.ts", line: 2, severity: "must", what: "late rule broken", fix: "fix it" }], "One must.") : answer();
    };
    const h = makePreReviewHandler({
      ...s.rd, exec, lessons: () => many(170),
      checks: () => ({ absent: null, hits: [] }),
      repoRules: async () => ({ rules: [{ id: "CLAUDE.md#3", source: "CLAUDE.md", text: "Sort imports", paths: [] }], omitted: 0 }),
      ticketDescription: (k) => (k === "T-1" ? "AC: the export button works offline" : null),
    });
    expect(await h(s.ctx(id).c)).toEqual({ done: true });
    expect(calls).toHaveLength(3);
    expect(maxInFlight).toBe(1);
    expect(calls[0]).toContain("batch 1 of 3: rules 1–80 of 170");
    expect(calls[2]).toContain("batch 3 of 3: rules 161–170 of 170");
    expect(calls[2]).toContain("id=265");
    // 仓库规矩只在第一批；ticket 描述每批都有。
    expect(calls[0]).toContain("repoRule=CLAUDE.md#3: Sort imports");
    expect(calls[1]).not.toContain("repoRule=CLAUDE.md#3");
    expect(calls[0]).toContain("## Check results");
    expect(calls[1]).not.toContain("## Check results");
    for (const c of calls) expect(c).toContain("AC: the export button works offline");
    const row = s.repo.get(id)!;
    expect(row.lessonIds).toHaveLength(170);
    expect(row).toMatchObject({ status: "done", verdict: "violations", summary: "One must.", detail: "170 rules reviewed in 3 batches" });
    expect(row.violations.map((v) => v.lessonId)).toEqual([265]);
  });

  it("one failed batch fails the whole pre-review instead of passing on the batches that answered", async () => {
    const s = setup();
    const id = await start(s);
    let n = 0;
    const exec: ExecRun = async (x) => (x.task !== "pre_review" ? ok({ items: [] }) : ++n === 2 ? { ok: false, reason: "timeout", message: "slow", limit: null, stderr: "", result: null, rawText: null, route } : answer());
    await makePreReviewHandler({ ...s.rd, exec, lessons: () => many(100) })(s.ctx(id).c);
    expect(s.repo.get(id)).toMatchObject({ status: "failed", verdict: "error", detail: "batch 2/2: timeout: slow" });
  });

  it("yielding between batches keeps the finished batches in the checkpoint and does not call them again", async () => {
    const s = setup();
    const id = await start(s);
    const ctl = new AbortController();
    let n = 0;
    const exec: ExecRun = async (x) => {
      if (x.task !== "pre_review") return ok({ items: [] });
      n++;
      ctl.abort(); // 第一批跑完就让路
      return answer([{ lessonId: 100, checkKey: null, file: "src/a.ts", line: 1, severity: "should", what: "first batch", fix: "x" }], "First.");
    };
    const h = makePreReviewHandler({ ...s.rd, exec, lessons: () => many(100) });
    const first = s.ctx(id, null, ctl.signal);
    expect(await h(first.c)).toEqual({ defer: true });
    expect(n).toBe(1);
    const cp = first.saved.at(-1) as { reviews: unknown[] };
    expect(cp.reviews).toHaveLength(1);
    n = 0;
    expect(await h(s.ctx(id, cp).c)).toEqual({ done: true });
    expect(n).toBe(1);
    expect(s.repo.get(id)!.violations.map((v) => v.what)).toEqual(["first batch"]);
  });

  it("a saved batch is reused only when everything it was given is the same (rule text included)", async () => {
    const s = setup();
    const id = await start(s);
    const ctl = new AbortController();
    let n = 0;
    const exec: ExecRun = async (x) => (x.task === "pre_review" ? (n++, ctl.abort(), answer([], `call ${n}`)) : ok({ items: [] }));
    const first = s.ctx(id, null, ctl.signal);
    expect(await makePreReviewHandler({ ...s.rd, exec })(first.c)).toEqual({ defer: true });
    const cp = first.saved.at(-1);
    // 同样的输入：不重调。
    const same = { ...s.rd, exec: (async (x) => (x.task === "pre_review" ? (n++, answer([], "again")) : ok({ items: [] }))) as ExecRun };
    n = 0;
    const s2 = setup();
    const id2 = await start(s2);
    expect(await makePreReviewHandler({ ...same, repo: s2.repo, deliver: s2.rd.deliver })(s2.ctx(id2, cp).c)).toEqual({ done: true });
    expect(n).toBe(0);
    expect(s2.repo.get(id2)!.summary).toBe("call 1");
    // 规矩原文改了（id 没变）：重调。
    n = 0;
    expect(await makePreReviewHandler({ ...same, lessons: () => [lesson(7, "EDITED rule text")] })(s.ctx(id, cp).c)).toEqual({ done: true });
    expect(n).toBe(1);
    expect(s.repo.get(id)!.summary).toBe("again");
  });

  it("a cancel between batches stops before the next model call", async () => {
    const s = setup();
    const id = await start(s);
    let n = 0;
    const exec: ExecRun = async (x) => {
      if (x.task !== "pre_review") return ok({ items: [] });
      n++;
      s.service.cancel(id);
      return answer();
    };
    expect(await makePreReviewHandler({ ...s.rd, exec, lessons: () => many(200) })(s.ctx(id).c)).toEqual({ done: true });
    expect(n).toBe(1);
    expect(s.repo.get(id)).toMatchObject({ status: "skipped", summary: null });
  });

  it("records the concrete model claude reports, and accepts a finding against a repo rule", async () => {
    const s = setup();
    const id = await start(s);
    const exec: ExecRun = async (x) =>
      x.task !== "pre_review"
        ? ok({ items: [] })
        : { ...answer([{ lessonId: null, checkKey: null, repoRule: "CLAUDE.md#3", file: "src/a.ts", line: 1, severity: "must", what: "imports unsorted", fix: "sort" }]), result: { model: "claude-opus-5-5" } as never };
    const h = makePreReviewHandler({ ...s.rd, exec, repoRules: async () => ({ rules: [{ id: "CLAUDE.md#3", source: "CLAUDE.md", text: "Sort imports", paths: [] }], omitted: 0 }) });
    await h(s.ctx(id).c);
    const row = s.repo.get(id)!;
    expect(row.model).toBe("claude-opus-5-5");
    expect(row.violations).toEqual([expect.objectContaining({ repoRule: "CLAUDE.md#3", severity: "should", lessonText: "Sort imports" })]);
    // 仓库规矩最多 should：不把结论变成 violations。
    expect(row.verdict).toBe("clean");
  });

  it("unreadable repo rules are logged and the pre-review still runs", async () => {
    const s = setup();
    const id = await start(s);
    const logs: string[] = [];
    await makePreReviewHandler({ ...s.rd, repoRules: async () => { throw new Error("EACCES"); }, log: (m) => void logs.push(m) })(s.ctx(id).c);
    expect(s.repo.get(id)).toMatchObject({ status: "done", verdict: "clean" });
    expect(logs.some((l) => l.includes("repo rules unreadable"))).toBe(true);
  });
});
