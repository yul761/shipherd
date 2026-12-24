import { describe, expect, it } from "vitest";
import type { ProfileCandidate } from "../../shared/interrupts";
import { defaultPicks, groupCandidates } from "./interrupts-view";

const c = (slug: string, rule: string, caution = false): ProfileCandidate => ({ slug, rule, runs: 3, sessions: 2, example: rule, why: null, caution });

describe("interrupts view (ws-j)", () => {
  it("groups candidates by repository, keeping order", () => {
    const g = groupCandidates([c("a/x", "Bash(gh pr view:*)"), c("b/y", "Read"), c("a/x", "Grep")]);
    expect(g.map((x) => [x.slug, x.items.map((i) => i.rule)])).toEqual([["a/x", ["Bash(gh pr view:*)", "Grep"]], ["b/y", ["Read"]]]);
  });

  it("pre-checks Bash candidates the model did not flag, never MCP tools", () => {
    expect([...defaultPicks([c("a/x", "Bash(gh pr view:*)"), c("a/x", "Bash(jq:*)", true), c("a/x", "mcp__wiki__list_pages")])]).toEqual(["a/x\nBash(gh pr view:*)"]);
  });
});
