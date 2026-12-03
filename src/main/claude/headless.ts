import { execFile, type ChildProcess } from "node:child_process";
import { pathKey } from "../util/env";
import { childLaunch, isCmdShim, spawnClaude } from "./launch";
import type { LimitHit } from "../../shared/availability";
import { RUN_MESSAGE_MAX } from "../../shared/lessons";
import { M } from "../strings";
import { classifyLimit, classifyLimitDetailed, isPauseKind } from "./limits";
import type { DetailedHit } from "../routing/rules";
import { usageCounts, type UsageCounts } from "../usage/usage-parse";
import { runModel } from "../../shared/run-cost";

export const HEADLESS_TIMEOUT_MS = 5 * 60 * 1000;
const STDOUT_LIMIT = 20 * 1024 * 1024;
/** 失败结果带回的 stderr 尾部长度。 */
export const HEADLESS_STDERR_TAIL = 8192;
/** 失败 message 的上限，和运行记录的 RUN_CAPS.message 同一个来源。 */
const MESSAGE_MAX = RUN_MESSAGE_MAX;

/** handoff 的只读白名单：读文件、查 PR、看 git 历史。tracker MCP 工具由设置追加。 */
export const READ_ONLY_TOOLS = ["Read", "Grep", "Glob", "Bash(gh pr view:*)", "Bash(gh pr checks:*)", "Bash(git log:*)", "Bash(git status)"];
/** 不管用户默认的权限模式是什么，这些写工具一律拒绝。 */
export const DENIED_TOOLS = ["Edit", "Write", "NotebookEdit"];

/**
 * 只读用户级设置：项目 / 本地的 .claude/settings*.json（仓库里的人能写）不能给后台运行加 allow 规则。
 * 实测（最终修复 4）："" 会连 MCP 一起去掉，所以最严格可用的是 user。
 */
export const SETTING_SOURCES_ARGS = ["--setting-sources", "user"];

/**
 * 后台运行关掉用户级和插件 hook（BTL-291）：主进程收到 headless 的 hook 信封本来就丢掉（isHeadlessEnvelope），
 * 而 Windows 上每个 hook 都要起一次 Git Bash，一次 claude -p 光 SessionStart 就有十几个。managed hook 关不掉，也不需要关。
 * 是 --settings 这一层（--setting-sources 管不到它），所以和 SETTING_SOURCES_ARGS 分开：分叉讨论也用后者，但分叉要留着只读 hook。
 * 写成 JSON 串而不是临时文件：--json-schema 本来就把 JSON 串经同一条启动路径传给 claude，Windows 上没有新的转义问题。
 */
export const HOOKS_OFF_ARGS = ["--settings", JSON.stringify({ disableAllHooks: true })];

/** 只加载 --mcp-config 传进去的 MCP server（BTL-291）。 */
export const STRICT_MCP_ARG = "--strict-mcp-config";

/**
 * 这次后台运行要不要用户级 MCP：白名单里有 mcp__ 工具（设置里的 tracker 工具）才要。
 * 后台任务只能通过白名单拿到 MCP 工具，白名单里没有就用不上，没必要把用户的 stdio MCP 全部起一遍。
 */
export function needsUserMcp(allowedTools: readonly string[]): boolean {
  return allowedTools.some((t) => t.startsWith("mcp__"));
}

export interface HeadlessRequest {
  claudePath: string;
  args: string[];
  /** 写进 stdin，永远不进 argv。 */
  prompt: string;
  cwd: string;
  env: Record<string, string>;
  timeoutMs?: number;
  /** 取消：杀整棵进程树并以 aborted 结束。 */
  signal?: AbortSignal;
}

/** `--output-format json` 的结果（验证记录 V1）。 */
export interface ClaudeResult {
  sessionId: string | null;
  isError: boolean;
  subtype: string | null;
  resultText: string;
  /** `--json-schema` 的结构化结果。 */
  structured: unknown;
  permissionDenials: string[];
  apiErrorStatus: number | null;
  costUsd: number | null;
  usage: UsageCounts | null;
  /**
   * 这一轮的主模型（modelUsage 的键，见 runModel）。续 session（--resume）时 modelUsage 是累计的，定不下来就是 null；
   * 没续的话 modelUsage 里的都是这一轮的，定不下来取花得最多的那个。没有 modelUsage 为 null。
   */
  model: string | null;
  /** duration_ms；没有为 null。 */
  durationMs: number | null;
  /** 原样的 usage（这一轮的；拆累计金额时要 5m/1h 分档原样）。只有解析出来的结果才有。 */
  usageRaw?: unknown;
  /** 原样的 modelUsage（续 session 时是整个 session 的累计）。只有解析出来的结果才有。 */
  modelUsage?: unknown;
}

