import { matchAny } from "../../shared/glob";
import type { ResolvedPrPolicy, RiskPathClass } from "../../shared/pr-policy";
import { riskRank, type DiffFile, type Risk, type RiskLevel, type RiskReason, type RiskRule } from "../../shared/assess";

/** 算风险要的全部输入：都是确定的数据，不调模型（设计 §5）。 */
export interface RiskInput {
  files: DiffFile[];
  /** 同一 ticket 还开着的 PR 涉及几个仓库（含这一个）。 */
  openRepoCount: number;
  /** PR 的 CI；读不到为 null。 */
  ci: "pending" | "passing" | "failing" | null;
  ticketType: string | null;
}

export interface RiskStats {
  lines: number;
  files: number;
  generated: number;
}

const pathRule: [RiskPathClass, RiskRule][] = [
  ["migration", "migration"],
  ["auth", "auth"],
  ["publicApi", "public_api"],
  ["config", "config"],
  ["ci", "ci_config"],
];

const RULE_DETAIL: Record<string, string> = {
  migration: "touches a migration or schema",
  auth: "touches auth or permissions",
  public_api: "touches a public API",
  config: "touches config or secrets",
  ci_config: "touches CI config",
};

/** 去掉生成文件之后的改动统计（R6、低风险用）。 */
export function riskStats(files: DiffFile[], p: ResolvedPrPolicy["risk"]): RiskStats {
  let lines = 0;
  let n = 0;
  let generated = 0;
  for (const f of files) {
    if (matchAny(f.path, p.paths.generated)) {
      generated++;
      continue;
    }
    n++;
    lines += f.added + f.deleted;
  }
  return { lines, files: n, generated };
}

const max = (a: RiskLevel, b: RiskLevel): RiskLevel => (riskRank(a) >= riskRank(b) ? a : b);

/**
 * 风险等级，规则版本 2（RISK_RULES_VERSION）。按顺序判断，命中的都记进 reasons。
 * R1（迁移）不能被策略关掉。
 */
export function computeRisk(input: RiskInput, policy: ResolvedPrPolicy["risk"]): Risk & { stats: RiskStats } {
  const reasons: RiskReason[] = [];
  const stats = riskStats(input.files, policy);
  const paths = input.files.map((f) => f.path);
  let level: RiskLevel | null = null;
  const hit = (rule: RiskRule, l: RiskLevel, detail: string, files?: string[]) => {
    reasons.push({ rule, level: l, detail, ...(files && files.length ? { files: files.slice(0, 20) } : {}) });
    level = level ? max(level, l) : l;
  };

  for (const [cls, rule] of pathRule) {
    const matched = paths.filter((p) => matchAny(p, policy.paths[cls]));
    if (matched.length) hit(rule, "high", RULE_DETAIL[rule]!, matched);
  }
  if (stats.lines > policy.size.largeLines || stats.files > policy.size.largeFiles) {
    hit("large_diff", "high", `${stats.lines} lines in ${stats.files} files`);
  }
  if (input.openRepoCount >= 2) hit("multi_repo", "high", `${input.openRepoCount} repos have open PRs for this ticket`);
  const warn: string[] = [];
  if (input.ci === "failing") warn.push("CI failing");
  if (warn.length) hit("check_warnings", "high", warn.join("; "));
  if (input.ticketType) {
    const floor = policy.types.floors[input.ticketType];
    if (floor && floor !== "low") hit("ticket_type", floor, `ticket type ${input.ticketType}`);
  }

  if (level === null) {
    const small = stats.lines <= policy.size.smallLines && stats.files <= policy.size.smallFiles;
    const nonGenerated = input.files.filter((f) => !matchAny(f.path, policy.paths.generated));
    const lowFiles = stats.lines <= 20 || nonGenerated.every((f) => matchAny(f.path, policy.paths.lowRisk));
    const why: string[] = [];
    if (!small) why.push(`${stats.lines} lines in ${stats.files} files`);
    if (!lowFiles) why.push("touches non-test, non-doc files");
    if (input.ci !== "passing") why.push(input.ci !== null ? `CI ${input.ci}` : "no CI result");
    if (why.length === 0) {
      reasons.push({ rule: "low", level: "low", detail: "small, low-risk change with passing CI" });
      level = "low";
    } else {
      reasons.push({ rule: "default", level: "medium", detail: why.join("; ") });
      level = "medium";
    }
  }

  return { level, reasons, stats };
}
