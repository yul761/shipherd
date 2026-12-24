import { describe, expect, it } from "vitest";
import { SettingsRepo } from "../db/settings-repo";
import { memDb } from "../test-utils";
import { StackPolicyService } from "./stack-policy";
import { STACK_USER_KEYS, stackSwitches } from "./stack-switches";

function setup() {
  const db = memDb();
  const settings = new SettingsRepo(db);
  const policy = new StackPolicyService({ db, productsOf: () => [], productName: (id) => (id === 1 ? "Shop" : null), now: () => 5, userKeys: STACK_USER_KEYS });
  return { settings, policy, s: stackSwitches({ policy, settings }) };
}

describe("stackSwitches", () => {
  it("is all off with nothing stored", () => {
    const { s } = setup();
    expect(s.get()).toEqual({ autoRebase: false, overviewIssue: false, others: [] });
  });

  it("autoRebase writes the global layer and keeps the other stored keys", () => {
    const { s, policy } = setup();
    policy.setLayer({ kind: "global" }, { behindCommits: 50 });
    s.set({ autoRebase: true });
    expect(policy.overrides({ kind: "global" })).toEqual({ autoRebase: true, behindCommits: 50 });
    expect(s.get().autoRebase).toBe(true);
    s.set({ autoRebase: false });
    expect(policy.forSlug("acme/web").autoRebase).toBe(false);
  });

  it("the overview switch needs both the issue_post setting and the global overview", () => {
    const { s, settings, policy } = setup();
    settings.set("externalIssuePost", "1");
    expect(s.get().overviewIssue).toBe(false);
    s.set({ overviewIssue: true });
    expect(policy.forSlug(null).overview).toBe("issue");
    expect(s.get().overviewIssue).toBe(true);
    s.set({ overviewIssue: false });
    expect(settings.get("externalIssuePost")).toBe("0");
    expect(policy.overrides({ kind: "global" })).toEqual({});
  });

  it("lists layers that differ and clears only those two keys on request", () => {
    const { s, policy } = setup();
    policy.setLayer({ kind: "product", productId: 1 }, { autoRebase: true, behindCommits: 50 });
    policy.setLayer({ kind: "repo", slug: "acme/api" }, { autoRebase: false });
    expect(s.get().others).toEqual(["Shop"]);
    s.followGlobal();
    expect(s.get().others).toEqual([]);
    expect(policy.overrides({ kind: "product", productId: 1 })).toEqual({ behindCommits: 50 });
    expect(policy.forSlug("acme/api").autoRebase).toBe(false);
  });
});
