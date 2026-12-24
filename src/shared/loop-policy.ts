/**
 * 评论闭环和 CI 分类（工作流 I）的策略：扁平的点分键，都用默认值（BTL-317）。
 * PR 评论转给 session 和 CI 分类常开，没有总开关（BTL-320），人写的（含提问）也自动转（BTL-324）；回复、resolve、重跑 CI 这些对外的事另有自己的开关。
 */

export type LoopPolicyGroup = "comments" | "ci";

export type LoopPolicyKeyDef =
  | { key: string; group: LoopPolicyGroup; kind: "bool"; default: boolean }
  | { key: string; group: LoopPolicyGroup; kind: "int"; min: number; max: number; default: number }
  | { key: string; group: LoopPolicyGroup; kind: "enum"; options: readonly string[]; default: string }
  | { key: string; group: LoopPolicyGroup; kind: "list"; default: readonly string[] };

const b = (key: string, group: LoopPolicyGroup, d: boolean): LoopPolicyKeyDef => ({ key, group, kind: "bool", default: d });
const i = (key: string, group: LoopPolicyGroup, d: number, min: number, max: number): LoopPolicyKeyDef => ({ key, group, kind: "int", min, max, default: d });
const e = (key: string, group: LoopPolicyGroup, options: readonly string[], d: string): LoopPolicyKeyDef => ({ key, group, kind: "enum", options, default: d });
const l = (key: string, group: LoopPolicyGroup): LoopPolicyKeyDef => ({ key, group, kind: "list", default: [] });

export const ATTRIBUTION_MODES = ["auto", "review", "off"] as const;
export type AttributionMode = (typeof ATTRIBUTION_MODES)[number];

export const LOOP_POLICY_KEYS = [
  e("comments.copilot", "comments", ATTRIBUTION_MODES, "auto"),
  e("comments.human", "comments", ATTRIBUTION_MODES, "auto"),
  e("comments.questions", "comments", ["user", "session"], "session"),
  b("comments.useModel", "comments", true),
  l("comments.ignorePatterns", "comments"),
  i("comments.maxPerDelivery", "comments", 10, 1, 50),
  b("comments.reply", "comments", true),
  b("comments.resolve", "comments", true),
  e("comments.replyLanguage", "comments", ["en", "zh"], "en"),
  i("ci.maxReruns", "ci", 2, 0, 5),
  b("ci.useModel", "ci", true),
  l("ci.envPatterns", "ci"),
  l("ci.codePatterns", "ci"),
  l("ci.flakyTests", "ci"),
  i("ci.autoListThreshold", "ci", 3, 1, 100),
  i("ci.autoListDays", "ci", 30, 1, 365),
] as const satisfies readonly LoopPolicyKeyDef[];

export type LoopPolicyKey = (typeof LOOP_POLICY_KEYS)[number]["key"];

export interface LoopPolicy {
  "comments.copilot": AttributionMode;
  "comments.human": AttributionMode;
  "comments.questions": "user" | "session";
  "comments.useModel": boolean;
  "comments.ignorePatterns": string[];
  "comments.maxPerDelivery": number;
  "comments.reply": boolean;
  "comments.resolve": boolean;
  "comments.replyLanguage": "en" | "zh";
  "ci.maxReruns": number;
  "ci.useModel": boolean;
  "ci.envPatterns": string[];
  "ci.codePatterns": string[];
  "ci.flakyTests": string[];
  "ci.autoListThreshold": number;
  "ci.autoListDays": number;
}
export const LOOP_POLICY_DEFAULTS = Object.fromEntries(
  LOOP_POLICY_KEYS.map((d) => [d.key, d.kind === "list" ? [...d.default] : d.default]),
) as unknown as LoopPolicy;

/** `/…/` 或 `/…/i` 包起来的按正则，其余按不区分大小写的子串。坏的正则返回 null。 */
export function compilePattern(p: string): ((text: string) => boolean) | null {
  const m = /^\/(.+)\/([imsu]*)$/s.exec(p);
  if (m) {
    try {
      const re = new RegExp(m[1], m[2].includes("i") ? m[2] : `${m[2]}i`);
      return (t) => re.test(t);
    } catch {
      return null;
    }
  }
  const needle = p.toLowerCase();
  return (t) => t.toLowerCase().includes(needle);
}
