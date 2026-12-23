/**
 * 默认模型（BTL-311）：设置里的 defaultModel 是上限。Shipherd 开的 session 和后台 claude -p 都过 capModel；
 * 空字符串 = 跟 Claude Code 自己的默认，什么都不改。用户自己在终端里 /model 选的不受它限制。
 */
import { isModelName } from "./model-routing";

/** 从低到高；名字里带哪个词就算哪一档（别名、claude-sonnet-… 这样的全名、high / mid / low）。 */
const FAMILIES: ReadonlyArray<readonly [RegExp, number]> = [
  [/haiku|^low$/i, 1], [/sonnet|^mid$/i, 2], [/opus|^high$/i, 3], [/fable/i, 4],
];

const rank = (model: string): number | null => FAMILIES.find(([re]) => re.test(model))?.[1] ?? null;

/** 实际用哪个模型：没设默认照要的；设了就不超过默认，比不出高低的也用默认。null = 不传 --model。 */
export function capModel(requested: string | null | undefined, def: string): string | null {
  if (!def) return requested ?? null;
  if (!requested || requested === def) return def;
  const r = rank(requested);
  const d = rank(def);
  return r === null || d === null || r > d ? def : requested;
}

/** Agent 工具的 model 参数只认别名：模型名里带哪个词就是哪个别名；认不出来给 null。 */
export const familyOf = (model: string): string | null => /\b(fable|opus|sonnet|haiku)\b/i.exec(model)?.[1]?.toLowerCase() ?? null;

/** /model 打印的那一行选了什么：{ model: null } 是选回「默认」；不是换模型（Kept model…）或认不出来给 null。 */
export function chosenModel(output: string): { model: string | null } | null {
  // eslint-disable-next-line no-control-regex
  const text = output.replace(/\u001b\[[0-9;]*m/g, "").replace(/`/g, "");
  const m = /^Set model to (.+?)(?:\s+and saved\b.*|\s+\(saved\b.*)?$/s.exec(text.trim());
  if (!m) return null;
  const name = m[1]!.trim();
  if (/^default\b/i.test(name)) return { model: null };
  const family = familyOf(name);
  if (family) return { model: family };
  return isModelName(name) ? { model: name } : null;
}
