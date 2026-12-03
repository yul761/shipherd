import type { ChildProcess } from "node:child_process";
import type { McpProbe } from "../../shared/types";
import { pathKey } from "../util/env";
import { HOOKS_OFF_ARGS, killTree, SETTING_SOURCES_ARGS, unsafeCmdArg } from "./headless";
import { childLaunch, spawnClaude } from "./launch";
import { M } from "../strings";

/**
 * 读到 init 就结束，模型还没开始回答。不落盘，权限全拒。
 * hook 关掉（HOOKS_OFF_ARGS）；不加 --strict-mcp-config：探测要列的就是用户级 MCP 的工具。
 */
export const PROBE_ARGS = ["-p", "--output-format", "stream-json", "--verbose", "--no-session-persistence", "--permission-mode", "dontAsk", ...SETTING_SOURCES_ARGS, ...HOOKS_OFF_ARGS];

const READ_WORDS = new Set(["get", "list", "search", "read", "view", "fetch", "query", "find", "lookup", "describe", "show", "retrieve", "browse", "count", "check", "status"]);
/** 任何一个词在这里，整个工具就不建议（get_or_create、search_and_replace、execute_query……）。 */
const WRITE_WORDS = new Set([
  "create", "update", "delete", "remove", "transition", "comment", "edit", "write", "add", "set", "send", "post", "put", "patch", "assign",
  "merge", "close", "run", "execute", "replace", "move", "upload", "import", "archive", "insert", "upsert", "modify", "rename", "approve",
  "reject", "publish", "sync", "trigger", "invoke", "call",
  "deploy", "cancel", "reset", "restart", "start", "stop", "save", "apply", "push", "commit", "revoke", "enable", "disable", "kill", "terminate",
  "destroy", "link", "unlink", "mark", "resolve", "change", "install", "uninstall", "clear", "grant", "lock", "unlock", "share", "notify",
  "schedule", "submit", "transfer", "toggle", "fork", "clone", "duplicate",
]);

/** claude 给 server 名做的清洗（验证记录 V3）：非 [A-Za-z0-9_-] 的字符换成 _。 */
const sanitizeServerName = (n: string): string => n.replace(/[^A-Za-z0-9_-]/g, "_");

/** 工具名去掉 mcp__<server>__ 前缀；认得 server 时按最长前缀，否则取最后一个 __ 段。 */
function toolPart(tool: string, servers: string[]): string {
  let best = "";
  for (const s of servers) {
    const prefix = `mcp__${sanitizeServerName(s)}__`;
    if (tool.startsWith(prefix) && prefix.length > best.length) best = prefix;
  }
  if (best) return tool.slice(best.length);
  return tool.split("__").pop() ?? tool;
}

const splitWords = (s: string): string[] =>
  s.replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").replace(/([a-z0-9])([A-Z])/g, "$1 $2").split(/[\s_-]+/).filter(Boolean).map((w) => w.toLowerCase());

/**
 * 只读建议（宁可漏报）：第一个词（跳过开头与 server 名相同的词）必须是查询类动词，且任何位置都没有写类动词。
 */
export function suggestReadOnly(tools: string[], serverNames: string[] = []): string[] {
  const serverWords = new Set(serverNames.flatMap((n) => splitWords(sanitizeServerName(n))));
  return tools.filter((t) => {
    const words = splitWords(toolPart(t, serverNames));
    let i = 0;
    while (i < words.length - 1 && serverWords.has(words[i])) i++;
    return words.length > 0 && READ_WORDS.has(words[i]) && !words.some((w) => WRITE_WORDS.has(w));
  });
}

