// BTL-325：独立审查的状态规则。
import { describe, expect, it } from "vitest";
import type { IndependentReviewRow } from "../db/independent-reviews-repo";
import { judgeReview, type HeadState } from "./review-rules";

let id = 0;
const row = (o: Partial<IndependentReviewRow> = {}): IndependentReviewRow => ({
  id: ++id, ticketKey: "BTL-1", repoId: 1, sha: "aaa", status: "done", must: 0, should: 0, summary: "", findings: [], model: "opus", reason: null, detail: null,
  startedAt: 1, finishedAt: 2, decision: null, decidedAt: null, ...o,
});
const bad = (sha: string, o: Partial<IndependentReviewRow> = {}) => row({ sha, must: 1, ...o });
const failed = (sha: string, o: Partial<IndependentReviewRow> = {}) => row({ sha, status: "failed", reason: "limit", ...o });
const head = (sha: string, o: Partial<HeadState> = {}): HeadState => ({ sha, dirty: false, changed: true, ...o });
const judge = (rows: IndependentReviewRow[], h: HeadState | undefined, o: { prOpen?: boolean; skippable?: boolean } = {}) =>
  judgeReview({ rows, head: h, prOpen: o.prOpen ?? false, skippable: o.skippable ?? true });

describe("judgeReview (BTL-325)", () => {
  it("an unreviewed commit is due; a commit with no must-fix passes", () => {
    expect(judge([], head("aaa"))).toMatchObject({ state: "due", settled: false, round: 0, max: 3 });
    expect(judge([row({ should: 2 })], head("aaa"))).toMatchObject({ state: "passed", settled: true, round: 1 });
  });

  it("a must-fix blocks until a new commit, which is reviewed again", () => {
    expect(judge([bad("aaa")], head("aaa"))).toMatchObject({ state: "must_fix", settled: false });
    expect(judge([bad("aaa")], head("bbb"))).toMatchObject({ state: "due", settled: false });
  });

  it("a passed review does not carry over to a new commit", () => {
    expect(judge([row()], head("bbb"))).toMatchObject({ state: "due", settled: false });
  });

  it("uncommitted changes wait for a commit, unless the commit itself is already reviewed", () => {
    expect(judge([], head("aaa", { dirty: true })).state).toBe("dirty");
    expect(judge([row()], head("aaa", { dirty: true })).state).toBe("passed");
  });

  it("a repo the ticket did not change needs no review", () => {
    expect(judge([], head("aaa", { changed: false }))).toMatchObject({ state: "passed", settled: true, row: null });
  });

  it("after three rounds it waits for the user, on the same commit and on a newer one", () => {
    const three = [bad("a"), bad("b"), bad("c")];
    expect(judge(three, head("c"))).toMatchObject({ state: "needs_user", settled: false, round: 3 });
    expect(judge(three, head("d"))).toMatchObject({ state: "needs_user", settled: false });
    // 有没提交的改动也一样：不能绕开上限再审。
    expect(judge(three, head("d", { dirty: true })).state).toBe("needs_user");
    // 第 3 轮没有必须修：过。
    expect(judge([bad("a"), bad("b"), row({ sha: "c" })], head("c")).state).toBe("passed");
  });

  it("the user can let it through, or ask for one more round", () => {
    expect(judge([bad("a"), bad("b"), bad("c", { decision: "allow" })], head("d"))).toMatchObject({ state: "passed", settled: true });
    const again = [bad("a"), bad("b"), bad("c", { decision: "again" })];
    expect(judge(again, head("c"))).toMatchObject({ state: "due", asked: true, max: 4 });
    expect(judge(again, head("d"))).toMatchObject({ state: "due", max: 4 });
    expect(judge([...again, bad("d")], head("d"))).toMatchObject({ state: "needs_user", round: 4 });
  });

  it("a review that could not run is skipped, or waits for the user where skipping is not allowed", () => {
    expect(judge([failed("aaa")], head("aaa"))).toMatchObject({ state: "skipped", settled: true });
    expect(judge([failed("aaa")], head("aaa"), { skippable: false })).toMatchObject({ state: "needs_user", settled: false });
    expect(judge([failed("aaa", { decision: "allow" })], head("aaa"), { skippable: false })).toMatchObject({ state: "skipped", settled: true });
    expect(judge([failed("aaa", { decision: "again" })], head("aaa"))).toMatchObject({ state: "due", asked: true, settled: false });
  });

  it("a failed run is not a round, and skipping covers only that commit", () => {
    expect(judge([failed("a"), failed("a"), failed("a"), bad("b")], head("b"))).toMatchObject({ state: "must_fix", round: 1 });
    expect(judge([failed("aaa", { decision: "allow" })], head("bbb")).state).toBe("due");
  });

  it("an unreadable repo is judged like a review that could not run", () => {
    const unreadable = head("", { changed: null });
    expect(judge([], unreadable).state).toBe("due");
    expect(judge([failed("", { reason: "git" })], unreadable).state).toBe("skipped");
  });

  it("once the PR is open the step holds and new commits are not reviewed again", () => {
    expect(judge([], head("aaa"), { prOpen: true })).toMatchObject({ state: "passed", settled: true, row: null });
    expect(judge([row()], head("bbb"), { prOpen: true })).toMatchObject({ state: "passed", settled: true });
    expect(judge([failed("aaa")], head("aaa"), { prOpen: true, skippable: false })).toMatchObject({ state: "skipped", settled: true });
    // 用户点了「再审一次」还是会审，这一步不退回去。
    expect(judge([failed("aaa", { decision: "again" })], head("aaa"), { prOpen: true })).toMatchObject({ state: "due", asked: true, settled: true });
  });

  it("a running review is running; before the head is read, the last review's commit stands in", () => {
    expect(judge([row({ status: "running" })], head("bbb"))).toMatchObject({ state: "running", settled: false });
    expect(judge([row()], undefined).state).toBe("passed");
    expect(judge([], undefined).state).toBe("due");
  });
});
