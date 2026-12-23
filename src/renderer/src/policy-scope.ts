import type { PolicyScope } from "../../shared/policy-scope";

/** 下拉框的值 global / product:<id> / repo:<slug> 和层的互转。 */
export const policyScopeKey = (s: PolicyScope): string => (s.kind === "global" ? "global" : s.kind === "product" ? `product:${s.productId}` : `repo:${s.slug}`);
export function policyScopeFromKey(v: string): PolicyScope {
  if (v.startsWith("product:")) return { kind: "product", productId: Number(v.slice(8)) };
  if (v.startsWith("repo:")) return { kind: "repo", slug: v.slice(5) };
  return { kind: "global" };
}
