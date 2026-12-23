/**
 * BTL-313：epic 换了总控以后，子 session 的汇报、回复要到现任总控，现任能管前任开的 session。
 * 会话表、SessionService、控制入口、信箱、汇报都是真的，只有终端和 claude 是假的。
 */
import { describe, expect, it } from "vitest";
import { InboxRepo } from "../db/inbox-repo";
import { FeaturesRepo } from "../db/features-repo";
import { SessionMessagesRepo } from "../db/session-messages-repo";
import { SessionsRepo } from "../db/sessions-repo";
import { SettingsRepo } from "../db/settings-repo";
import { TicketsRepo } from "../db/tickets-repo";
import { InboxService } from "../inbox/inbox-service";
import { Mailbox } from "../mailbox/mailbox";
import { roleSuccessor } from "../sessions/coordinator-role";
import { PtyManager } from "../sessions/pty-manager";
import { SessionService } from "../sessions/session-service";
import { fakePtyFactory, makeRepo, memDb, tempDir } from "../test-utils";
import { FeatureService } from "../tickets/feature-service";
import { TicketService } from "../tickets/ticket-service";
import { controlHandler } from "./control-handler";

async function setup() {
  const db = memDb();
  const tickets = new TicketsRepo(db);
  const sessions = new SessionsRepo(db);
  const settings = new SettingsRepo(db);
  const features = new FeaturesRepo(db);
  const ticketService = new TicketService({ tickets, features, settings, now: () => 1, workspacesDir: tempDir("shipherd-ws-") });
  const featureService = new FeatureService({ features, tickets, now: () => 1 });
  const { factory } = fakePtyFactory();
  let clock = 1_000;
  const pty = new PtyManager(factory, { data: () => undefined, exit: () => undefined }, () => ++clock);
  let n = 0;
  const sessionService = new SessionService({
    tickets, sessions, settings, ticketService, pty, features,
    ready: async () => undefined,
    transcriptExists: () => true,
    transcriptState: () => "present",
    claude: () => ({ path: "/bin/claude", pathValue: "/bin" }),
    newId: () => `s-${++n}`,
    now: () => ++clock,
    platform: "darwin",
    baseEnv: {},
  });
  const repo = makeRepo();
  const feature = await featureService.create({ name: "login", repoPaths: [repo] });
  await ticketService.create({ key: "DMS-1", featureId: feature.id, repoPaths: [repo], workMode: "worktree" });

  const delivered: { term: string; text: string }[] = [];
  const replies = new Map<string, { id: string; text: string; at: number }>();
  const messages = new SessionMessagesRepo(db);
  const termOf = (id: string) => sessionService.termIdOf(sessions.head(id)?.id ?? id);
  const mailbox = new Mailbox({
    repo: messages, root: tempDir("shipherd-mb-"),
    head: (id) => sessions.head(id), termOf, openTerms: () => pty.openIds(),
    check: (id) => {
      const term = termOf(id);
      return term === null ? { ok: false, block: "closed" } : { ok: true, termId: term, headId: sessions.head(id)!.id };
    },
    recheckAfter: () => () => true,
    deliver: async (term, text) => (delivered.push({ term, text }), "sent"),
    canInterrupt: () => false, interrupt: () => undefined, interruptRecheck: () => () => true,
    lastReply: (id) => replies.get(sessions.head(id)?.id ?? id) ?? null,
    nameOf: (id) => id ?? "Shipherd",
    successor: (to) => roleSuccessor(sessions, (role) => sessionService.currentCoordinator(role), to),
    notify: () => undefined, now: () => ++clock, log: () => undefined,
  });
  const inbox = new InboxService({
    repo: new InboxRepo(db), head: (id) => sessions.head(id), ticket: (k) => tickets.get(k),
    termOf, refreshing: () => false,
    openHeads: () => pty.openIds().flatMap((t) => sessions.head(t) ?? []),
    mailbox,
    latestCoordinator: ({ feature: f }) => sessions.listFeatureCoordinators(f).find((s) => !s.replacedBy && !s.dismissed)?.id ?? null,
    notify: () => undefined, now: () => ++clock, log: () => undefined,
  });
  const killed: string[] = [];
  const handle = controlHandler({
    tickets, sessions, features, ticketService, sessionService, mailbox,
    activity: (id) => ({ sessionId: id, kind: "waiting", detail: null, background: false, startedAt: null, lastOutputAt: 1, stuck: null, reason: null, action: null, lastOutput: [] }),
    activityOutput: async () => "",
    submit: async () => "sent" as const,
    notify: () => undefined,
    kill: (t) => void (killed.push(t), pty.kill(t)),
    screenNeedsUser: () => false,
    lastReply: () => null,
  });
  const openCoordinator = async (id?: string) => {
    if (id) sessions.insertIfAbsent({ id, ticketKey: null, cwd: feature.workspaceDir, origin: "shipherd", createdAt: ++clock, coordinator: true, featureId: feature.id });
    const r = await sessionService.openFeature({ featureId: feature.id, ...(id && { sessionId: id }) });
    if (!r.ok) throw new Error(r.reason);
    return r.termId;
  };
  const send = (from: string | null, session: string, text: string) => handle({ v: 1, featureId: feature.id, from, op: "send_message", session, text });
  const end = (from: string, session: string) => handle({ v: 1, featureId: feature.id, from, op: "end_session", session, reason: "done" });
  const textTo = (term: string) => delivered.filter((d) => d.term === term).map((d) => d.text).join("\n");
  const flush = () => new Promise((r) => setImmediate(r));
  return { sessions, sessionService, pty, mailbox, messages, inbox, replies, delivered, killed, feature, openCoordinator, send, end, textTo, flush, now: () => ++clock };
}

