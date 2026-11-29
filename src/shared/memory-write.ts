// 模型往三个记忆 server 里写的 remember / forget（BTL-280）：hook 程序按它挂 matcher、裁信封，主进程按它认信封。
// hook 程序也 import 这个文件：不能 import Node 模块和 main 里的东西。
import { isHeadlessEnvelope, type HookEnvelope } from "./hook-envelope";
import { FEATURE_SERVER, MEMORY_SERVER, WORKSPACE_SERVER } from "./memory";

/** 三个记忆 server 的 remember 和 forget（hook 的 matcher 也用它，见 project-mcp.ts）。 */
export const MEMORY_WRITE_MATCHER = `mcp__(${MEMORY_SERVER}|${FEATURE_SERVER}|${WORKSPACE_SERVER})__(remember|forget)`;
const MEMORY_WRITE_RE = new RegExp(`^${MEMORY_WRITE_MATCHER}$`);

export type MemoryServerName = typeof MEMORY_SERVER | typeof FEATURE_SERVER | typeof WORKSPACE_SERVER;

/** 一次模型往记忆 server 里写（remember）或忘（forget）。 */
export type MemoryWrite =
  | { server: MemoryServerName; op: "remember"; author: string; text: string; consolidate: boolean; superseded: string | null; at: number }
  | { server: MemoryServerName; op: "forget"; author: string; factKey: string; at: number };

/** hook 信封是一次记忆写入（成功的 PostToolUse）：哪个 server、谁写的、写了什么；不是为 null。 */
export function memoryWriteFromEnvelope(env: HookEnvelope): MemoryWrite | null {
  if (isHeadlessEnvelope(env)) return null;
  const p = env.payload && typeof env.payload === "object" ? (env.payload as Record<string, unknown>) : null;
  if (!p || p.hook_event_name !== "PostToolUse" || typeof p.tool_name !== "string") return null;
  const m = MEMORY_WRITE_RE.exec(p.tool_name);
  if (!m) return null;
  const author = env.shipherdSession ?? (typeof p.session_id === "string" ? p.session_id : null);
  if (!author) return null;
  const input = p.tool_input && typeof p.tool_input === "object" ? (p.tool_input as Record<string, unknown>) : {};
  const server = m[1] as MemoryServerName;
  if (m[2] === "forget") {
    return typeof input.factKey === "string" && input.factKey ? { server, op: "forget", author, factKey: input.factKey, at: env.receivedAt } : null;
  }
  if (typeof input.text !== "string" || !input.text.trim()) return null;
  const superseded = typeof p.superseded === "string" && p.superseded.trim() ? p.superseded : null;
  return { server, op: "remember", author, text: input.text, consolidate: input.consolidate === true, superseded, at: env.receivedAt };
}

/** remember 的工具结果里 StateCore 回的 superseded（被这条取代的旧笔记原文）。结果的几种形状都认：JSON 文本、content 数组、对象。 */
export function supersededFromToolResponse(r: unknown): string | null {
  const pick = (v: unknown): string | null => {
    if (typeof v === "string") {
      try {
        return pick(JSON.parse(v));
      } catch {
        return null;
      }
    }
    if (Array.isArray(v)) {
      for (const x of v) {
        const s = pick(x);
        if (s) return s;
      }
      return null;
    }
    if (!v || typeof v !== "object") return null;
    const o = v as Record<string, unknown>;
    if (typeof o.superseded === "string") return o.superseded;
    if (o.type === "text" && typeof o.text === "string") return pick(o.text);
    if (o.content !== undefined) return pick(o.content);
    return null;
  };
  return pick(r);
}
