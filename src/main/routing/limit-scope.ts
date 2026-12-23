/** 撞的限额管多大范围（BTL-312）：整个账号（换模型没用），还是某个模型 / 用量额度（换下一档能接着干）。 */
export type LimitScope = "account" | "model";
export type ModelFamily = "fable" | "opus" | "sonnet" | "haiku";

/** 从高到低。 */
export const FAMILIES: readonly ModelFamily[] = ["fable", "opus", "sonnet", "haiku"];

/** 别名、完整型号名（claude-opus-…、云厂商前缀、[1m] 后缀）都认出是哪一档；认不出为 null。 */
export function modelFamily(model: string | null | undefined): ModelFamily | null {
  const m = model?.toLowerCase();
  return (m && FAMILIES.find((f) => new RegExp(`(^|[^a-z])${f}([^a-z]|$)`).test(m))) || null;
}

const NAMED = /\b(fable|opus|sonnet|haiku)(?: [\d.]+)?(?: weekly)? limit/i;
/** 额外用量、credits、花费上限用完：套餐里别的模型可能还能用。整个组织没用量了（out of usage，不带 extra / credits）不算。 */
const CREDITS = /spend limit|out of extra usage|usage credit|credit balance/i;

/** 文案里点了名的那一档；没点名为 null。 */
export function limitedFamily(message: string): ModelFamily | null {
  return (NAMED.exec(message)?.[1]?.toLowerCase() as ModelFamily | undefined) ?? null;
}

/** 撞限的是哪个模型：文案点了名的那一档 → 最后一次真正回复用的 → session 记的。终端里 /model 换过时记的那个是过时的。 */
export function limitedModel(message: string, lastModel: string | null, stored: string | null): string | null {
  const named = limitedFamily(message);
  const known = lastModel ?? stored;
  const family = modelFamily(known);
  // 同一档就留完整型号名（注册表按它认）。
  return named !== null && family !== null && family !== named ? named : (known ?? named);
}

export function limitScope(message: string): LimitScope {
  return NAMED.test(message) || CREDITS.test(message) ? "model" : "account";
}
