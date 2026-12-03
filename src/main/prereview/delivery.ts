// 预审结果送进开发 session 的正文（设计 §4.5）：只有违规清单和证据缺口，不附规矩全文。
import { shouldItems, shouldLabel, unansweredShould, type EvidenceGap, type PreReviewView, type Violation } from "../../shared/prereview";
import { CAT } from "../assess/readiness";
import type { Lang } from "./model";

/** 一次最多列这么多条违规（多的写一句「还有 N 条」，session 用 pre_review_result 取全部）。 */
export const DELIVERY_MAX_VIOLATIONS = 20;
const WHAT_CHARS = 300;

const cut = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)}…` : s);
const where = (v: Violation): string => `${v.file}${v.line !== null ? `:${v.line}` : ""}`;
export const violationLine = (v: Violation): string => `${where(v)}: ${cut(v.what, WHAT_CHARS)}${v.fix ? ` → ${cut(v.fix, WHAT_CHARS)}` : ""}`;


export function gapLine(g: EvidenceGap, lang: Lang): string {
  const c = CAT[lang][g.category];
  if (lang === "en") return g.state === "missing" ? `missing ${c}${g.detail ? ` (${g.detail})` : ""}` : g.state === "explained" ? `${c} not run: ${g.detail}` : `${c} does not match: ${g.detail}`;
  return g.state === "missing" ? `缺${c}${g.detail ? `（${g.detail}）` : ""}` : g.state === "explained" ? `${c}没跑：${g.detail}` : `${c}对不上：${g.detail}`;
}

export interface DeliveryInput {
  shortSha: string;
  verdict: "clean" | "violations" | "error";
  violations: Violation[];
  /** 要的证据的缺口（已说明的不列）。 */
  gaps: EvidenceGap[];
  /** 预审出错时的原因。 */
  error: string | null;
  lang: Lang;
}

/** 递送正文；clean 而且证据没缺口时只有一行。 */
export function deliveryText(i: DeliveryInput): string {
  const en = i.lang === "en";
  const gaps = i.gaps.filter((g) => g.state !== "explained");
  if (i.verdict === "error") {
    return en
      ? `Shipherd pre-review of ${i.shortSha} could not finish (${i.error ?? "unknown error"}). Nothing to fix from it; you can carry on.`
      : `Shipherd 对 ${i.shortSha} 的预审没做完（${i.error ?? "原因不明"}）。没有要你改的，可以继续。`;
  }
  if (i.verdict === "clean" && gaps.length === 0 && i.violations.length === 0) {
    return en ? `Shipherd pre-review of ${i.shortSha} passed.` : `Shipherd 预审通过（${i.shortSha}）。`;
  }
  const lines: string[] = [];
  // 第一行不变：conv-parse 按它认出这是 Shipherd 打进去的（SILENT_SHAPES）。
  lines.push(
    en
      ? `Shipherd pre-review of ${i.shortSha}: ${i.verdict === "clean" ? "no blocking violations" : "found violations"}.`
      : `Shipherd 预审（${i.shortSha}）：${i.verdict === "clean" ? "没有必须改的违规" : "有违规"}。`,
  );
  const must = i.violations.filter((v) => v.severity === "must");
  const should = shouldItems(i.violations);
  if (must.length) {
    lines.push("", en ? `Must fix (${must.length}; file:line, what is wrong, how to fix):` : `必须改（${must.length} 条；文件:行、哪里不对、怎么改）：`);
    for (const v of must.slice(0, DELIVERY_MAX_VIOLATIONS)) lines.push(`- ${violationLine(v)}`);
    const more = must.length - DELIVERY_MAX_VIOLATIONS;
    if (more > 0) lines.push(en ? `- …and ${more} more (call pre_review_result for all of them).` : `- …还有 ${more} 条（调 pre_review_result 看全部）。`);
  }
  if (should.length) {
    // 建议项单独列、编号（BTL-296）：混在一个清单里、结论又是「没有必须改的」，session 常常一条都不看。
    lines.push(
      "",
      en
        ? `Should fix (${should.length}; they do not block, but answer each one before opening the PR):`
        : `建议改（${should.length} 条；不拦你，但开 PR 前要逐条答复）：`,
    );
    for (const s of should.slice(0, DELIVERY_MAX_VIOLATIONS)) lines.push(`- ${shouldLabel(s.item)} ${violationLine(s.violation)}`);
    const more = should.length - DELIVERY_MAX_VIOLATIONS;
    if (more > 0) lines.push(en ? `- …and ${more} more (call pre_review_result for all of them).` : `- …还有 ${more} 条（调 pre_review_result 看全部）。`);
  }
  if (gaps.length) {
    lines.push("", en ? "Evidence:" : "证据：");
    for (const g of gaps) lines.push(`- ${gapLine(g, i.lang)}`);
  }
  lines.push("");
  if (must.length || gaps.length) {
    lines.push(en ? "Fix these, commit, then call submit_evidence again." : "改完、提交以后再调一次 submit_evidence。");
    if (should.length) {
      lines.push(
        en
          ? "Answer the should-fix items once the new result is in: their numbers can change."
          : "建议改的等新的结果出来再答复：编号可能会变。",
      );
    }
  } else if (should.length) {
    lines.push(
      en
        ? "Before opening the PR, answer each should-fix item with pre_review_respond: fixed, or declined with the reason. Opening the PR before that is stopped once. If you fix any in code, commit and call submit_evidence again instead."
        : "开 PR 之前用 pre_review_respond 逐条答复：改了写 fixed，不改写 declined 和理由。没答复完就开 PR 会被拦一次。要在代码里改的，改完提交后重新调 submit_evidence。",
    );
  }
  lines.push(
    en
      ? "Request reviews (Copilot) and mark the PR ready only after you have dealt with this result."
      : "处理完这条结果再请 review（Copilot）、标 ready。",
  );
  return lines.join("\n");
}

/**
 * MCP pre_review_result 给开发 session 的结果：结论、违规清单、证据核实结果、缺的证据。
 * 和递送一样不带规矩原文（lessonText、lessonId），也不带文件清单。
 */
export function resultForSession(v: PreReviewView, lang: Lang): Record<string, unknown> {
  return {
    id: v.id,
    commit: v.target.headSha.slice(0, 7),
    branch: v.target.branch,
    status: v.status,
    verdict: v.verdict,
    error: v.status === "failed" ? v.detail : null,
    violations: v.violations.filter((x) => x.severity === "must").map((x) => ({ where: where(x), severity: x.severity, what: x.what, fix: x.fix || null })),
    // 建议项（BTL-296）：编号、答复了没有。开 PR 前每一条都要用 pre_review_respond 答复。
    should: shouldItems(v.violations).map((s) => {
      const a = v.shouldAnswers.find((x) => x.item === s.item);
      return {
        item: shouldLabel(s.item), where: where(s.violation), what: s.violation.what, fix: s.violation.fix || null,
        answer: a ? { status: a.status, ...(a.reason ? { reason: a.reason } : {}) } : null,
      };
    }),
    shouldUnanswered: unansweredShould(v.violations, v.shouldAnswers).map((s) => shouldLabel(s.item)),
    evidence: v.evidence.map((e) => ({
      kind: e.kind, ...(e.category ? { category: e.category } : {}), name: e.name, verified: e.verified, ...(e.verifyDetail ? { detail: cut(e.verifyDetail, WHAT_CHARS) } : {}),
    })),
    missing: v.missingEvidence.map((g) => gapLine(g, lang)),
    finishedAt: v.finishedAt ? new Date(v.finishedAt).toISOString() : null,
  };
}
