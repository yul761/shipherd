import { describe, expect, it } from "vitest";
import { BG_KINDS } from "../../shared/background";
import { TASK_IDS } from "../../shared/model-routing";
import { EXTERNAL_ACTIONS } from "../../shared/external";
import { bgKindShown, externalActionShown, LESSONS_PAGE_TABS, lessonsPageTabs, REVIEW_LESSONS_BG_KINDS, REVIEW_LESSONS_TASKS, routingTaskShown } from "./review-lessons-view";

describe("background kinds and routing tasks behind the pre-review and lessons switch (BTL-308)", () => {
  it("with the switch off lists no lessons, backtest or pre-review kind, and keeps the others", () => {
    expect(BG_KINDS.filter((k) => bgKindShown(k, false))).toEqual(["repo_scan", "intake"]);
    expect(BG_KINDS.filter((k) => bgKindShown(k, true))).toEqual([...BG_KINDS]);
    for (const k of REVIEW_LESSONS_BG_KINDS) expect(BG_KINDS).toContain(k);
  });

  it("with the switch off lists no lessons, check-drafting, pre-review, evidence or brief task", () => {
    const shown = TASK_IDS.filter((t) => routingTaskShown(t, false));
    expect(shown.some((t) => t.startsWith("lesson_"))).toBe(false);
    for (const t of ["check_draft", "backtest_judge", "pre_review", "evidence_verify", "pr_brief"]) expect(shown).not.toContain(t);
    for (const t of ["needs_you", "repo_scan_infer", "ci_classify"]) expect(shown).toContain(t);
    expect(TASK_IDS.filter((t) => routingTaskShown(t, true))).toEqual([...TASK_IDS]);
    for (const t of REVIEW_LESSONS_TASKS) expect(TASK_IDS).toContain(t);
  });

  it("the lessons page keeps only checks, baselines and import/export with the switch off, and every tab with it on", () => {
    expect(lessonsPageTabs(false)).toEqual(["checks", "baselines", "io"]);
    expect(lessonsPageTabs(true)).toEqual([...LESSONS_PAGE_TABS]);
    for (const t of lessonsPageTabs(false)) expect(LESSONS_PAGE_TABS).toContain(t);
  });

  it("settings list every external action but the brief post with the switch off, and all of them with it on", () => {
    expect(EXTERNAL_ACTIONS.filter((k) => externalActionShown(k, false))).toEqual(EXTERNAL_ACTIONS.filter((k) => k !== "pr_brief_post"));
    expect(EXTERNAL_ACTIONS.filter((k) => externalActionShown(k, true))).toEqual([...EXTERNAL_ACTIONS]);
    expect(EXTERNAL_ACTIONS).toContain("pr_brief_post");
  });
});
