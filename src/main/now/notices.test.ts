import { describe, expect, it } from "vitest";
import type { AvailabilityHit, AvailabilityView } from "../../shared/availability";
import { buildNotices, ciNotices, collectNotices, commentNotices, reviewNotices, stackNotices, type NoticeSources } from "./notices";
import type { NowNotice } from "../../shared/types";

const hit = (kind: AvailabilityHit["kind"]): AvailabilityHit => ({ kind, resetsAt: 5000, message: "m", at: 1, source: "headless", job: "judge", sessionId: null });
const view = (over: Partial<AvailabilityView> = {}): AvailabilityView => ({ state: "ok", current: null, lastHit: null, retryAt: null, ...over });

describe("buildNotices", () => {

  it("a model that is unavailable is not reported as a usage limit", () => {
    const current = hit("model_unavailable");
    expect(buildNotices({ availability: view({ state: "ok", current: null, lastHit: current }) })).toEqual([]);
  });

  it("a usage limit gives claude_limited", () => {
    const h = hit("usage_limit");
    expect(buildNotices({ availability: view({ state: "limited", current: h, retryAt: 5000 }) })).toEqual([{ kind: "claude_limited", hit: h, retryAt: 5000 }]);
  });

});

describe("ciNotices", () => {
  it("turns each undelivered CI result into a notice that opens its ticket", () => {
    const ci = { item: { kind: "pr" as const, id: 3 }, ticketKey: "T-1", number: 34, branch: "feat/a", reason: "owner_closed" as const, since: 5, sessionId: "s1" };
    expect(ciNotices([ci], (k) => `title of ${k}`)).toEqual([{ kind: "ci_undelivered", ci, title: "title of T-1", target: { page: "ticket", key: "T-1", sessionId: "s1" } }]);
  });
});

describe("commentNotices", () => {
  it("makes one notice per waiting PR that opens the ticket", () => {
    const w = { reason: "review" as const, ticketKey: "T-2", prId: 4, number: 9, count: 3, since: 1 };
    expect(commentNotices([w], () => null)).toEqual([{ kind: "comments_waiting", waiting: w, title: null, target: { page: "ticket", key: "T-2", sessionId: null } }]);
  });
});

describe("stackNotices (workstream K)", () => {
  it("links the layer's ticket when it has one", () => {
    const withTicket = { reason: "conflict" as const, stackId: 1, stackName: "pay", branch: "b2", files: ["a.ts"], ticketKey: "T-2" };
    const without = { reason: "behind" as const, stackId: 2, stackName: "x", branch: "b1", commits: 30, days: 4, ticketKey: null };
    expect(stackNotices([withTicket, without])).toEqual([
      { kind: "stack", stack: withTicket, target: { page: "ticket", key: "T-2", sessionId: null } },
      { kind: "stack", stack: without, target: null },
    ]);
  });
});

describe("reviewNotices (BTL-325)", () => {
  it("makes one notice per repository waiting for the user, and opens the ticket", () => {
    const review = { repoId: 1, repo: "a", state: "needs_user" as const, id: 9, sha: "abc", outdated: false, round: 3, maxRounds: 3, must: 1, should: 0, summary: "", findings: [], model: null, reason: null, detail: null, decision: null, at: 5 };
    expect(reviewNotices([{ ...review, ticketKey: "T-3" }], (k) => `title of ${k}`)).toEqual([
      { kind: "independent_review", ticketKey: "T-3", review, title: "title of T-3", target: { page: "ticket", key: "T-3", sessionId: null } },
    ]);
  });
});

describe("collectNotices", () => {
  it("keeps every source, the behalf answers and the info flow ones included, in a fixed order", () => {
    const behalf: NowNotice = { kind: "behalf_answered", askId: 7, question: "q", answer: "a", by: "epic 总控", at: 1, target: { page: "ticket", key: "BTL-1", sessionId: null }, title: null };
    const flow: NowNotice = { kind: "flow_synced", actionId: 3, label: "关掉 BTL-12", source: "epic 总控", at: 1 };
    const empty: NoticeSources = { built: [], ci: [], comments: [], stack: [], behalf: [], infoflow: [], review: [] };
    expect(collectNotices({ ...empty, behalf: [behalf] })).toEqual([behalf]);
    expect(collectNotices({ ...empty, infoflow: [flow] })).toEqual([flow]);
    expect(collectNotices({ ...empty, infoflow: [flow], behalf: [behalf] })).toEqual([behalf, flow]);
  });
});
