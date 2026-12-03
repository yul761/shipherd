import type { ClaudeHealth } from "../../shared/types";
import { execText, type ExecText } from "../util/exec";

/** Shipherd 依赖的 Claude Code 参数；缺任何一个都要在设置页报警。 */
export const REQUIRED_FLAGS = [
  "--print",
  "--session-id",
  "--resume",
  "--fork-session",
  "--mcp-config",
  "--output-format",
  "--json-schema",
  "--allowedTools",
  "--disallowedTools",
  "--no-session-persistence",
  "--permission-mode",
  /** 后台运行只读用户级设置（headlessArgs / PROBE_ARGS）。老版本没有它，每次后台运行都会失败。 */
  "--setting-sources",
  // 总控 session：每个仓库一个 --add-dir（多仓库 ticket）。
  "--add-dir",
  // 交互 session：自动启用仓库 .mcp.json 里的 server（projectMcpApprovalSettings）；后台运行也靠它关 hook。
  "--settings",
  /** 后台运行只加载 Shipherd 传的 MCP（headlessArgs，BTL-291）。老版本没有它，不需要 tracker 的后台运行都会失败。 */
  "--strict-mcp-config",
] as const;

/** 有就用、没有也能跑的参数：模型路由传 --model / --effort；老版本没有时不传（用 CLI 默认模型）。 */
export const OPTIONAL_FLAGS = ["--model", "--effort"] as const;

export function parseVersion(out: string): string | null {
  return /\d+\.\d+\.\d+/.exec(out)?.[0] ?? null;
}

export function parseFlags(help: string): Record<string, boolean> {
  return Object.fromEntries([...REQUIRED_FLAGS, ...OPTIONAL_FLAGS].map((f) => [f, new RegExp(`(^|[\\s,])${f}(?![\\w-])`, "m").test(help)]));
}

export async function probeClaude(claudePath: string | null, env: NodeJS.ProcessEnv, run: ExecText = execText): Promise<ClaudeHealth> {
  const none = Object.fromEntries(REQUIRED_FLAGS.map((f) => [f, false]));
  if (!claudePath) return { path: null, version: null, flags: none, missingFlags: [...REQUIRED_FLAGS], error: "claude_not_found" };
  try {
    const [version, help] = await Promise.all([
      run(claudePath, ["--version"], { env, timeoutMs: 15_000 }),
      run(claudePath, ["--help"], { env, timeoutMs: 15_000 }),
    ]);
    const flags = parseFlags(help);
    return { path: claudePath, version: parseVersion(version), flags, missingFlags: REQUIRED_FLAGS.filter((f) => !flags[f]), error: null };
  } catch (e) {
    return { path: claudePath, version: null, flags: none, missingFlags: [...REQUIRED_FLAGS], error: (e as Error).message };
  }
}
