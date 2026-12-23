// daily_brief 工具的返回（BTL-319）：和界面同一份 DailyBrief，时间写成 ISO 字符串、去掉界面跳转用的字段。
import type { DailyBrief } from "../../shared/daily-brief";

const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString());

function withoutTarget<T extends { target: unknown }>(row: T): Omit<T, "target"> {
  const x: Partial<T> = { ...row };
  delete x.target;
  return x as Omit<T, "target">;
}

export function briefForTool(b: DailyBrief | null, days: string[]) {
  if (!b) return { brief: null, days };
  const strip = <T extends { target: unknown; since?: number | null }>(row: T) => ({ ...withoutTarget(row), ...(row.since !== undefined && { since: iso(row.since) }) });
  return {
    brief: {
      day: b.day,
      generatedAt: iso(b.generatedAt),
      since: iso(b.since),
      attention: b.attention.map(strip),
      done: b.done.map(({ at, ...x }) => ({ ...strip(x), at: iso(at) })),
      doing: b.doing.map(strip),
      unattended: b.unattended.map(strip),
    },
    days,
  };
}
