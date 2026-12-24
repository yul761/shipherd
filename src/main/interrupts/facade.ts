import type { InterruptsAction, InterruptsActResult, InterruptsState, ProfileScan } from "../../shared/interrupts";
import type { PermissionProfileService } from "../permissions/profile-service";
import type { ChoiceService } from "./choices";

const LIST_MAX = 200;
const RULE_MAX = 500;

export interface InterruptsFacadeDeps {
  profiles: Pick<PermissionProfileService, "rules" | "state" | "scan" | "explain" | "decide" | "remove">;
  choices: Pick<ChoiceService, "list" | "unreviewed" | "review">;
}

/** 设置页「权限档案」和「轮到你」页「替你做的选择」的 IPC 门面（ws-j）。 */
export class InterruptsFacade {
  constructor(private readonly d: InterruptsFacadeDeps) {}

  state(): InterruptsState {
    return { profiles: this.d.profiles.rules(), autoChoices: this.d.choices.list(), unreviewed: this.d.choices.unreviewed() };
  }

  profiles(): ProfileScan {
    return this.d.profiles.state();
  }

  async scan(explain: boolean): Promise<ProfileScan> {
    await this.d.profiles.scan();
    return explain ? this.d.profiles.explain() : this.d.profiles.state();
  }

  async act(a: InterruptsAction): Promise<InterruptsActResult> {
    switch (a.op) {
      case "profile_decide":
        this.d.profiles.decide(a.slug, a.confirm, a.dismiss);
        break;
      case "profile_remove":
        this.d.profiles.remove(a.slug, a.rule);
        break;
      case "choices_review":
        this.d.choices.review(a.ids);
        break;
    }
    return { state: this.state() };
  }
}

const str = (v: unknown, max: number): string => {
  if (typeof v !== "string" || v.length > max) throw new Error("invalid interrupts action");
  return v;
};
const strList = (v: unknown): string[] => {
  if (!Array.isArray(v) || v.length > LIST_MAX) throw new Error("invalid interrupts action");
  return v.map((x) => str(x, RULE_MAX));
};
const id = (v: unknown): number => {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v <= 0) throw new Error("invalid interrupts action");
  return v;
};

/** IPC 参数检查（规则本身的安全检查在 PermissionProfileService.decide 里）。 */
export function interruptsActionArg(v: unknown): InterruptsAction {
  const o = v as Record<string, unknown> | null;
  if (!o || typeof o !== "object") throw new Error("invalid interrupts action");
  switch (o.op) {
    case "profile_decide":
      return { op: "profile_decide", slug: str(o.slug, 201), confirm: strList(o.confirm), dismiss: strList(o.dismiss) };
    case "profile_remove":
      return { op: "profile_remove", slug: str(o.slug, 201), rule: str(o.rule, RULE_MAX) };
    case "choices_review":
      if (o.ids === null) return { op: "choices_review", ids: null };
      if (!Array.isArray(o.ids) || o.ids.length > LIST_MAX) throw new Error("invalid interrupts action");
      return { op: "choices_review", ids: o.ids.map(id) };
    default:
      throw new Error("invalid interrupts action");
  }
}
