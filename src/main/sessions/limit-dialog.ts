import type { LimitHit } from "../../shared/availability";
import { classifyLimit } from "../claude/limits";
import { aboveInputBox, permissionOnScreen } from "./screen";

/** 菜单项那一行：「1. …」，选中的带「❯」。 */
const OPTION = /^\s*[│|]?\s*(❯)?\s*\d+\.\s/;
/** 限额菜单（/rate-limit-options）的固定选项：整行就是一个菜单项。 */
const WAIT_OPTION = /^\s*[│|]?\s*❯?\s*\d+\.\s*Stop and wait for limit to reset/i;
/** 「这周的某模型用完了，换吗」那个提问。 */
const SWITCH_QUESTION = /reached your [\w. -]+ limit.*Switch models\?/i;
/** 菜单上面认限额文案的行数、下面最多几行提示。 */
const HEADER_LINES = 6;
const FOOTER_LINES = 3;

const blank = (l: string): boolean => /^[\s│|╭╮╰╯─]*$/.test(l);

/**
 * 只停在终端对话框里的限额提示（对话记录里没有那条报错）。必须是屏幕最下面一个开着的菜单：有选中项，且菜单里有限额菜单的固定选项
 * 或菜单正上方是那句提问。屏幕上只是提到限额（在看代码、读日志、输入框里打字、权限确认的 diff）不算。
 */
export function limitDialog(lines: string[], now: number): LimitHit | null {
  if (aboveInputBox(lines) !== null || permissionOnScreen(lines)) return null;
  let selected = lines.length - 1;
  while (selected >= 0 && OPTION.exec(lines[selected]!)?.[1] !== "❯") selected--;
  if (selected < 0) return null;
  let first = selected;
  while (first > 0 && OPTION.test(lines[first - 1]!)) first--;
  let end = selected + 1;
  while (end < lines.length && OPTION.test(lines[end]!)) end++;
  if (lines.slice(end).filter((l) => !blank(l)).length > FOOTER_LINES) return null;
  const header = lines.slice(0, first).filter((l) => !blank(l)).slice(-HEADER_LINES);
  if (!lines.slice(first, end).some((l) => WAIT_OPTION.test(l)) && !SWITCH_QUESTION.test(header.join(" "))) return null;
  for (const line of header.reverse()) {
    const hit = classifyLimit({ text: line.replace(/^\s*[│|]\s*|\s*[│|]\s*$/g, "").trim(), apiStatus: null, now });
    if (hit?.kind === "usage_limit") return hit;
  }
  return { kind: "usage_limit", resetsAt: null, message: "usage limit reached" };
}
