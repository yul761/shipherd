import { resultForSession } from "../prereview/delivery";
import { describe, expect, it } from "vitest";
import { parseControlRequest } from "../../shared/control";
import type { PreReviewView } from "../../shared/prereview";
import type { Session } from "../../shared/types";
import { controlHandler, type ControlHandlerDeps } from "./control-handler";

const session = (id: string, o: Partial<Session> = {}): Session => ({
  id, ticketKey: null, cwd: "/w", origin: "shipherd", gitBranch: null, firstPrompt: null, lastActivityAt: null, waitingForInput: false, replacedBy: null,
  dismissed: false, createdAt: 1, repoId: null, coordinator: false, spawnedBy: null, featureId: null, fixesSession: null, model: null, shipherd: false, lessonRunId: null, ...o,
});

const VIEW: PreReviewView = {
  id: 5, ticketKey: "BTL-1", sessionId: "s", target: { repoSlug: "o/r", branch: "b", headSha: "a".repeat(40) }, base: "main", prId: null, trigger: "evidence",
  status: "done", verdict: "violations", summary: null, detail: null, files: [{ path: "src/a.ts", added: 1, deleted: 0, binary: false }], lessonIds: [3], checks: null,
  violations: [{ lessonId: 3, checkKey: null, file: "src/a.ts", line: 4, severity: "must", what: "no error handling", fix: "wrap it", lessonText: "SECRET RULE TEXT" }],
  evidence: [{ id: 1, preReviewId: 5, prId: null, kind: "check", category: "test", name: "unit", command: "pnpm test", claimed: "pass", summary: "ok", verified: "rerun_pass", verifyDetail: "pnpm test", rerunOutput: null, createdAt: 1, verifiedAt: 2 }],
  missingEvidence: [{ category: "lint", state: "missing", detail: "" }], shouldAnswers: [], model: "m", deliveredAt: null, createdAt: 1, finishedAt: 3,
};

function setup(heads: Record<string, Session>, withPreReview = true) {
  const submitted: [string, unknown][] = [];
  const ats: [string, unknown][] = [];
  const handle = controlHandler({
    tickets: { get: (key: string) => ({ key, archivedAt: key === "OLD-1" ? 5 : null }) } as unknown as ControlHandlerDeps["tickets"],
    ticketService: {} as never, sessionService: {} as never,
    sessions: { head: (id: string) => heads[id] ?? null } as unknown as ControlHandlerDeps["sessions"],
    kill: () => undefined, screenNeedsUser: () => false, submit: async () => "sent", notify: () => undefined,
    ...(withPreReview && {
      preReview: {
        submit: async (sid, raw) => (submitted.push([sid, raw]), sid === "dirty" ? { ok: false, message: "commit first" } : { ok: true, message: "queued aaaaaaa" }),
        latest: (sid, at) => (ats.push(["latest", at]), sid === "new" ? VIEW : null),
        respond: (sid, raw, at) => (submitted.push([sid, raw]), ats.push(["respond", at]), sid === "new" ? { ok: true, message: "recorded" } : { ok: false, message: "no pre-review" }),
      },
    }),
  });
  return { handle, submitted, ats };
}