export type HeadlessFailure = "timeout" | "spawn_failed" | "exit_nonzero" | "bad_output" | "rate_limited" | "claude_error" | "model_unavailable" | "aborted";

export type HeadlessOutcome =
  | { ok: true; result: ClaudeResult }
  | {
      ok: false; reason: HeadlessFailure; message: string; result: ClaudeResult | null; limit: LimitHit | null; stderr: string;
      /** 认出限额的规则是不是账号级的（模型路由用来决定标一个模型还是整个账号）。 */
      limitAccountLevel?: boolean;
      /** 拿去识别的那段文字和 API 状态码（规则没认出时给通用信号和学习用）。 */
      errorText?: string;
      apiStatus?: number | null;
    };

export type HeadlessRun = (req: HeadlessRequest) => Promise<HeadlessOutcome>;

/**
 * handoff / 刷新的参数。prompt 不在这里：它走 stdin。
 * `--no-session-persistence`：fork 不写 transcript，“未认领”永远看不到它（验证记录 V2）。
 * `--permission-mode dontAsk`：白名单以外的工具一律拒绝，不受用户默认权限模式影响。
 * `--setting-sources user`：不继承仓库里的 allow 规则。
 * `--settings {"disableAllHooks":true}`：不跑用户级和插件 hook（HOOKS_OFF_ARGS）。
 * `--strict-mcp-config`：白名单里没有 MCP 工具时只加载 --mcp-config 的 server（needsUserMcp）。
 * `--allowedTools` 放最后：它是可变参数，会吃掉后面的所有值。
 * `--model`：不传就用用户的默认模型；小判断传 haiku。
 */
export function headlessArgs(o: { schema: string; resumeSessionId?: string; allowedTools: string[]; mcpConfigs?: string[]; addDirs?: string[]; model?: string }): string[] {
  const args = ["-p", ...(o.model ? ["--model", o.model] : []), "--output-format", "json", "--json-schema", o.schema, "--no-session-persistence", "--permission-mode", "dontAsk", ...SETTING_SOURCES_ARGS, ...HOOKS_OFF_ARGS];
  // 布尔参数：放在可变参数 --mcp-config 之前，不会被当成配置文件。
  if (!needsUserMcp(o.allowedTools)) args.push(STRICT_MCP_ARG);
  if (o.resumeSessionId) args.push("--resume", o.resumeSessionId, "--fork-session");
  // 多仓库 ticket：每个仓库一个 --add-dir（只读工具也要能看到它们）。
  for (const dir of o.addDirs ?? []) args.push("--add-dir", dir);
  // --mcp-config 也是可变参数：放在 --disallowedTools 之前，由下一个 flag 截断。
  if (o.mcpConfigs?.length) args.push("--mcp-config", ...o.mcpConfigs);
  args.push("--disallowedTools", ...DENIED_TOOLS);
  // 可变参数后面没有值会让 CLI 报错：空列表就不传，dontAsk 本来就拒绝白名单以外的一切。
  if (o.allowedTools.length) args.push("--allowedTools", ...o.allowedTools);
  return args;
}

/** modelUsage 里 costUSD 最大的键；不是对象或为空时返回 null。 */
function costliest(v: unknown): string | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  let best: string | null = null;
  let max = -Infinity;
  for (const [k, m] of Object.entries(v)) {
    const c = typeof (m as { costUSD?: unknown } | null)?.costUSD === "number" ? (m as { costUSD: number }).costUSD : 0;
    if (c > max) [best, max] = [k, c];
  }
  return best;
}

/** 参数里某个 flag 后面的值。 */
const flagValue = (args: readonly string[], flag: string): string | null => {
  const i = args.indexOf(flag);
  return i >= 0 && i + 1 < args.length ? args[i + 1] : null;
};

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);

/**
 * 解析 `--output-format json` 的输出：一个 type=result 的对象（防御性地也接受消息数组）。
 * args 是这一轮的启动参数：用 --model 和有没有 --resume 推这一轮的主模型（结果里没写）。
 */
