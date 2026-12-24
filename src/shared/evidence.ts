// 完成证据：session 用 submit_evidence 交的检查输出、验收对照、截图路径。主进程、渲染进程、MCP server 共用。

export const EVIDENCE_KINDS = ["check", "acceptance", "ui", "not_run"] as const;
export type EvidenceKind = (typeof EVIDENCE_KINDS)[number];

export const EVIDENCE_CATEGORIES = ["test", "lint", "typecheck", "build", "other"] as const;
export type EvidenceCategory = (typeof EVIDENCE_CATEGORIES)[number];

/** 证据、PR 评估对着的那一份代码：仓库、分支、提交。 */
export interface ReviewTarget {
  repoSlug: string;
  branch: string;
  headSha: string;
}

export interface EvidenceItem {
  id: number;
  prId: number | null;
  ticketKey: string | null;
  sessionId: string | null;
  target: ReviewTarget;
  kind: EvidenceKind;
  category: EvidenceCategory | null;
  name: string;
  command: string | null;
  claimed: "pass" | "fail" | null;
  summary: string;
  createdAt: number;
  /** 对应 ticket 的哪一条验收条件（BTL-318）；没指明为 null。 */
  dodId?: number | null;
  /** 截图存在 Shipherd 数据目录里的文件名；没存为 null。 */
  image?: string | null;
}

// ---------------------------------------------------------------- submit_evidence 的参数（MCP 和主进程各验一次）
export const EVIDENCE_LIMITS = { checks: 30, acceptance: 50, ui: 20, notRun: 20, output: 2000, text: 500, notes: 2000 } as const;

export interface SubmitEvidenceArgs {
  checks: { name: string; category: EvidenceCategory; command: string; result: "pass" | "fail"; output: string; dod?: number[] }[];
  acceptance: { criterion: string; how: string; dod?: number[] }[];
  ui?: { path: string; note?: string; dod?: number[] }[];
  notRun?: { name: string; category?: EvidenceCategory; reason: string }[];
  notes?: string;
}

const cut = (s: unknown, n: number): string => {
  const t = typeof s === "string" ? s : "";
  return t.length > n ? `${t.slice(0, n)}…` : t;
};
const isCategory = (v: unknown): v is EvidenceCategory => typeof v === "string" && (EVIDENCE_CATEGORIES as readonly string[]).includes(v);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** dod：一个编号或几个编号（BTL-318）。 */
const dodIds = (v: unknown): { dod?: number[] } => {
  const ids = [...new Set((Array.isArray(v) ? v : [v]).filter((x): x is number => Number.isSafeInteger(x) && (x as number) > 0))].slice(0, L_DOD);
  return ids.length ? { dod: ids } : {};
};
const L_DOD = 50;

/** 宽松地解析 submit_evidence 的参数：截断超长的、丢掉不成形的；没有检查、验收、notRun、指明了验收条件的截图时返回 null。 */
export function parseSubmitEvidence(raw: unknown): SubmitEvidenceArgs | null {
  const r = obj(raw);
  const L = EVIDENCE_LIMITS;
  const checks = arr(r.checks).slice(0, L.checks).map(obj).flatMap((c) => {
    const name = cut(c.name, L.text).trim();
    const command = cut(c.command, L.text).trim();
    if (!name && !command) return [];
    const result: "pass" | "fail" | null = c.result === "pass" || c.result === "fail" ? c.result : null;
    if (!result) return [];
    return [{ name: name || command, category: isCategory(c.category) ? c.category : "other", command, result, output: cut(c.output, L.output), ...dodIds(c.dod) }];
  });
  const acceptance = arr(r.acceptance).slice(0, L.acceptance).map(obj).flatMap((a) => {
    const criterion = cut(a.criterion, L.text).trim();
    return criterion ? [{ criterion, how: cut(a.how, L.text).trim(), ...dodIds(a.dod) }] : [];
  });
  const ui = arr(r.ui).slice(0, L.ui).map(obj).flatMap((u) => {
    const path = cut(u.path, L.text).trim();
    return path ? [{ path, note: cut(u.note, L.text).trim() || undefined, ...dodIds(u.dod) }] : [];
  });
  const notRun = arr(r.notRun).slice(0, L.notRun).map(obj).flatMap((n) => {
    const name = cut(n.name, L.text).trim();
    const reason = cut(n.reason, L.text).trim();
    return name && reason ? [{ name, category: isCategory(n.category) ? n.category : undefined, reason }] : [];
  });
  // 只有截图时要指明验收条件，不然不知道它证明什么。
  if (checks.length === 0 && acceptance.length === 0 && notRun.length === 0 && !ui.some((u) => u.dod)) return null;
  const notes = cut(r.notes, L.notes).trim();
  return { checks, acceptance, ...(ui.length ? { ui } : {}), ...(notRun.length ? { notRun } : {}), ...(notes ? { notes } : {}) };
}

