/**
 * 默认模型（BTL-311）：设置里的 defaultModel 是上限。Shipherd 开的 session 和后台 claude -p 都过 capModel；
 * 空字符串 = 跟 Claude Code 自己的默认，什么都不改。用户自己在终端里 /model 选的不受它限制。
 */
import { isModelName } from "./model-routing";

/** 从低到高；名字里带哪个词就算哪一档（别名、claude-sonnet-… 这样的全名、high / mid / low）。 */
const FAMILIES: ReadonlyArray<readonly [RegExp, number]> = [
  [/haiku|^low$/i, 1], [/sonnet|^mid$/i, 2], [/opus|^high$/i, 3], [/fable/i, 4],
];

const ALIAS = /^(haiku|sonnet|opus|fable)(\[1m\])?$/i;

const rank = (model: string): number | null => FAMILIES.find(([re]) => re.test(model))?.[1] ?? null;

/** 实际用哪个模型：没设默认照要的；设了就不超过默认，比不出高低的也用默认。null = 不传 --model。 */
export function capModel(requested: string | null | undefined, def: string): string | null {
  if (!def) return requested ?? null;
  if (!requested || requested === def) return def;
  const r = rank(requested);
  const d = rank(def);
  if (r === null || d === null || r > d) return def;
  // 默认填的是完整模型名、要的是同一档的别名（别名指最新版本）：用默认那个版本。
  return r === d && ALIAS.test(requested) && !ALIAS.test(def) ? def : requested;
}

/** 已经拼好的 claude 参数过一遍上限（分叉照抄开发 session 的参数时用）。 */
export function capModelArgs(args: readonly string[], def: string): string[] {
  const at = args.indexOf("--model");
  const model = capModel(at >= 0 ? args[at + 1] : null, def);
  if (!model) return [...args];
  return at >= 0 ? args.map((a, i) => (i === at + 1 ? model : a)) : ["--model", model, ...args];
}

/** 撞限后自动换的下一个模型：跳过高于默认模型的；没有就是 null。 */
export function nextUnderDefault(current: string | null, next: (m: string | null) => string | null, def: string): string | null {
  const from = capModel(current, def);
  let n = next(from);
  for (let i = 0; n && i < 10 && (n === from || capModel(n, def) !== n); i++) n = next(n);
  return n && n !== from && capModel(n, def) === n ? n : null;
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
  // 1M 上下文的版本要带着：不带的话重开会丢掉大窗口。
  if (family) return { model: /\b1M\b|\[1m\]/i.test(name) ? `${family}[1m]` : family };
  return isModelName(name) ? { model: name } : null;
}
