import { BACKGROUND_KINDS, BG_KINDS, type BgKind, type BgKindDef } from "../../shared/background";

/**
 * 登记表现在是空的。时段、让路、并发这些通用行为用这里的假种类验；
 * import 这个文件就把它们登记进表里（每个测试文件自己一份模块，不会串到别的文件）。
 */
const add = (name: string, o: Partial<BgKindDef>): BgKind => {
  const kind = name as BgKind;
  (BG_KINDS as unknown as BgKind[]).push(kind);
  BACKGROUND_KINDS[kind] = { kind, owner: "test", priority: "low", idleEligible: true, interruptible: true, resumable: true, concurrency: 1, task: null, listed: true, ...o };
  return kind;
};

export const LOW = add("test_low", { priority: "low" });
export const LOW_PAIR = add("test_low_pair", { priority: "low", concurrency: 2 });
export const NORMAL = add("test_normal", { priority: "normal", concurrency: 2 });
export const HIGH = add("test_high", { priority: "high", idleEligible: false });
export const UNLISTED = add("test_unlisted", { priority: "low", listed: false });