export function parseInitMessage(line: string): McpProbe | null {
  let v: unknown;
  try {
    v = JSON.parse(line);
  } catch {
    return null;
  }
  if (!v || typeof v !== "object") return null;
  const o = v as { type?: unknown; subtype?: unknown; tools?: unknown; mcp_servers?: unknown };
  if (o.type !== "system" || o.subtype !== "init") return null;
  const tools = (Array.isArray(o.tools) ? o.tools : []).filter((t): t is string => typeof t === "string" && t.startsWith("mcp__")).sort();
  const servers = (Array.isArray(o.mcp_servers) ? o.mcp_servers : []).flatMap((s) => {
    const x = s as { name?: unknown; status?: unknown } | null;
    return x && typeof x.name === "string" ? [{ name: x.name, status: typeof x.status === "string" ? x.status : "" }] : [];
  });
  return { servers, tools, suggested: suggestReadOnly(tools, servers.map((s) => s.name)) };
}

const PROBE_TIMEOUT_MS = 60_000;
const BUF_LIMIT = 8 * 1024 * 1024;

/**
 * 起一个 headless claude，读到 init 就杀掉整棵进程树（不留下 MCP server 孤儿进程）。
 * env 由调用方用 headlessEnv() 生成；prompt 只走 stdin。超时、取消、提前退出都会 settle。
 */
export function probeMcpTools(o: { claudePath: string; cwd: string; env: Record<string, string>; timeoutMs?: number; signal?: AbortSignal; mcpConfigs?: string[] }): Promise<McpProbe> {
  return new Promise((resolve, reject) => {
    const args = o.mcpConfigs?.length ? [...PROBE_ARGS, "--mcp-config", ...o.mcpConfigs] : PROBE_ARGS;
    let child: ChildProcess | undefined;
    let done = false;
    let buf = "";
    /** 唯一杀进程的地方：每次探测最多杀一次。killNow：app 正在退出，直接 SIGKILL。 */
    const finish = (err: Error | null, value?: McpProbe, killNow = false): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      o.signal?.removeEventListener("abort", onAbort);
      if (child) {
        killTree(child, killNow);
        // 后代进程可能还握着管道：放手，不等 close。
        child.stdin?.destroy();
        child.stdout?.destroy();
      }
      if (err) reject(err);
      else resolve(value as McpProbe);
    };
    const timer = setTimeout(() => finish(new Error(M().probeTimeout)), o.timeoutMs ?? PROBE_TIMEOUT_MS);
    function onAbort(): void {
      // app 正在退出：直接杀，不等宽限期（由 finish 杀，只杀一次）。
      finish(new Error(M().cancelled), undefined, true);
    }

    if (o.signal?.aborted) {
      finish(new Error(M().cancelled));
      return;
    }
    // 启动方式只解析一次：检查和启动用同一个结果（P5-PF10）。只有认不出 shim、必须经过 cmd.exe 时才需要这道检查。
    const launch = childLaunch(o.claudePath, args, process.platform, { pathValue: o.env[pathKey(o.env)] });
    if (launch.viaCmd && unsafeCmdArg(args, o.claudePath, process.platform) !== null) {
      finish(new Error(M().cmdUnsafeShort));
      return;
    }
    try {
      child = spawnClaude(launch, { cwd: o.cwd, env: o.env, stdio: ["pipe", "pipe", "ignore"] });
    } catch (e) {
      finish(e instanceof Error ? e : new Error(String(e)));
      return;
    }
    o.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      buf += chunk;
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const probe = parseInitMessage(buf.slice(0, i));
        buf = buf.slice(i + 1);
        if (probe) {
          // 假设（验证记录 V3）：init 在第一次模型请求之前发出（init 约 2 秒，第一条 assistant 约 5 秒），
          // 所以读到 init 就杀进程不会花输出 token。任务 16 会用真实 claude 验证。
          finish(null, probe);
          return;
        }
      }
      if (buf.length > BUF_LIMIT) finish(new Error(M().probeTooLarge));
    });
    child.on("error", (e) => finish(e));
    child.on("close", () => {
      // 最后一行可能没有换行符。
      const last = parseInitMessage(buf);
      if (last) finish(null, last);
      else finish(new Error(M().probeNoInit));
    });
    child.stdin?.on("error", () => undefined);
    child.stdin?.end("Reply with OK.", "utf8");
  });
}
