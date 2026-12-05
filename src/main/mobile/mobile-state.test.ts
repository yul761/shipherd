import { describe, expect, it } from "vitest";
import { MAX_PLAINTEXT_BYTES } from "../../shared/mobile-protocol";
import type { InboxItemView, NowRow, NowView } from "../../shared/types";
import { buildMobileState, fitState, openQuestions, rowStatus, type StateLabels } from "./mobile-state";

const labels: StateLabels = { coordinator: (e) => `coord ${e}`, shipherd: "Shipherd", fix: "fix" };

const row = (o: Partial<NowRow> = {}): NowRow => ({
  sessionId: "s1", ticketKey: "BTL-1", title: "Title", repo: null, coordinator: false, where: null, activity: null, working: false, recent: [],
  mergeQueued: false, needsYou: null, refreshing: null, decisions: 0, prs: [], idle: true, since: null, target: { page: "ticket", key: "BTL-1", sessionId: "s1" }, ...o,
});

const decision = (o: Partial<InboxItemView> = {}): InboxItemView => ({
  id: 1, kind: "decision", sessionId: "s1", role: "ticket", ticketKey: "BTL-1", featureId: 3, repo: null, text: "Ship?", options: ["yes"], context: null,
  reportKind: null, answer: null, createdAt: 10, open: true, target: { page: "ticket", key: "BTL-1", sessionId: "s1" }, ...o,
});

const view = (rows: NowRow[], o: Partial<NowView> = {}): NowView => ({
  notices: [], features: [{ id: 3, name: "Mobile", rows, counts: { active: 0, needsYou: 0, stuck: 0 } }], shipherd: null, running: 0, memory: [], merges: [], ...o,
});

describe("buildMobileState", () => {
  it("lists only unanswered questions, newest first, with who asked and the ticket title", () => {
    const s = buildMobileState(
      [
        decision({ id: 1, createdAt: 10 }),
        decision({ id: 2, createdAt: 20, role: "feature_coordinator", ticketKey: null, sessionId: "c" }),
        // 卡片上答了、还没送进终端：不算待你决定
        decision({ id: 3, createdAt: 30, answer: "yes" }),
        decision({ id: 4, createdAt: 40, role: "shipherd", ticketKey: null, featureId: null }),
      ],
      view([row()]),
      100,
      labels,
    );
    expect(s.questions.map((q) => [q.id, q.who, q.title])).toEqual([[4, "Shipherd", null], [2, "coord Mobile", null], [1, "BTL-1", "Title"]]);
  });

  it("maps rows to statuses, keeps PRs, skips rows without a session, and counts like the desktop", () => {
    const s = buildMobileState(
      [],
      view([
        row({ sessionId: "a", decisions: 2 }),
        row({ sessionId: "b", activity: { stuck: true, reason: "loop" } as NowRow["activity"], needsYou: "loop" }),
        row({ sessionId: "c", working: true, prs: [{ number: 7, state: "open", ci: "failing" } as NowRow["prs"][number]] }),
        row({ sessionId: null, ticketKey: "BTL-9" }),
      ], { running: 1, shipherd: row({ sessionId: "sh", ticketKey: null, title: null, coordinator: true }) }),
      100,
      labels,
    );
    expect(s.now.rows.map((r) => [r.sessionId, r.who, r.status, r.epic])).toEqual([
      ["sh", "Shipherd", "idle", null],
      ["a", "BTL-1", "needs_you", "Mobile"],
      ["b", "BTL-1", "stuck", "Mobile"],
      ["c", "BTL-1", "working", "Mobile"],
    ]);
    expect(s.now.rows[3]!.prs).toEqual([{ number: 7, state: "open", ci: "failing" }]);
    expect(s.now.counts).toEqual({ running: 1, needsYou: 3, stuck: 1 });
  });

  it("row statuses follow the documented order", () => {
    expect(rowStatus(row({ hibernated: "memory" as NowRow["hibernated"], decisions: 1 }))).toBe("hibernated");
    expect(rowStatus(row({ needsYou: "approve?" }))).toBe("needs_you");
    expect(rowStatus(row({ activity: { stuck: false, limit: { kind: "usage" } } as unknown as NowRow["activity"] }))).toBe("limited");
    expect(rowStatus(row({ refreshing: "handoff" }))).toBe("waiting");
    expect(rowStatus(row({ mergeQueued: true }))).toBe("waiting");
    expect(rowStatus(row())).toBe("idle");
  });
});

describe("fitState", () => {
  it("leaves a small state alone", () => {
    const s = buildMobileState([decision()], view([row()]), 1, labels);
    expect(fitState(s)).toBe(s);
    expect(s.now.truncated).toBe(false);
  });

  it("drops calm rows first, then the rest, and says it was truncated", () => {
    const big = "x".repeat(3000);
    const rows = Array.from({ length: 30 }, (_, i) => row({ sessionId: `s${i}`, title: big, needsYou: i % 10 === 0 ? "look" : null }));
    const s = buildMobileState([decision()], view(rows), 1, labels);
    expect(s.now.truncated).toBe(true);
    expect(new TextEncoder().encode(JSON.stringify(s)).length).toBeLessThan(MAX_PLAINTEXT_BYTES);
    // 需要你的三行都还在
    expect(s.now.rows.filter((r) => r.status === "needs_you").length).toBe(3);
    expect(s.questions.length).toBe(1);
  });

  it("a single question too big on its own is shortened, never dropped; its options stay word for word", () => {
    const options = Array.from({ length: 20 }, (_, i) => String(i).padStart(2, "0") + "选".repeat(498));
    const s = buildMobileState([decision({ text: "问".repeat(4000), context: "景".repeat(4000), options })], view([row()]), 1, labels);
    expect(s.questions.length).toBe(1);
    expect(s.questions[0]!.options).toEqual(options);
    expect(s.questions[0]!.question.length).toBeGreaterThan(0);
    expect(new TextEncoder().encode(JSON.stringify(s)).length).toBeLessThan(MAX_PLAINTEXT_BYTES);
    expect(openQuestions([decision(), decision({ id: 2, answer: "x" }), decision({ id: 3, kind: "report" })]).map((d) => d.id)).toEqual([1]);
  });

  it("drops the oldest questions last", () => {
    const s = fitState(
      { at: 1, questions: Array.from({ length: 40 }, (_, i) => ({ id: i, sessionId: "s", who: "w", ticket: null, title: null, question: "q".repeat(2000), context: null, options: [], askedAt: 40 - i })), now: { counts: { running: 0, needsYou: 0, stuck: 0 }, rows: [], truncated: false } },
    );
    expect(s.now.truncated).toBe(true);
    expect(s.questions[0]!.id).toBe(0);
    expect(s.questions.length).toBeLessThan(40);
  });
});
