import { runPushCheck, type CheckHookDeps, type CheckRunOptions } from "./check";
import { runGate, type GateDeps } from "./gate";
import { ship } from "./shipherd-hook";

/**
 * 组合模式（BTL-292）：一个 hook 进程里同时做几步，每次 Bash 调用少起几个 shipherd-hook（每个都是一整个 Node 运行时，
 * Windows 上外面还套一层 Git Bash）。模式写成用 + 连起来的步骤：`gate+check-push`（PreToolUse）、`gate+ship`（PostToolUse、
 * PostToolUseFailure）。每一步和它的单独模式（`gate`、`check-push`、不带参数）是同一个函数、同样的参数和预算，
 * 单独模式照旧可用（已经开着的 session 用的还是旧的 approve-*.json）。
 */
export type ComboStep = "gate" | "check-push" | "ship";

const STEPS: readonly ComboStep[] = ["gate", "check-push", "ship"];

/** `gate+check-push` → 步骤；不是组合模式、有认不出的步骤或者重复的步骤时为 null。 */
export function parseCombo(mode: string | undefined): ComboStep[] | null {
  if (!mode || !mode.includes("+")) return null;
  const steps = mode.split("+");
  if (!steps.every((s): s is ComboStep => (STEPS as readonly string[]).includes(s))) return null;
  return new Set(steps).size === steps.length ? steps : null;
}

export interface ComboDeps {
  gate: GateDeps;
  check: CheckHookDeps;
  now(): number;
}

/**
 * 几步同时跑（BTL-292 后续）：和以前各自一个 hook 进程时一样（Claude Code 本来就并行跑同一事件的几个 hook），
 * 一步卡住、等用户或者出了错，都不会让别的步骤跳过或排在它后面；耗时是最慢的那一步，不是几步加起来，
 * 不会把共用的 hook 超时吃光。每一步的输出一出来就放进 outs 里它自己的位置（按步骤顺序，不按完成顺序）：
 * 进程中途出事（未捕获的异常、被 Claude Code 杀掉）时，调用方还能把已经算出来的结果（比如闸门的拒绝）写出去。
 * 一步出错只当它没说话，别的照跑。pending 里放每一步跑完的 Promise（和 outs 同一个位置）：出了没接住的异常时，
 * 调用方用它等还没回答的闸门（见 outsOnCrash）。
 */
export async function runCombo(
  steps: readonly ComboStep[],
  raw: string,
  env: NodeJS.ProcessEnv,
  deps: ComboDeps,
  opts: CheckRunOptions,
  outs: string[],
  pending: Promise<void>[] = [],
): Promise<string> {
  const base = outs.length;
  for (let i = 0; i < steps.length; i++) outs.push("");
  const runs = steps.map(async (step, i) => {
    let out = "";
    try {
      if (step === "gate") out = await runGate(raw, env, deps.gate);
      else if (step === "check-push") out = await runPushCheck(raw, env, deps.check, opts);
      else ship(raw, env, deps.now());
    } catch {
      out = "";
    }
    outs[base + i] = out;
  });
  runs.forEach((r, i) => (pending[base + i] = r));
  await Promise.allSettled(runs);
  return mergeHookOutputs(outs);
}

/**
 * 进程要因为没接住的异常退出时，组合模式该写出去的各步输出（BTL-292 后续）。几步同时跑，异常可能来自别的步骤，
 * 而闸门还在等结果：它的拒绝不能跟着丢（以前依次跑时，闸门总是先回答完）。所以闸门还没回答就等它，最多 waitMs；
 * 别的步骤只取此刻已经有的输出：调用方随后要杀掉还在跑的检查命令，被杀出来的「失败」不算数。
 * outs、pending 是 runCombo 从空数组开始填的（位置和 steps 一一对应）。
 */
export async function outsOnCrash(steps: readonly ComboStep[], outs: readonly string[], pending: readonly Promise<void>[], waitMs: number): Promise<string[]> {
  const snap = outs.slice();
  const g = steps.indexOf("gate");
  const gate = g < 0 ? undefined : pending[g];
  if (!gate) return snap;
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([gate, new Promise<void>((resolve) => (timer = setTimeout(resolve, waitMs)))]);
  clearTimeout(timer);
  snap[g] = outs[g] ?? "";
  return snap;
}

type Specific = { hookEventName?: unknown; permissionDecision?: unknown; permissionDecisionReason?: unknown; additionalContext?: unknown };
type Output = { hookSpecificOutput?: unknown; decision?: unknown; reason?: unknown; systemMessage?: unknown };

/** 拒绝优先于询问，询问优先于放行：几个 hook 各自回答时 Claude Code 也是这么合的。 */
const DECISION_RANK: Record<string, number> = { deny: 3, ask: 2, allow: 1 };

const texts = (xs: unknown[]): string[] => xs.filter((x): x is string => typeof x === "string" && x !== "");

/**
 * 几步的输出合成一份 hook 的回答：有一步拒绝就拒绝（理由按步骤顺序拼起来），additionalContext 都留着；
 * 顶层的 decision: "block"（PostToolUse 的拦截）也一样，有一步拦就拦，reason 拼起来；systemMessage 都留着。
 * 只有一份时原样返回。读不懂的输出丢掉。
 */
export function mergeHookOutputs(outs: readonly string[]): string {
  const nonEmpty = outs.filter((o) => o.trim() !== "");
  if (nonEmpty.length <= 1) return nonEmpty[0] ?? "";
  const parsed: Output[] = [];
  for (const o of nonEmpty) {
    try {
      const v = JSON.parse(o) as unknown;
      if (v && typeof v === "object") parsed.push(v as Output);
    } catch {
      // 读不懂：丢掉。
    }
  }
  const specifics = parsed.map((p) => p.hookSpecificOutput).filter((h): h is Specific => typeof h === "object" && h !== null);
  const out: Record<string, unknown> = {};
  const blocks = parsed.filter((p) => p.decision === "block");
  if (blocks.length) {
    out.decision = "block";
    const reasons = texts(blocks.map((p) => p.reason));
    if (reasons.length) out.reason = reasons.join("\n\n");
  }
  const messages = texts(parsed.map((p) => p.systemMessage));
  if (messages.length) out.systemMessage = messages.join("\n\n");
  if (specifics.length) {
    const decided = specifics.filter((s) => typeof s.permissionDecision === "string" && DECISION_RANK[s.permissionDecision] !== undefined);
    const top = decided.reduce<string | null>((best, s) => (best === null || DECISION_RANK[s.permissionDecision as string] > DECISION_RANK[best] ? (s.permissionDecision as string) : best), null);
    const eventName = specifics.find((s) => typeof s.hookEventName === "string")?.hookEventName;
    const merged: Record<string, unknown> = { ...(eventName !== undefined && { hookEventName: eventName }) };
    if (top !== null) {
      merged.permissionDecision = top;
      const reasons = texts(decided.filter((s) => s.permissionDecision === top).map((s) => s.permissionDecisionReason));
      if (reasons.length) merged.permissionDecisionReason = reasons.join("\n\n");
    }
    const contexts = texts(specifics.map((s) => s.additionalContext));
    if (contexts.length) merged.additionalContext = contexts.join("\n\n");
    out.hookSpecificOutput = merged;
  }
  return Object.keys(out).length ? JSON.stringify(out) : "";
}