export function parseClaudeJson(stdout: string, args: readonly string[] = []): ClaudeResult | null {
  const parse = (t: string): unknown => {
    try {
      return JSON.parse(t.trim());
    } catch {
      return undefined;
    }
  };
  let v = parse(stdout);
  if (v === undefined) {
    // 整段解析失败时，退而求其次：最后一个非空行（前面可能混进了警告行）。
    const last = stdout.split("\n").map((l) => l.trim()).filter(Boolean).pop();
    v = last ? parse(last) : undefined;
  }
  if (v === undefined) return null;
  const isResult = (m: unknown) => !!m && typeof m === "object" && (m as { type?: unknown }).type === "result";
  const obj = Array.isArray(v) ? [...v].reverse().find(isResult) : v;
  if (!isResult(obj)) return null;
  const o = obj as Record<string, unknown>;
  const denials = Array.isArray(o.permission_denials)
    ? o.permission_denials.map((d) => str((d as { tool_name?: unknown } | null)?.tool_name)).filter((x): x is string => x !== null)
    : [];
  return {
    sessionId: str(o.session_id),
    isError: o.is_error === true,
    subtype: str(o.subtype),
    resultText: str(o.result) ?? "",
    structured: o.structured_output ?? null,
    permissionDenials: denials,
    apiErrorStatus: typeof o.api_error_status === "number" ? o.api_error_status : null,
    costUsd: typeof o.total_cost_usd === "number" ? o.total_cost_usd : null,
    usage: usageCounts(o.usage),
    model: runModel(o.modelUsage, o.usage, flagValue(args, "--model")) ?? (args.includes("--resume") ? null : costliest(o.modelUsage)),
    durationMs: typeof o.duration_ms === "number" ? o.duration_ms : null,
    usageRaw: o.usage ?? null,
    modelUsage: o.modelUsage ?? null,
  };
}

/**
 * 额度用完或被限流（启发式）。只在运行失败时调用。
 * 状态码只看 api_error_status 和 result 里的 “API Error: 429/529”：stderr 里随便一个 429（行号、端口）不算。
 */
export function isRateLimited(r: ClaudeResult | null, stderr: string): boolean {
  const hit = classifyLimit({ text: `${r?.resultText ?? ""}\n${stderr}`, apiStatus: r?.apiErrorStatus ?? null, now: Date.now() });
  return hit !== null && isPauseKind(hit.kind);
}

const failureReason = (limit: LimitHit | null, otherwise: HeadlessFailure): HeadlessFailure =>
  limit === null ? otherwise : limit.kind === "model_unavailable" ? "model_unavailable" : "rate_limited";

const GRACE_MS = 2000;

/**
 * 结束子进程及其子进程。POSIX 杀整个进程组（即使直接子进程已退出）；Windows 上用 taskkill /T /F。
 * now：app 正在退出——直接 SIGKILL，不等宽限期（退出后定时器不会再触发）。
 */
