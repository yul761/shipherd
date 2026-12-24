import { describe, expect, it } from "vitest";
import { sanitizeTask } from "../../shared/control";
import { computeDod, DOD_LIMITS, missingLines } from "../../shared/dod";
import { WORKFLOW_STEPS } from "../../shared/workflow";
import { WORKFLOW_STRINGS } from "./strings";

const CJK = /[一-鿿]/;

describe("workflow strings (BTL-273)", () => {
  it("both languages have the same keys, and English has no Chinese in it", () => {
    const { zh, en } = WORKFLOW_STRINGS;
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort());
    for (const [k, v] of Object.entries(en)) {
      if (typeof v === "string") expect(CJK.test(v), k).toBe(false);
      else if (typeof v === "object") expect(CJK.test(JSON.stringify(v)), k).toBe(false);
    }
    for (const id of WORKFLOW_STEPS) {
      expect(en.step(id)).toBeTruthy();
      expect(CJK.test(en.step(id)), id).toBe(false);
      expect(zh.stepHelp[id]).toBeTruthy();
      expect(en.stepHelp[id]).toBeTruthy();
    }
  });

  it("points at the switch where it is now: Settings → Workflow (BTL-317)", () => {
    const { zh, en } = WORKFLOW_STRINGS;
    expect(zh.botAskSessionOff("copilot", ["gh x"])).toContain("设置 → 工作流程 → 请 Copilot / Codex review");
    expect(en.botAskSessionOff("copilot", ["gh x"])).toContain("Settings → Workflow → Ask Copilot / Codex to review");
  });

  it("the missing-evidence notice keeps its instructions and every item number after the length cut (BTL-323)", () => {
    const items = Array.from({ length: DOD_LIMITS.items }, (_, i) => ({ id: 1001 + i, text: "条件".repeat(1000), updatedAt: 1 }));
    const view = computeDod(items, [], []);
    for (const lang of ["zh", "en"] as const) {
      const body = sanitizeTask(WORKFLOW_STRINGS[lang].missingEvidence("T-1", view.met, view.total, missingLines(view)));
      expect(body.indexOf("submit_evidence")).toBeGreaterThan(0);
      expect(body.indexOf("submit_evidence")).toBeLessThan(body.indexOf("[1001]"));
      for (const i of items) expect(body).toContain(`[${i.id}]`);
    }
  });
});
