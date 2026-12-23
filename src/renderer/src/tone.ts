import { shortTime } from "./time-text";

export type Tone = "ok" | "warn" | "danger" | "muted";

/** 语气对应的现有 pill 样式（不新增颜色）。 */
export const TONE_PILL: Record<Tone, string> = { ok: "approved", warn: "pending", danger: "changes", muted: "none" };

export const timeText = (ms: number) => shortTime(ms);
