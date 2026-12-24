import { describe, expect, it } from "vitest";
import { defaultPrPolicy, expandPrPolicy, PR_POLICY_DEFAULTS } from "../../shared/pr-policy";
import { checkDescription, computeReadiness, stripShipherdBlocks, type ReadinessInput } from "./readiness";

const P = defaultPrPolicy().readiness;
const DESC = "## What\nChanges the retry loop.\n\n## Why\nThe old loop never backed off.\n\n## How verified\nUnit tests added and pnpm test passes.";
const base = (o: Partial<ReadinessInput> = {}): ReadinessInput => ({
  ci: "passing", openComments: 0, mergeable: "MERGEABLE", waitingOnGate: false, description: DESC, ...o,
});
const state = (r: ReturnType<typeof computeReadiness>, k: string) => r.conditions.find((c) => c.key === k)!.state;

describe("computeReadiness", () => {
  it("all four pass → ready", () => {
    const r = computeReadiness(base(), P);
    expect(r.ready).toBe(true);
    expect(r.conditions.map((c) => c.state)).toEqual(["pass", "pass", "pass", "pass"]);
  });

  it("checks: CI pending is unknown (not ready), failing fails", () => {
    expect(state(computeReadiness(base({ ci: "pending" }), P), "checks")).toBe("unknown");
    expect(computeReadiness(base({ ci: "pending" }), P).ready).toBe(false);
    expect(state(computeReadiness(base({ ci: "failing" }), P), "checks")).toBe("fail");
  });

  it("comments, mergeable and the merge gate", () => {
    expect(state(computeReadiness(base({ openComments: 2 }), P), "comments")).toBe("fail");
    expect(state(computeReadiness(base({ openComments: null }), P), "comments")).toBe("unknown");
    expect(state(computeReadiness(base({ mergeable: "CONFLICTING" }), P), "mergeable")).toBe("fail");
    expect(state(computeReadiness(base({ mergeable: "UNKNOWN" }), P), "mergeable")).toBe("unknown");
    expect(state(computeReadiness(base({ waitingOnGate: true }), P), "mergeable")).toBe("fail");
  });

  it("each condition switch turns its condition off and it no longer blocks", () => {
    for (const k of ["checks", "comments", "mergeable", "description"]) {
      const pol = expandPrPolicy({ ...PR_POLICY_DEFAULTS, [`readiness.${k}.enabled`]: false } as typeof PR_POLICY_DEFAULTS).readiness;
      const bad = base({ ci: "failing", openComments: 1, mergeable: "CONFLICTING", description: "x" });
      const r = computeReadiness(bad, pol);
      expect(state(r, k)).toBe("off");
      expect(r.missing.map((m) => m.key)).not.toContain(k);
    }
  });

  it("description: Shipherd blocks are ignored; length and three keyword groups", () => {
    expect(stripShipherdBlocks(`hi <!-- shipherd:brief -->\nlots of text\n<!-- /shipherd:brief --> there`)).toBe("hi  there");
    expect(checkDescription(DESC, P)).toMatchObject({ ok: true, missing: [] });
    expect(checkDescription(`${"x".repeat(100)} what changed`, P).missing).toEqual(["why", "verify"]);
    const onlyBlock = `<!-- shipherd:brief -->\n${DESC}\n<!-- /shipherd:brief -->`;
    expect(state(computeReadiness(base({ description: onlyBlock }), P), "description")).toBe("fail");
    expect(checkDescription("改动：重试逻辑。原因：旧的不退避，导致上游被打满，影响所有调用方的稳定性和延迟表现。验证：加了单元测试并全部通过，手工也复现过。", { ...P, descriptionMinChars: 20 }).ok).toBe(true);
  });
});

describe("acceptance-criteria evidence (BTL-318)", () => {
  it("adds nothing for a ticket without criteria", () => {
    expect(computeReadiness(base({ dod: null }), P).conditions.map((c) => c.key)).toEqual(["checks", "comments", "mergeable", "description"]);
  });
  it("is not ready until every criterion has evidence, whatever the policy switches say", () => {
    const r = computeReadiness(base({ dod: { met: 1, total: 2 } }), P, "zh");
    expect(r.ready).toBe(false);
    expect(r.missing).toEqual([{ key: "dod", state: "fail", detail: "验收条件 1/2 有证据" }]);
    expect(computeReadiness(base({ dod: { met: 2, total: 2 } }), P).ready).toBe(true);
  });
});
