import type { ProfileCandidate } from "../../shared/interrupts";

/** 候选按仓库分组（保持扫描给的顺序）。 */
export function groupCandidates(cs: readonly ProfileCandidate[]): { slug: string; items: ProfileCandidate[] }[] {
  const out = new Map<string, ProfileCandidate[]>();
  for (const x of cs) {
    const list = out.get(x.slug) ?? [];
    list.push(x);
    out.set(x.slug, list);
  }
  return [...out].map(([slug, items]) => ({ slug, items }));
}

export const pickKey = (slug: string, rule: string) => `${slug}\n${rule}`;

/** 默认勾上的：模型没标「值得再看一眼」的 Bash 规则。MCP 工具只按名字判断，默认不勾，要用户自己看。 */
export function defaultPicks(cs: readonly ProfileCandidate[]): Set<string> {
  return new Set(cs.filter((x) => !x.caution && !x.rule.startsWith("mcp__")).map((x) => pickKey(x.slug, x.rule)));
}
