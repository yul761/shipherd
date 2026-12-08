import { describe, expect, it } from "vitest";
import { BG_KINDS } from "../../shared/background";
import { TASK_IDS } from "../../shared/model-routing";
import { bgKindShown, REVIEW_LESSONS_BG_KINDS, REVIEW_LESSONS_TASKS, routingTaskShown } from "./review-lessons-view";

describe("background kinds and routing tasks behind the pre-review and lessons switch (BTL-308)", () => {
  it("with the switch off lists no lessons or pre-review kind, and keeps the others (the checks backtest included)", () => {
    expect(BG_KINDS.filter((k) => bgKindShown(k, false))).toEqual(["backtest", "repo_scan", "intake"]);
    expect(BG_KINDS.filter((k) => bgKindShown(k, true))).toEqual([...BG_KINDS]);
    for (const k of REVIEW_LESSONS_BG_KINDS) expect(BG_KINDS).toContain(k);
  });

  it("with the switch off lists no lessons, check-drafting, pre-review, evidence or brief task", () => {
    const shown = TASK_IDS.filter((t) => routingTaskShown(t, false));
    expect(shown.some((t) => t.startsWith("lesson_"))).toBe(false);
    for (const t of ["check_draft", "pre_review", "evidence_verify", "pr_brief"]) expect(shown).not.toContain(t);
    for (const t of ["needs_you", "backtest_judge", "repo_scan_infer", "ci_classify"]) expect(shown).toContain(t);
    expect(TASK_IDS.filter((t) => routingTaskShown(t, true))).toEqual([...TASK_IDS]);
    for (const t of REVIEW_LESSONS_TASKS) expect(TASK_IDS).toContain(t);
  });
});
