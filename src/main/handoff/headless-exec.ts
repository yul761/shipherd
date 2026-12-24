import type { LimitHit } from "../../shared/availability";
import { TASK_MODELS, type TaskId } from "../../shared/model-routing";
import { forkedFrom, runStart } from "../../shared/run-cost";
import type { ClaudeResult, HeadlessFailure, HeadlessOutcome, HeadlessRun } from "../claude/headless";
import { headlessEnv } from "../claude/spawn";
import type { SessionsRepo } from "../db/sessions-repo";
import { costSinceBase, sameBase, type CostBase } from "./cost-base";
import { M } from "../strings";
import type { UsageCounts } from "../usage/usage-parse";
import { pickStructured } from "./schema";

export interface UsageReport {
  runId: string;
  label: string;
  at: number;
  model: string | null;
  usage: UsageCounts;
  task?: TaskId;
  /** 这一次运行自己的准数（runUsd）。不是 CLI 的累计 total。null 是没有，由用量统计按价格表估。 */
  costUsd?: number | null;
  /** 归到哪个 ticket；不归 ticket 为 null。 */
  ticketKey?: string | null;
}

/** 跑一次 headless claude 要的依赖（ticket handoff 和 feature 汇总共用）。 */
export interface HeadlessExecDeps {
  /** 默认模型的上限（BTL-311，capModel）：挑出来的模型过一遍再用。不给就照挑的。 */
  capModel?: (model: string | null) => string | null;
  run: HeadlessRun;
  /** 首次 health 探测完成后 resolve。 */
  ready: () => Promise<void>;
  claude: () => { path: string | null; pathValue: string };
  baseEnv: NodeJS.ProcessEnv;
  sessions: SessionsRepo;
  now: () => number;
  newRunId: () => string;
  timeoutMs?: number;
  /** 退出 app 时取消所有进行中的 headless 运行：被取消的运行不写入任何东西，也不算限流。 */
  signal?: AbortSignal;
  /** 每次运行（含失败的）带回用量时调用。 */
  onUsage?: (u: UsageReport) => void;
  /** 调用失败里带限流 / 模型不可用时调用；job 是 jobOf(label)。抛错只记日志。 */
  onLimit?: (hit: LimitHit, job: string) => void;
  /** 调用成功时调用；startedAt 是这次运行开始的时间（比限流记录早的成功说明不了现在）。抛错只记日志。 */
  onSuccess?: (startedAt: number, job: string) => void;
  /** claude --help 里有没有 --model；不给当有。 */
  modelFlag?: () => boolean;
  /**
   * 一个 session 存下的累计花费（它 transcript 最后一条 cost-state，见 cost-base）。分叉出来的运行（handoff、feature 汇总都是
   * --resume <开发 session> --fork-session）起跑前和跑完各读一次被分叉的那个，用来记 T1 − base（BTL-239）。没接 → 这类运行不记金额。
   */
  costBase?: (sessionId: string) => Promise<CostBase | null>;
  log?: (msg: string, err?: unknown) => void;
}

export type HeadlessExecResult =
  | { ok: true; value: unknown; rawText: string; result: ClaudeResult }
  | { ok: false; reason: HeadlessFailure | "claude_missing"; message: string; limit: LimitHit | null; stderr: string; result: ClaudeResult | null; rawText: string | null };

/** 跑一次无头模型（测试里换假的）。 */
export type ExecRun = (o: ExecOptions) => Promise<HeadlessExecResult>;

export interface ExecOptions {
  task: TaskId;
  label: string;
  args: string[];
  prompt: string;
  cwd: string;
  resumedId?: string;
  /** session 任务（handoff、feature 汇总）：被 fork 的 session 的模型。 */
  sessionModel?: string | null;
  /** 这次调用是为哪个 ticket 做的：用量记到它名下。 */
  ticketKey?: string | null;
}

/** 去掉 label 末尾的 ticket 号或数字：“handoff BTL-1” → “handoff”，“feature summary 3” → “feature summary”。 */
export function jobOf(label: string): string {
  return label.replace(/\s+(?:[A-Za-z][A-Za-z0-9]*-\d+|\d+)$/, "");
}

/** 把 --model 插到 -p 后面；args 里原来的 --model / --effort 去掉。 */
export function withModel(args: string[], model: string | null): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--model") {
      i++;
      continue;
    }
    out.push(args[i]!);
  }
  const p = out.indexOf("-p");
  out.splice(p >= 0 ? p + 1 : 0, 0, ...(model ? ["--model", model] : []));
  return out;
}

