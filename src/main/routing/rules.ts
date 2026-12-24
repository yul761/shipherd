import type { LimitHit, LimitKind } from "../../shared/availability";

export const RESET_MAX_AHEAD_MS = 8 * 86_400_000;
export const RESET_PAST_SLACK_MS = 60_000;
const MESSAGE_MAX = 300;

interface Rule {
  category: LimitKind;
  re: RegExp;
  accountLevel: boolean;
}

/** 按行匹配的文字规则，顺序就是优先级（2.1.0 的 classifyLimit）。第一行命中的作为 message。 */
const TEXT_RULES: readonly Rule[] = [
  text("issue with the selected model|may not exist or you may not have access|model_not_found|^(?=.*not_found_error)(?=.*model)", "model_unavailable", false),
  text("usage limit reached|usage credit limit reached|spend limit reached|(?:5-hour|weekly|opus(?: weekly)?|session) limit reached|hit your (?!fast limit)(?:[\\w/'’-]+ ){0,4}limit|reached your (?:fable|opus|sonnet|haiku)(?: [\\d.]+)?(?: weekly)? limit|out of (?:extra )?usage|credit balance (?:is )?too low|billing_error|usage limit is set to \\$0", "usage_limit", true),
  text("overloaded_error|\\boverloaded\\b", "overloaded", false),
  text("rate_limit_error|rate.?limit|too many requests|ThrottlingException|too many tokens|quota", "rate_limit", false),
];

function text(pattern: string, category: LimitKind, accountLevel: boolean): Rule {
  return { re: new RegExp(pattern, "i"), category, accountLevel };
}

/** 文字规则没认出时看状态码；also 是整段文字还要匹配的。 */
const STATUS_RULES: readonly { status: number; also: RegExp | null; category: LimitKind }[] = [
  { status: 429, also: null, category: "rate_limit" },
  { status: 529, also: null, category: "overloaded" },
  { status: 404, also: /model/i, category: "model_unavailable" },
];

/** "limit reached|<epoch>" 形式的重置时间。 */
const RESET_EPOCH_RE = /limit reached\|(?<epoch>\d{10}|\d{13})/i;

const API_ERROR_RE = /API Error:\s*(\d{3})\b/;
const cut = (s: string): string => s.trim().slice(0, MESSAGE_MAX);

export interface DetailedHit {
  hit: LimitHit;
  accountLevel: boolean;
}

export interface ClassifyInput {
  text: string;
  apiStatus: number | null;
  now: number;
  timeZone?: string;
}

/** 把一段报错归类；认不出返回 null。文字规则先于状态码。 */
export function classifyDetailed(i: ClassifyInput): DetailedHit | null {
  const lines = i.text.split("\n");
  const hit = (category: LimitKind, accountLevel: boolean, line: string | null): DetailedHit => ({
    hit: {
      kind: category,
      resetsAt: resolveReset(i.text, i.now, i.timeZone),
      message: cut(line ?? i.text) || (i.apiStatus !== null ? `API status ${i.apiStatus}` : category),
    },
    accountLevel,
  });
  for (const r of TEXT_RULES) {
    const line = lines.find((l) => r.re.test(l));
    if (line !== undefined) return hit(r.category, r.accountLevel, line);
  }
  const fromText = API_ERROR_RE.exec(i.text);
  const sources: [number | null, string | null][] = [
    [i.apiStatus, null],
    [fromText ? Number(fromText[1]) : null, fromText ? (lines.find((l) => API_ERROR_RE.test(l)) ?? null) : null],
  ];
  for (const [status, line] of sources) {
    if (status === null) continue;
    const r = STATUS_RULES.find((s) => s.status === status && (s.also === null || s.also.test(i.text)));
    if (r) return hit(r.category, false, line);
  }
  return null;
}

// ---- 重置时间 ----

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const RESETS_RE = /resets? (?:at )?(?:([A-Za-z]{3,9}) (\d{1,2}),?(?: at)? )?(?:(\d{1,2})(?::(\d{2}))?\s?(am|pm)?)?(?: \(([A-Za-z_]+\/[A-Za-z_]+|UTC)\))?/i;

function parts(ms: number, tz: string): { y: number; mo: number; d: number; h: number; mi: number; s: number } {
  const f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" });
  const g: Record<string, number> = {};
  for (const p of f.formatToParts(new Date(ms))) if (p.type !== "literal") g[p.type] = Number(p.value);
  return { y: g.year!, mo: g.month! - 1, d: g.day!, h: g.hour!, mi: g.minute!, s: g.second! };
}

function offsetMs(tz: string, ms: number): number {
  const p = parts(ms, tz);
  return Date.UTC(p.y, p.mo, p.d, p.h, p.mi, p.s) - Math.floor(ms / 1000) * 1000;
}

/** 某时区的墙上时间 → UTC 毫秒。迭代两次处理夏令时边界。 */
function wallToUtc(tz: string, y: number, mo: number, d: number, h: number, mi: number): number {
  const wall = Date.UTC(y, mo, d, h, mi);
  let guess = wall - offsetMs(tz, wall);
  guess = wall - offsetMs(tz, guess);
  return guess;
}

interface WallParts { monName?: string; day?: string; hour?: string; minute?: string; ampm?: string; tz?: string }

/** 墙上时间（可带日期、时区）→ 下一次出现的时刻。 */
function fromWall(p: WallParts, now: number, timeZone: string | undefined, inRange: (t: number) => number | null): number | null {
  const month = p.monName ? MONTHS.indexOf(p.monName.slice(0, 3).toLowerCase()) : -1;
  const hasDate = month >= 0 && !!p.day;
  if (!hasDate && !p.hour) return null;
  try {
    const tz = p.tz ?? timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    let h = 0;
    let mi = 0;
    if (p.hour) {
      h = Number(p.hour);
      mi = p.minute ? Number(p.minute) : 0;
      const ap = p.ampm?.toLowerCase();
      if (ap === "pm" && h < 12) h += 12;
      else if (ap === "am" && h === 12) h = 0;
      if (h > 23 || mi > 59) return null;
    }
    const today = parts(now, tz);
    if (hasDate) {
      const day = Number(p.day);
      let t = wallToUtc(tz, today.y, month, day, h, mi);
      if (t < now - RESET_PAST_SLACK_MS) t = wallToUtc(tz, today.y + 1, month, day, h, mi);
      return inRange(t);
    }
    let t = wallToUtc(tz, today.y, today.mo, today.d, h, mi);
    if (t < now - RESET_PAST_SLACK_MS) t = wallToUtc(tz, today.y, today.mo, today.d + 1, h, mi);
    return inRange(t);
  } catch {
    // 不认识的时区名。
    return null;
  }
}

/** epoch 形式匹配上但超出范围就是 null，不再看 "resets …"（和 2.1.0 一样）。 */
export function resolveReset(text: string, now: number, timeZone?: string): number | null {
  const inRange = (t: number): number | null => (t < now - RESET_PAST_SLACK_MS || t > now + RESET_MAX_AHEAD_MS ? null : t);
  const epoch = RESET_EPOCH_RE.exec(text)?.groups?.epoch;
  if (epoch) return inRange(epoch.length >= 13 ? Number(epoch) : Number(epoch) * 1000);
  const m = RESETS_RE.exec(text);
  if (!m) return null;
  const [, monName, day, hour, minute, ampm, tz] = m;
  if (!(monName && day) && !hour) return null;
  return fromWall({ monName, day, hour, minute, ampm, tz }, now, timeZone, inRange);
}
