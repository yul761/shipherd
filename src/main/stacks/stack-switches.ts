import type { StackPolicyKey, StackSwitches } from "../../shared/stacks";
import type { SettingsRepo } from "../db/settings-repo";
import type { StackPolicyService } from "./stack-policy";

/** 栈策略里用户还能改的两项（BTL-317）；其余按默认值。 */
export const STACK_USER_KEYS: readonly StackPolicyKey[] = ["autoRebase", "overview"];

export interface StackSwitchesDeps {
  policy: StackPolicyService;
  settings: Pick<SettingsRepo, "get" | "set">;
}

/**
 * 设置 → 工作流程里栈的两个开关。写的都是全局层；产品、仓库层以前存过不一样的值时照旧生效，
 * 这里列出来，用户点「都跟这里一样」才清掉。总览要同时有对外动作开关（externalIssuePost）和 overview = issue。
 */
export function stackSwitches({ policy, settings }: StackSwitchesDeps) {
  const global = () => policy.forSlug(null);
  const others = () => {
    const g = global();
    return policy.layers().filter(
      (l) => l.scope.kind !== "global" && STACK_USER_KEYS.some((k) => l.overrides[k] !== undefined && l.overrides[k] !== g[k]),
    );
  };
  const writeGlobal = (key: "autoRebase" | "overview", value: boolean | "issue" | undefined): void => {
    const next: Record<string, unknown> = { ...policy.overrides({ kind: "global" }), [key]: value };
    if (value === undefined) delete next[key];
    policy.setLayer({ kind: "global" }, next);
  };
  return {
    get: (): StackSwitches => ({
      autoRebase: global().autoRebase,
      overviewIssue: global().overview === "issue" && settings.get("externalIssuePost") === "1",
      others: others().map((l) => l.label),
    }),
    set(patch: { autoRebase?: boolean; overviewIssue?: boolean }): void {
      if (patch.autoRebase !== undefined) writeGlobal("autoRebase", patch.autoRebase);
      if (patch.overviewIssue !== undefined) {
        settings.set("externalIssuePost", patch.overviewIssue ? "1" : "0");
        writeGlobal("overview", patch.overviewIssue ? "issue" : undefined);
      }
    },
    followGlobal(): void {
      for (const l of others()) {
        const rest = { ...l.overrides };
        for (const k of STACK_USER_KEYS) delete rest[k];
        policy.setLayer(l.scope, rest);
      }
    },
  };
}
