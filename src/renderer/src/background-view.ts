import type { BgKind, BgKindOverride } from "../../shared/background";

/** 改一种后台任务的覆盖（设置 bgKinds 的 JSON）：值为 undefined 的键删掉，空了的种类整个删掉。 */
export function withKindOverride(json: string, kind: BgKind, patch: Partial<Record<keyof BgKindOverride, BgKindOverride[keyof BgKindOverride] | undefined>>): string {
  let all: Record<string, Record<string, unknown>> = {};
  try {
    const v: unknown = JSON.parse(json);
    if (typeof v === "object" && v !== null && !Array.isArray(v)) all = v as Record<string, Record<string, unknown>>;
  } catch {
    // 坏了的当作没设
  }
  const cur: Record<string, unknown> = { ...(all[kind] ?? {}) };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) delete cur[k];
    else cur[k] = v;
  }
  const next = { ...all };
  if (Object.keys(cur).length > 0) next[kind] = cur;
  else delete next[kind];
  return Object.keys(next).length > 0 ? JSON.stringify(next) : "";
}