export function killTree(child: ChildProcess, now = false): void {
  const pid = child.pid;
  if (pid === undefined) return;
  if (process.platform === "win32") {
    if (child.exitCode !== null || child.signalCode !== null) return;
    execFile("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true }, () => undefined);
    return;
  }
  const sig = (s: NodeJS.Signals) => {
    try {
      process.kill(-pid, s);
    } catch {
      // 进程组已经不存在。
    }
  };
  if (now) {
    sig("SIGKILL");
    return;
  }
  sig("SIGTERM");
  setTimeout(() => sig("SIGKILL"), GRACE_MS).unref();
}

const CMD_META = /[&|<>^%]/;

/** Windows 上 .cmd/.bat 的参数转义不可靠：含引号又含 cmd 元字符的参数一律拒绝，返回第一个这样的参数。 */
export function unsafeCmdArg(args: string[], file: string, platform: NodeJS.Platform): string | null {
  if (!isCmdShim(file, platform)) return null;
  return args.find((a) => a.includes('"') && CMD_META.test(a)) ?? null;
}

export const runHeadless: HeadlessRun = (req) =>
  new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let stdout = "";
    let stderr = "";
    let child: ChildProcess | undefined;
    let hardTimer: NodeJS.Timeout | undefined;
    const timeoutMs = req.timeoutMs ?? HEADLESS_TIMEOUT_MS;
    const cleanup = () => {
      clearTimeout(timer);
      if (hardTimer) clearTimeout(hardTimer);
      req.signal?.removeEventListener("abort", onAbort);
    };
    const finish = (o: HeadlessOutcome) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(o);
    };
    const release = () => {
      child?.stdin?.destroy();
      child?.stdout?.destroy();
      child?.stderr?.destroy();
    };
    const fail = (
      reason: HeadlessFailure, message: string, result: ClaudeResult | null = null, detailed: DetailedHit | null = null,
      seen: { text: string; apiStatus: number | null } | null = null,
    ): HeadlessOutcome => ({
      ok: false, reason, message, result, limit: detailed?.hit ?? null, stderr,
      ...(detailed && { limitAccountLevel: detailed.accountLevel }),
      ...(seen && { errorText: seen.text, apiStatus: seen.apiStatus }),
    });
    const timeoutOutcome = (): HeadlessOutcome => fail("timeout", M().timedOutAfter(M().duration(timeoutMs)));
    const timer = setTimeout(() => {
      timedOut = true;
      if (child) killTree(child);
      // 后代进程可能还握着管道，close 迟迟不来：到期强制放手并结束。
      hardTimer = setTimeout(() => {
        release();
        finish(timeoutOutcome());
      }, GRACE_MS);
    }, timeoutMs);
    function onAbort() {
      // app 正在退出：直接杀，不等宽限期。
      if (child) killTree(child, true);
      release();
      finish(fail("aborted", M().cancelled));
    }

    if (req.signal?.aborted) {
      finish(fail("aborted", M().cancelled));
      return;
    }
    // 启动方式只解析一次：检查和启动用同一个结果（P5-PF10）。只有认不出 shim、必须经过 cmd.exe 时才需要这道检查。
    const launch = childLaunch(req.claudePath, req.args, process.platform, { pathValue: req.env[pathKey(req.env)] });
    const bad = launch.viaCmd ? unsafeCmdArg(req.args, req.claudePath, process.platform) : null;
    if (bad !== null) {
      finish(fail("spawn_failed", M().cmdUnsafe));
      return;
    }

    try {
      // POSIX 上独立进程组，超时/取消时可以整组杀掉；仍然正常等待它退出（不 unref）。
      child = spawnClaude(launch, { cwd: req.cwd, env: req.env, stdio: ["pipe", "pipe", "pipe"] });
    } catch (e) {
      finish(fail("spawn_failed", e instanceof Error ? e.message : String(e)));
      return;
    }
    req.signal?.addEventListener("abort", onAbort, { once: true });

    const proc = child;
    proc.stdout?.setEncoding("utf8");
    proc.stdout?.on("data", (c: string) => {
      if (stdout.length < STDOUT_LIMIT) stdout += c;
    });
    proc.stderr?.setEncoding("utf8");
    proc.stderr?.on("data", (c: string) => {
      stderr = (stderr + c).slice(-HEADLESS_STDERR_TAIL);
    });
    proc.on("error", (e) => finish(fail("spawn_failed", e.message)));
    proc.on("close", (code) => {
      if (timedOut) {
        finish(timeoutOutcome());
        return;
      }
      const result = parseClaudeJson(stdout, req.args);
      const now = Date.now();
      if (!result) {
        const message = (stderr.trim() || stdout.trim()).slice(0, MESSAGE_MAX) || `exit ${code}`;
        const seen = { text: `${stderr}\n${stdout}`, apiStatus: null };
        const limit = classifyLimitDetailed({ ...seen, now });
        finish(fail(failureReason(limit?.hit ?? null, code === 0 ? "bad_output" : "exit_nonzero"), message, null, limit, seen));
        return;
      }
      if (result.isError || code !== 0 || result.subtype !== "success") {
        const message = (result.resultText || stderr || result.subtype || `exit ${code}`).slice(0, MESSAGE_MAX);
        const seen = { text: `${result.isError ? result.resultText : ""}\n${stderr}`, apiStatus: result.apiErrorStatus };
        const limit = classifyLimitDetailed({ ...seen, now });
        finish(fail(failureReason(limit?.hit ?? null, "claude_error"), message, result, limit, seen));
        return;
      }
      finish({ ok: true, result });
    });

    // claude 提前退出时写 stdin 会 EPIPE，忽略即可（结果由 close 事件决定）。
    proc.stdin?.on("error", () => undefined);
    proc.stdin?.end(req.prompt, "utf8");
  });
