import { describe, expect, it } from "vitest";
import type { TicketStatus } from "../../shared/types";
import { deriveStatus, type StatusInput } from "./status";

const pr = (state: "open" | "merged" | "closed", review: "pending" | "changes_requested" | "approved" | null = null) => ({ number: 1, url: "u", state, review });
const h = (over: Partial<StatusInput>): StatusInput => ({ status: "active", prs: [], blockers: [], ...over });

describe("deriveStatus", () => {
  it.each<[string, StatusInput, TicketStatus]>([
    ["merged PR", h({ status: "in_review", prs: [pr("merged")] }), "done"],
    ["merged PR, reported in_review again", h({ status: "in_review", prs: [pr("merged")] }), "done"],
    ["model says done", h({ status: "done" }), "done"],
    ["model says done without a PR", h({ status: "done" }), "done"],
    ["explicitly blocked even with an open PR", h({ status: "blocked", prs: [pr("open")] }), "blocked"],
    ["model says done but the PR is still open", h({ status: "done", prs: [pr("open")] }), "in_review"],
    ["model says done but a reviewed PR is still open", h({ status: "done", prs: [pr("open")] }), "in_review"],
    ["open PR", h({ prs: [pr("open", "pending")] }), "in_review"],
    ["open PR with waiting listed as a blocker", h({ prs: [pr("open")], blockers: ["等 review"] }), "in_review"],
    ["blockers without a PR", h({ blockers: ["等后端接口"] }), "blocked"],
    // BTL-270：PR 都关了没合，也没有开着的：等人决定，不再沿用旧的 blockers / blocked，也不悄悄变回 active。
    ["closed PR", h({ status: "in_review", prs: [pr("closed")] }), "needs_decision"],
    // BTL-270 审查：模型明确说 blocked 还列了原因，以 blocked 为准；没列原因的 blocked 才变成等人决定。
    ["closed PR on a blocked ticket with blockers listed", h({ status: "blocked", prs: [pr("closed")], blockers: ["等 review"] }), "blocked"],
    ["closed PR on a blocked ticket without blockers", h({ status: "blocked", prs: [pr("closed")] }), "needs_decision"],
    ["closed PR, the model says done", h({ status: "done", prs: [pr("closed")] }), "done"],
    ["closed PR, the model says done again", h({ status: "done", prs: [pr("closed")] }), "done"],
    ["closed PR, the model says it is working again", h({ status: "active", prs: [pr("closed")] }), "active"],
    ["closed PR, the model says active but lists blockers", h({ status: "active", prs: [pr("closed")], blockers: ["等后端"] }), "blocked"],
    ["needs_decision with a new open PR", h({ status: "needs_decision", prs: [pr("closed"), pr("open")] }), "in_review"],
    ["needs_decision with a PR merged after all", h({ status: "needs_decision", prs: [pr("merged")] }), "done"],
    ["needs_decision without PRs", h({ status: "needs_decision" }), "needs_decision"],
    // closed 只能手动关（closeTicket）：模型自己报 closed 当作等人决定。
    ["the model says closed", h({ status: "closed" }), "needs_decision"],
    ["in review without PR info", h({ status: "in_review" }), "in_review"],
    ["plain active", h({}), "active"],
  ])("%s", (_name, input, expected) => {
    expect(deriveStatus(input)).toBe(expected);
  });

  it("waits for every PR of a multi-repo ticket before calling it merged", () => {
    const pr = (state: "open" | "merged" | "closed") => ({ number: 1, url: "u", state, review: null });
    expect(deriveStatus({ status: "done", prs: [pr("merged"), pr("open")], blockers: [] })).toBe("in_review");
    expect(deriveStatus({ status: "in_review", prs: [pr("merged"), pr("merged")], blockers: [] })).toBe("done");
    expect(deriveStatus({ status: "in_review", prs: [pr("merged"), pr("closed")], blockers: [] })).toBe("done");
  });

  it("a remembered merged PR does not override an explicit active", () => {
    expect(deriveStatus(h({ status: "active" }), { remembered: [pr("merged")], linkedOpen: false })).toBe("active");
  });

  it("a remembered merged PR does not override in_review", () => {
    expect(deriveStatus(h({ status: "in_review" }), { remembered: [pr("merged")], linkedOpen: false })).toBe("in_review");
  });

  it("an open linked PR makes an active ticket in_review", () => {
    expect(deriveStatus(h({ status: "active" }), { remembered: [], linkedOpen: true })).toBe("in_review");
    expect(deriveStatus(h({ status: "blocked" }), { remembered: [], linkedOpen: true })).toBe("blocked");
    expect(deriveStatus(h({ status: "active" }), { remembered: [pr("open")], linkedOpen: false })).toBe("in_review");
  });

  it("model active with its own merged PR stays active (sequential PRs)", () => {
    expect(deriveStatus(h({ status: "active", prs: [pr("merged")] }))).toBe("active");
  });

  it("a PR Shipherd gave up reading does not hold the ticket in review, whether the model, the memory or a refresh reports it open", () => {
    const a = { number: 1, url: "https://github.com/o/app/pull/1", state: "merged" as const, review: null };
    const b = { number: 2, url: "https://github.com/o/app/pull/2", state: "open" as const, review: null };
    const givenUp = new Set(["https://github.com/o/app/pull/2"]);
    expect(deriveStatus({ status: "in_review", prs: [a, b], blockers: [] })).toBe("in_review");
    expect(deriveStatus({ status: "in_review", prs: [a, { ...b, url: "https://github.com/O/app/pull/2/" }], blockers: [] }, { remembered: [], linkedOpen: false, givenUp })).toBe("done");
    expect(deriveStatus({ status: "active", prs: [], blockers: [] }, { remembered: [a, b], linkedOpen: false, givenUp })).toBe("active");
  });

  it("a handoff PR in a repo that is not the ticket's (never linked, never read) does not hold the ticket in review (BTL-261 review)", () => {
    const a = { number: 1, url: "https://github.com/o/app/pull/1", state: "merged" as const, review: null };
    const b = { number: 25, url: "https://github.com/x/other/pull/25", state: "open" as const, review: null };
    const foreign = (url: string) => url.includes("/x/other/");
    expect(deriveStatus({ status: "in_review", prs: [a, b], blockers: [] }, { remembered: [], linkedOpen: false, foreign })).toBe("done");
    expect(deriveStatus({ status: "active", prs: [], blockers: [] }, { remembered: [a, b], linkedOpen: false, foreign })).toBe("active");
    // 自己仓库的开着的 PR 照样留在 review。
    expect(deriveStatus({ status: "in_review", prs: [a, { ...b, url: "https://github.com/o/app/pull/25" }], blockers: [] }, { remembered: [], linkedOpen: false, foreign })).toBe("in_review");
  });

  it("a draft Shipherd closed itself (stack back to a branch) does not count as closed without a merge (BTL-270)", () => {
    const a = { number: 3, url: "https://github.com/o/app/pull/3", state: "closed" as const, review: null };
    const shipherdClosed = new Set(["https://github.com/o/app/pull/3"]);
    expect(deriveStatus(h({ status: "in_review", prs: [a] }))).toBe("needs_decision");
    expect(deriveStatus(h({ status: "in_review", prs: [{ ...a, url: "https://github.com/O/app/pull/3/" }] }), { remembered: [], linkedOpen: false, shipherdClosed })).toBe("in_review");
    expect(deriveStatus(h({ status: "in_review" }), { remembered: [a], linkedOpen: false, shipherdClosed })).toBe("in_review");
    // 另一个有人关掉的照样要决定。
    const b = { number: 4, url: "https://github.com/o/app/pull/4", state: "closed" as const, review: null };
    expect(deriveStatus(h({ status: "in_review", prs: [a, b] }), { remembered: [], linkedOpen: false, shipherdClosed })).toBe("needs_decision");
  });
});