/**
 * 这一次运行自己的金额。CLI 的 total_cost_usd 是被续的那个 session 的累计：没带 --resume 的就是这一次；
 * 带了的（handoff、feature 汇总都是 --resume <开发 session> --fork-session）连开发 session 以前的全部花费都算在里面（BTL-239）。
 * 分叉出来的取 T1 − base（base 是开发 session 存下的累计，起跑前读、跑完核对没变；costSinceBase 还会核对 CLI 真的从它接着记）。
 * 取不到准数 → null，由用量统计按价格表估。不拿 runCostFromCumulative 的份额来记：用量行没有约数标记，usdOf 会把它当准数，
 * 而份额能偏 −17% 到 +38%。绝不记成累计。
 */
export function runUsd(args: readonly string[], res: ClaudeResult | null | undefined, model: string | null, base: CostBase | null = null): number | null {
  const total = res?.costUsd ?? null;
  if (!res || total === null) return null;
  if (runStart(args) === "fresh") return total;
  return costSinceBase({ ...res, model: res.model ?? model }, base);
}

/** 跑一次 headless claude，取出结构化输出。限流时 reason 是 rate_limited。 */
export async function execHeadlessJson(d: HeadlessExecDeps, o: ExecOptions): Promise<HeadlessExecResult> {
  const own = TASK_MODELS[o.task];
  await d.ready();
  const { path, pathValue } = d.claude();
  if (!path) return { ok: false, reason: "claude_missing", message: M().claudeMissing, limit: null, stderr: "", result: null, rawText: null };
  const job = jobOf(o.label);
  const hook = (name: string, f: () => void) => {
    try {
      f();
    } catch (e) {
      d.log?.(`${o.label}: ${name} threw`, e);
    }
  };
  const cap = d.capModel ?? ((m: string | null) => m);
  const model = cap(own === "session" ? (o.sessionModel ?? null) : own);
  const args = withModel(o.args, (d.modelFlag?.() ?? true) ? model : null);
  const runId = d.newRunId();
  // 分叉出来的运行：起跑前读被分叉的 session 存下的累计。
  const from = forkedFrom(args);
  const readBase = async (): Promise<CostBase | null> => {
    if (!from || !d.costBase) return null;
    try {
      return await d.costBase(from);
    } catch (e) {
      d.log?.(`${o.label}: reading the cost base of ${from} failed`, e);
      return null;
    }
  };
  let base = await readBase();
  const startedAt = d.now();
  const out: HeadlessOutcome = await d.run({
    claudePath: path, args, prompt: o.prompt, cwd: o.cwd,
    env: headlessEnv(d.baseEnv, { pathValue, runId }),
    timeoutMs: d.timeoutMs,
    signal: d.signal,
  });
  // 起跑前读到的累计要跟 CLI 读的是同一条：开发 session 恰好在这中间退出会写下新的一条，CLI 从新的接着记。跑完再读一次，变了就不用。
  if (base !== null && out.result) {
    const after = await readBase();
    if (!sameBase(base, after)) {
      d.log?.(`${o.label}: the cost base of ${from} changed during the run, not recording an amount`);
      base = null;
    }
  }
  // 失败的运行也花了 token：判断 ok 之前先记。
  const usage = out.result?.usage;
  if (usage) {
    const u: UsageReport = {
      runId, label: o.label, at: d.now(), model: out.result?.model ?? null, usage, ...(o.ticketKey && { ticketKey: o.ticketKey }),
      task: o.task, costUsd: runUsd(args, out.result, model, base),
    };
    hook("onUsage", () => d.onUsage?.(u));
  }
  const sid = out.result?.sessionId;
  // 返回的 id 就是被恢复的真实 session 时，绝不能把它记成 headless。
  if (sid && sid !== o.resumedId) d.sessions.recordHeadless(sid, o.cwd, d.now());

  if (out.ok) {
    hook("onSuccess", () => d.onSuccess?.(startedAt, job));
    return { ok: true, value: pickStructured(out.result), rawText: out.result.resultText || JSON.stringify(out.result.structured ?? null), result: out.result };
  }
  d.log?.(`${o.label}: ${out.reason}: ${out.message.slice(0, 500)}`);
  const limit = out.limit;
  if (limit) hook("onLimit", () => d.onLimit?.(limit, job));
  const rawText = out.result ? out.result.resultText || JSON.stringify(out.result.structured ?? null) : null;
  // 疑似限额（规则没认出、通用信号判的）也按限流交给调用方。
  const reason: HeadlessFailure = limit && out.reason !== "rate_limited" && out.reason !== "model_unavailable" ? (limit.kind === "model_unavailable" ? "model_unavailable" : "rate_limited") : out.reason;
  return { ok: false, reason, message: out.message, limit, stderr: out.stderr, result: out.result, rawText };
}