describe("submit_evidence and pre_review_result (ws-g)", () => {
  it("parses both requests; evidence must be an object", () => {
    expect(parseControlRequest({ v: 1, ticketKey: "BTL-1", from: "s", op: "pre_review_result" })).toEqual({ v: 1, ticketKey: "BTL-1", from: "s", op: "pre_review_result" });
    expect(parseControlRequest({ v: 1, ticketKey: "BTL-1", from: "s", op: "submit_evidence", evidence: { checks: [] } })).toMatchObject({ op: "submit_evidence", evidence: { checks: [] } });
    expect(parseControlRequest({ v: 1, ticketKey: "BTL-1", from: "s", op: "submit_evidence", evidence: [] })).toBeNull();
    expect(parseControlRequest({ v: 1, ticketKey: "BTL-1", from: "s", op: "submit_evidence" })).toBeNull();
    expect(parseControlRequest({ v: 1, shipherd: true, from: "b", op: "pr_assessment", pr: "12" })).toEqual({ v: 1, shipherd: true, from: "b", op: "pr_assessment", pr: "12" });
    expect(parseControlRequest({ v: 1, shipherd: true, from: "b", op: "pr_assessment" })).toBeNull();
  });

  it("submits for the head of the calling session and passes the message back", async () => {
    const child = session("new", { ticketKey: "BTL-1" });
    const { handle, submitted } = setup({ old: child, new: child, dirty: session("dirty", { ticketKey: "BTL-1" }) });
    expect(await handle({ v: 1, ticketKey: "BTL-1", from: "old", op: "submit_evidence", evidence: { checks: [] } })).toEqual({ v: 1, ok: true, value: { note: "queued aaaaaaa" } });
    expect(await handle({ v: 1, ticketKey: "BTL-1", from: "dirty", op: "submit_evidence", evidence: {} })).toEqual({ v: 1, ok: false, error: "commit first" });
    expect(submitted).toEqual([["new", { checks: [] }], ["dirty", {}]]);
  });

  it("gives the latest result without the rule text or the file list", async () => {
    const child = session("new", { ticketKey: "BTL-1" });
    const { handle } = setup({ new: child, other: session("other", { ticketKey: "BTL-1" }) });
    const r = await handle({ v: 1, ticketKey: "BTL-1", from: "new", op: "pre_review_result" });
    expect(r.ok).toBe(true);
    const v = (r as { value: Record<string, unknown> }).value;
    expect(v).toMatchObject({
      id: 5, commit: "aaaaaaa", status: "done", verdict: "violations",
      violations: [{ where: "src/a.ts:4", severity: "must", what: "no error handling", fix: "wrap it" }],
      evidence: [{ kind: "check", category: "test", name: "unit", verified: "rerun_pass" }],
    });
    expect((v.missing as string[])[0]).toContain("lint");
    expect(JSON.stringify(v)).not.toContain("SECRET RULE TEXT");
    expect(v).not.toHaveProperty("files");
    expect(await handle({ v: 1, ticketKey: "BTL-1", from: "other", op: "pre_review_result" })).toMatchObject({ ok: false });
  });

  it("refuses unknown callers, callers from another ticket, archived tickets, and when pre-review is not wired", async () => {
    const heads = { t: session("t", { ticketKey: "BTL-1" }) };
    const { handle, submitted } = setup(heads);
    const req = { op: "submit_evidence" as const, evidence: {} };
    expect(await handle({ v: 1, ticketKey: "BTL-1", from: null, ...req })).toMatchObject({ ok: false });
    expect(await handle({ v: 1, ticketKey: "BTL-1", from: "ghost", ...req })).toMatchObject({ ok: false });
    expect(await handle({ v: 1, ticketKey: "BTL-2", from: "t", ...req })).toMatchObject({ ok: false });
    expect(await handle({ v: 1, ticketKey: "OLD-1", from: "t", ...req })).toMatchObject({ ok: false });
    expect(submitted).toEqual([]);
    expect(await setup(heads, false).handle({ v: 1, ticketKey: "BTL-1", from: "t", ...req })).toMatchObject({ ok: false });
  });

  it("passes should answers for the head of the calling session; another ticket's session is refused (BTL-296)", async () => {
    const child = session("new", { ticketKey: "BTL-1" });
    const { handle, submitted } = setup({ old: child, new: child, x: session("x", { ticketKey: "BTL-2" }) });
    const answers = [{ item: "S1", status: "fixed" }];
    expect(parseControlRequest({ v: 1, ticketKey: "BTL-1", from: "old", op: "pre_review_respond", answers })).toEqual({ v: 1, ticketKey: "BTL-1", from: "old", op: "pre_review_respond", answers });
    expect(parseControlRequest({ v: 1, ticketKey: "BTL-1", from: "old", op: "pre_review_respond", answers: {} })).toBeNull();
    expect(await handle({ v: 1, ticketKey: "BTL-1", from: "old", op: "pre_review_respond", answers })).toEqual({ v: 1, ok: true, value: { note: "recorded" } });
    expect(await handle({ v: 1, ticketKey: "BTL-1", from: "x", op: "pre_review_respond", answers })).toMatchObject({ ok: false });
    expect(submitted).toEqual([["new", { answers }]]);
  });

  it("passes the pre-review number and sha on to result and respond (BTL-296 follow-up)", async () => {
    const child = session("new", { ticketKey: "BTL-1" });
    const { handle, ats } = setup({ new: child });
    await handle({ v: 1, ticketKey: "BTL-1", from: "new", op: "pre_review_result", id: 9 });
    await handle({ v: 1, ticketKey: "BTL-1", from: "new", op: "pre_review_respond", answers: [], id: 9, sha: "abcdef1" });
    expect(ats).toEqual([["latest", { sha: undefined, id: 9 }], ["respond", { sha: "abcdef1", id: 9 }]]);
  });

  it("lists should items with their number and answer, apart from must violations (BTL-296)", () => {
    const v = resultForSession({
      ...VIEW, verdict: "clean",
      violations: [
        { lessonId: null, checkKey: null, file: "a.ts", line: 1, severity: "should", what: "s1", fix: "" },
        { lessonId: null, checkKey: null, file: "b.ts", line: 2, severity: "must", what: "m", fix: "" },
        { lessonId: null, checkKey: null, file: "c.ts", line: null, severity: "should", what: "s2", fix: "do x" },
      ],
      shouldAnswers: [{ item: 2, status: "declined", reason: "later ticket", answeredAt: 4 }],
    }, "en");
    expect(v.violations).toEqual([{ where: "b.ts:2", severity: "must", what: "m", fix: null }]);
    expect(v.should).toEqual([
      { item: "S1", where: "a.ts:1", what: "s1", fix: null, answer: null },
      { item: "S2", where: "c.ts", what: "s2", fix: "do x", answer: { status: "declined", reason: "later ticket" } },
    ]);
    expect(v.shouldUnanswered).toEqual(["S1"]);
  });
});
