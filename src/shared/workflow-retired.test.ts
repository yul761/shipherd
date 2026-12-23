import { describe, expect, it } from "vitest";
import { WORKFLOW_PRESET_STEPS, parseWorkflow, withoutRetiredSteps } from "./workflow";

/** BTL-314：预审这一步删掉了；以前存进库里的流程还带着它，读的时候跳过。 */
describe("retired pre_review step", () => {
  const stored = { steps: [{ id: "implement" }, { id: "pre_review" }, "open_pr", { id: "merge", mergeBy: "user" }], notes: "n" };

  it("skips it in a stored workflow and keeps the rest", () => {
    expect(parseWorkflow(withoutRetiredSteps(stored))).toEqual({
      ok: true,
      workflow: { steps: [{ id: "implement" }, { id: "open_pr" }, { id: "merge", mergeBy: "user" }], notes: "n" },
    });
    expect(parseWorkflow(withoutRetiredSteps({ steps: ["pre_review"] }))).toEqual({ ok: false, problem: { code: "empty" } });
    for (const junk of [null, 1, "x", [], {}]) expect(withoutRetiredSteps(junk)).toEqual(junk);
  });

  it("is an unknown step for a newly written workflow, and no preset has it", () => {
    expect(parseWorkflow(stored)).toEqual({ ok: false, problem: { code: "unknown_step", step: "pre_review" } });
    expect(JSON.stringify(WORKFLOW_PRESET_STEPS)).not.toContain("pre_review");
  });
});
