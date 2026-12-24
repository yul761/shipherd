import type { PrAssessmentView, RiskLevel } from "../../shared/assess";

export function assessmentTitle(a: Pick<PrAssessmentView, "number" | "title">): string {
  return a.title ? `#${a.number} ${a.title}` : `#${a.number}`;
}

/** 风险徽标用哪种底色（和 PR 状态的同一组，对比度测过）。 */
export const riskPill = (l: RiskLevel): string => (l === "high" ? "changes" : l === "medium" ? "pending" : "approved");
