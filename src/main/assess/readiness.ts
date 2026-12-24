import type { ResolvedPrPolicy } from "../../shared/pr-policy";
import type { ConditionState, Readiness, ReadinessCondition, ReadinessKey } from "../../shared/assess";

/** 算就绪要的输入（设计 §7）：全是确定的数据。 */
export interface ReadinessInput {
  ci: "pending" | "passing" | "failing" | null;
  /** 未处理的评论数；null = 读不到。 */
  openComments: number | null;
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN" | null;
  /** 合并总控在让它等别人。 */
  waitingOnGate: boolean;
  /** PR 描述原文（只在主进程里用）；undefined = 还没读到。 */
  description: string | null | undefined;
  /** 验收条件有几条、几条有证据（BTL-318）；ticket 没有验收条件为 null，不出这一项。 */
  dod?: { met: number; total: number } | null;
}

export type Lang = "en" | "zh";

const T = {
  en: {
    ciPassing: "CI passing", ciFailing: "CI failing", ciPending: "CI still running", ciNone: "no CI result yet",
    commentsOk: "no open review comments", commentsOpen: (n: number) => `${n} open review comment${n === 1 ? "" : "s"}`, commentsUnknown: "review comments not read yet",
    mergeOk: "no conflicts", mergeConflict: "has merge conflicts", mergeUnknown: "mergeability not known yet", mergeWaiting: "waiting on the merge gate",
    descOk: "description covers what, why and how verified", descShort: (n: number, min: number) => `description too short (${n}/${min} chars)`,
    descMissing: (parts: string[]) => `description lacks: ${parts.join(", ")}`, descNone: "no description", descUnknown: "description not read yet",
    dod: (met: number, total: number) => `${met}/${total} acceptance criteria have evidence`,
    parts: { what: "what changed", why: "why", verify: "how it was verified" },
  },
  zh: {
    ciPassing: "CI 通过", ciFailing: "CI 失败", ciPending: "CI 还在跑", ciNone: "还没有 CI 结果",
    commentsOk: "没有未处理的评论", commentsOpen: (n: number) => `${n} 条评论未处理`, commentsUnknown: "评论还没读到",
    mergeOk: "没有冲突", mergeConflict: "有合并冲突", mergeUnknown: "还不知道能不能合并", mergeWaiting: "合并总控让它等别人",
    descOk: "描述写了改了什么、为什么、怎么验证", descShort: (n: number, min: number) => `描述太短（${n}/${min} 字）`,
    descMissing: (parts: string[]) => `描述缺少：${parts.join("、")}`, descNone: "没有描述", descUnknown: "还没读到描述",
    dod: (met: number, total: number) => `验收条件 ${met}/${total} 有证据`,
    parts: { what: "改了什么", why: "为什么", verify: "怎么验证" },
  },
};

/**
 * 去掉 Shipherd 自己写进描述的块（`<!-- shipherd:x -->…<!-- /shipherd:x -->`，以及单独的 shipherd 注释）。
 * 改名前（BTL-260）写的是 butler:x，已经在 GitHub 上的 PR 描述里，一样去掉。
 */
export function stripShipherdBlocks(body: string): string {
  return body
    .replace(/<!--\s*(shipherd|butler):([\w-]+)\s*-->[\s\S]*?<!--\s*\/\1:\2\s*-->/g, "")
    .replace(/<!--\s*\/?(?:shipherd|butler):[^>]*-->/g, "")
    .trim();
}

/** 描述检查（第 4 条）：长度够、三组关键词每组至少一个。返回缺的组。 */
export function checkDescription(body: string | null, p: ResolvedPrPolicy["readiness"]): { ok: boolean; length: number; missing: ("what" | "why" | "verify")[] } {
  const text = stripShipherdBlocks(body ?? "");
  const lower = text.toLowerCase();
  const missing = (["what", "why", "verify"] as const).filter((g) => !p.words[g].some((w) => w && lower.includes(w.toLowerCase())));
  const length = [...text].length;
  return { ok: length >= p.descriptionMinChars && missing.length === 0, length, missing };
}

/** 四个条件（加上验收条件的证据）和结论。ready = 所有启用的条件都是 pass 或 off；unknown 不算就绪。只提示、只排序，不当闸门。 */
export function computeReadiness(input: ReadinessInput, policy: ResolvedPrPolicy["readiness"], lang: Lang = "en"): Readiness {
  const t = T[lang];
  const cond = (key: Exclude<ReadinessKey, "dod">, state: ConditionState, detail: string): ReadinessCondition =>
    policy.enabled[key] ? { key, state, detail } : { key, state: "off", detail };
  const conditions: ReadinessCondition[] = [];

  // 1. checks
  if (input.ci === "passing") conditions.push(cond("checks", "pass", t.ciPassing));
  else if (input.ci === "failing") conditions.push(cond("checks", "fail", t.ciFailing));
  else conditions.push(cond("checks", "unknown", input.ci === "pending" ? t.ciPending : t.ciNone));

  // 2. comments
  if (input.openComments === null) conditions.push(cond("comments", "unknown", t.commentsUnknown));
  else if (input.openComments === 0) conditions.push(cond("comments", "pass", t.commentsOk));
  else conditions.push(cond("comments", "fail", t.commentsOpen(input.openComments)));

  // 3. mergeable
  if (input.mergeable === "CONFLICTING") conditions.push(cond("mergeable", "fail", t.mergeConflict));
  else if (input.waitingOnGate) conditions.push(cond("mergeable", "fail", t.mergeWaiting));
  else if (input.mergeable === "MERGEABLE") conditions.push(cond("mergeable", "pass", t.mergeOk));
  else conditions.push(cond("mergeable", "unknown", t.mergeUnknown));

  // 4. description
  if (input.description === undefined) conditions.push(cond("description", "unknown", t.descUnknown));
  else if (!input.description || !input.description.trim()) conditions.push(cond("description", "fail", t.descNone));
  else {
    const d = checkDescription(input.description, policy);
    if (d.ok) conditions.push(cond("description", "pass", t.descOk));
    else if (d.length < policy.descriptionMinChars) conditions.push(cond("description", "fail", t.descShort(d.length, policy.descriptionMinChars)));
    else conditions.push(cond("description", "fail", t.descMissing(d.missing.map((m) => t.parts[m]))));
  }

  if (input.dod) {
    const { met, total } = input.dod;
    conditions.push({ key: "dod", state: met === total ? "pass" : "fail", detail: t.dod(met, total) });
  }

  const missing = conditions.flatMap((c) => (c.state === "fail" || c.state === "unknown" ? [{ key: c.key, state: c.state, detail: c.detail }] : []));
  return { ready: missing.length === 0, conditions, missing };
}
