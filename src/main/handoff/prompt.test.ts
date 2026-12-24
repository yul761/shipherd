import { describe, expect, it } from "vitest";
import type { Ticket } from "../../shared/types";
import { buildPrompt, renderTemplate, repoBranches, retryPrompt } from "./prompt";
import { emptyHandoff } from "./schema";
import { HANDOFF_EXAMPLE } from "./templates";

const t: Ticket = {
  key: "PROJ-1", title: null,
  repos: [{ id: 1, ticketKey: "PROJ-1", repoPath: "/r", workMode: "branch", worktreePath: null, branch: "feature/PROJ-1", createdAt: 1, worktreeRemovedAt: null, cleanupBlocked: null }],
  status: "active", statusManual: null, createdAt: 1, archivedAt: null, featureId: null,
};
describe("prompt rendering", () => {
  it("fills known placeholders, keeps unknown ones and never re-expands inserted values", () => {
    expect(renderTemplate("{{a}}/{{missing}}", { a: "{{a}}x" })).toBe("{{a}}x/{{missing}}");
  });

  it("builds the handoff prompt from the ticket and previous handoff", () => {
    const p = buildPrompt("{{ticket}}|{{title}}|{{branch}}|{{current_status}}|{{previous_handoff}}|{{example}}", {
      ticket: t, status: "in_review", previous: { ...emptyHandoff("PROJ-1"), next_steps: ["下一步"], open_questions: ["开 flag {{ticket}}"] },
    });
    expect(p.startsWith("PROJ-1|无标题|feature/PROJ-1|in_review|")).toBe(true);
    expect(p).toContain('"next_steps": [\n    "下一步"\n  ]');
    expect(p).toContain("开 flag {{ticket}}");
    expect(p).toContain(HANDOFF_EXAMPLE);
  });

  it("explains a first handoff", () => {
    expect(buildPrompt("{{previous_handoff}}", { ticket: t, status: "active", previous: null })).toBe("（这是第一次 handoff）");
  });

  it("appends validation errors for the retry", () => {
    expect(retryPrompt("原始", "✖ bad\n  → at status")).toBe(
      "原始\n\n上一次的输出没有通过校验，错误如下：\n✖ bad\n  → at status\n请修正这些问题，按 schema 重新输出完整的 JSON。",
    );
  });
});

describe("{{branch}} for several repos", () => {
  const repo = (id: number, path: string, branch: string) => ({ id, ticketKey: "PROJ-1", repoPath: path, workMode: "branch" as const, worktreePath: null, branch, createdAt: 1, worktreeRemovedAt: null, cleanupBlocked: null });
  it("is the branch for one repo, repo@branch for several, and says so when there is none", () => {
    expect(repoBranches({ ...t, repos: [repo(1, "/c/web", "feature/PROJ-1")] })).toBe("feature/PROJ-1");
    const two = repoBranches({ ...t, repos: [repo(1, "/c/web", "feature/PROJ-1"), repo(2, "/c/api", "api/PROJ-1")] });
    expect(two).toMatch(/^web@feature\/PROJ-1, api@api\/PROJ-1（多个仓库：每个仓库的 PR 都放进 prs）$/);
    expect(repoBranches({ ...t, repos: [] })).toBe("（还没有关联仓库）");
  });
});