/** A 开着，A 开了子 session S。 */
async function withChild() {
  const w = await setup();
  const a = await w.openCoordinator();
  const started = await w.sessionService.open({ ticketKey: "DMS-1" }, { spawnedBy: a });
  if (!started.ok) throw new Error("no child");
  const s = started.termId;
  w.sessions.insertIfAbsent({ id: s, ticketKey: "DMS-1", cwd: "/w", origin: "shipherd", createdAt: w.now(), spawnedBy: a });
  w.sessions.setWaiting(s, true, w.now());
  w.sessions.setWaiting(a, true, w.now());
  return { ...w, a, s };
}

describe.each([["A still open", false], ["A closed", true]])("a new coordinator B takes over (%s)", (_name, closeA) => {
  it("S's report and reply reach B, B can message and end S, and mail A never got moves over", async () => {
    const w = await withChild();
    // A 给 S 一条指示，S 还没回复。
    expect((await w.send(w.a, w.s, "do the thing")).ok).toBe(true);
    await w.flush();
    // A 信箱里还有一条没送到的通知。
    const stuck = w.mailbox.send({ kind: "ci", from: null, to: w.a, featureId: w.feature.id, body: "CI-RED-NOTICE", hold: true });
    if (closeA) w.pty.kill(w.a);
    const b = await w.openCoordinator("coord-b");
    w.sessions.setWaiting(b, true, w.now());

    const head = w.sessions.head(w.s)!;
    w.inbox.report(head, "REPORT-DONE", "done");
    w.replies.set(w.s, { id: "r1", text: "REPLY-TEXT", at: w.now() + 1 });
    await w.mailbox.stopped(w.s);
    // 两拍：上一批正在往里贴时，改投过来的等下一拍。
    for (let i = 0; i < 2; i++) {
      await w.mailbox.tick();
      await w.flush();
    }

    const got = w.textTo(b);
    expect(got).toContain("REPORT-DONE");
    expect(got).toContain("REPLY-TEXT");
    expect(got).toContain("CI-RED-NOTICE");
    expect(w.messages.get(stuck.id)).toMatchObject({ toSession: b, status: "delivered" });
    expect(w.textTo(w.a)).not.toContain("REPORT-DONE");

    expect((await w.send(b, w.s, "FROM-B")).ok).toBe(true);
    await w.flush();
    expect(w.textTo(w.s)).toContain("FROM-B");
    w.sessions.setWaiting(w.s, true, w.now());
    const ended = await w.end(b, w.s);
    expect(ended).toEqual({ v: 1, ok: true, value: { ended: true } });
    expect(w.killed).toEqual([w.s]);
  });
});

describe.each([["clear"], ["resume"]] as const)("after the coordinator terminal does /%s", (source) => {
  it("it can still message the earlier children and their replies come back", async () => {
    const w = await withChild();
    // 终端里换到一段新对话（/clear 出来的，或者 /resume 到同一个工作区里另一段）。
    w.sessions.insertIfAbsent({ id: "next", ticketKey: null, cwd: w.feature.workspaceDir, origin: "shipherd", createdAt: w.now() });
    w.sessions.setReplacedBy(w.a, "next", source);
    w.sessions.setWaiting("next", true, w.now());
    expect((await w.send(w.a, w.s, "AFTER-SWITCH")).ok).toBe(true);
    await w.flush();
    expect(w.textTo(w.s)).toContain("AFTER-SWITCH");
    w.replies.set(w.s, { id: "r1", text: "REPLY-AFTER", at: w.now() + 1 });
    await w.mailbox.stopped(w.s);
    await w.mailbox.tick();
    await w.flush();
    expect(w.textTo(w.a)).toContain("REPLY-AFTER");
  });
});

describe("a coordinator that cannot send is told why and what to do", () => {
  it("terminal closed; switched to a conversation that is not the coordinator; unknown caller", async () => {
    const w = await withChild();
    expect(await w.send(null, w.s, "x")).toMatchObject({ ok: false, error: expect.stringContaining("认不出") });
    w.sessions.insertIfAbsent({ id: "other", ticketKey: "DMS-1", cwd: "/w", origin: "shipherd", createdAt: w.now() });
    w.pty.kill(w.a);
    expect(await w.send(w.a, w.s, "x")).toMatchObject({ ok: false, error: expect.stringContaining("打开总控") });
    w.sessions.setReplacedBy(w.a, "other", "resume");
    expect(await w.send(w.a, w.s, "x")).toMatchObject({ ok: false, error: expect.stringContaining("不是 epic「login」的总控") });
  });
});
