import { modelFamily } from "../routing/limit-scope";
import { limitDialog } from "./limit-dialog";
import { stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { ACTIVITY_OUTPUT_LIMIT, LAST_REPLY_LIMIT } from "../../shared/control";
import type { LimitHit } from "../../shared/availability";
import type { ActivityEvent, ActivityKind, SessionActivity } from "../../shared/activity";
import type { Feature, Session, Ticket } from "../../shared/types";
import { M } from "../strings";
import { backgroundTasks, classifyCommand, currentTool, DETAIL_LIMIT, newTranscriptState, type BackgroundTask, type RunningTool, type TranscriptState } from "./activity-parse";
import { foregroundOutputFile, readOutputTail, subagentOutputSizes, tasksDirFor, TranscriptTail, utf8Tail } from "./activity-sources";
import { liveEvent } from "./live-events";
import { sampleProcTree, type ProcSample } from "./proc-tree";
import { stripAnsi, type PtySnapshot } from "./pty-manager";
import type { StuckInput } from "./stuck-judge";
import { cpuQuiet, STUCK_CHECK_MS, StuckTracker, type StuckVerdict } from "./stuck-tracker";
import { TranscriptHub } from "./transcript-hub";
import type { WatchFn } from "./transcript-watch";
import { perfTick } from "../diag/perf-stats";

/** 活动刷新的间隔：transcript 有 fs.watch 盯着（BTL-190 第 7 点），这个 tick 是退路。 */
export const ACTIVITY_TICK_MS = 10_000;
/** transcript 变了以后多久重读（去抖）。 */
export type ActivityChange = "quiet" | "visible";
type Change = ActivityChange | "none";

const RANK: Record<Change, number> = { none: 0, quiet: 1, visible: 2 };
export const maxChange = (a: Change, b: Change): Change => (RANK[a] >= RANK[b] ? a : b);

/** 界面上看不到的字段：最后输出的时间和最后几行（卡住判断、修复任务在主进程里直接读 get()）。 */
const QUIET_FIELDS = ["lastOutputAt", "lastOutput"] as const;

/** 两次活动比较（BTL-242）：只有 QUIET_FIELDS 变了是 quiet，别的字段变了是 visible；events 是这次取走的事件带来的变化。 */
export function activityChange(prev: SessionActivity | null, next: SessionActivity, events: Change): Change {
  if (prev === null) return "visible";
  if (isDeepStrictEqual(prev, next)) return events;
  const strip = (a: SessionActivity) => {
    const o: Record<string, unknown> = { ...a };
    for (const f of QUIET_FIELDS) delete o[f];
    return o;
  };
  return isDeepStrictEqual(strip(prev), strip(next)) ? maxChange("quiet", events) : "visible";
}

export const WATCH_DEBOUNCE_MS = 300;
/** 每个 session 留最近几条工具调用（实况窗口的小终端）。 */
export const RECENT_TOOLS = 3;
/** 全部 session 一共留最近几条记忆读写（实况窗口的核心卡片）。 */
export const RECENT_MEMORY = 8;
/** UserPromptSubmit 以后、transcript 还没动之前，最多把停着的 session 当成在想多久。 */
const PROMPT_HOLD_MS = 30_000;
/** 开始跟踪时往前留的余量：比这早的记录是重放出来的旧事，不推给界面。 */
const EVENT_SLACK_MS = 2000;
/** 同时最多请几个 headless Claude 判断。 */
const MAX_JUDGES = 2;
/** 给 Claude 判断时，最后输出和终端末尾各最多带多少字节。 */
const JUDGE_OUTPUT_BYTES = 4096;
const JUDGE_TERMINAL_BYTES = 2048;

const EDIT_TOOLS = new Set(["Edit", "Write", "NotebookEdit"]);
const READ_TOOLS = new Set(["Read", "Grep", "Glob"]);
const AGENT_TOOLS = new Set(["Agent", "Task"]);
/** 这些工具的结果要等用户回答，跑着的时候 session 是在等人。 */
const USER_WAIT_TOOLS = new Set(["AskUserQuestion", "ExitPlanMode"]);

export interface ActivityIntervals {
  tickMs: number;
  stuckCheckMs: number;
}

const positiveMs = (v: string | undefined, fallback: number): number => (/^[1-9]\d*$/.test(v ?? "") ? Number(v) : fallback);

/**
 * 活动刷新和卡住检查的间隔，只在这里读环境变量。e2e 等不起 3 分钟，把它们调短；
 * 只有 e2e 的标记 SHIPHERD_BACKGROUND_WINDOWS=1 在时才算数，正常运行永远是 10 秒和 3 分钟。
 */
export function activityIntervals(env: NodeJS.ProcessEnv): ActivityIntervals {
  const test = env.SHIPHERD_BACKGROUND_WINDOWS === "1";
  return {
    tickMs: test ? positiveMs(env.SHIPHERD_ACTIVITY_TICK_MS, ACTIVITY_TICK_MS) : ACTIVITY_TICK_MS,
    stuckCheckMs: test ? positiveMs(env.SHIPHERD_STUCK_CHECK_MS, STUCK_CHECK_MS) : STUCK_CHECK_MS,
  };
}

export interface StuckInfo {
  sessionId: string;
  ticketKey: string | null;
  featureId: number | null;
  reason: string;
}

export interface ActivityDeps {
  sessions: { head(id: string): Session | null };
  tickets: { get(key: string): Ticket | null };
  features: { get(id: number): Feature | null };
  /** openedAt：终端打开（新开或恢复）的时间，比它早的后台任务和没说完的那一轮一定已经结束了。 */
  pty: {
    openIds(): string[];
    snapshot(termId: string): Promise<PtySnapshot>;
    pid(termId: string): number | null;
    openedAt(termId: string): number;
    /** 当前屏幕上有权限确认（PtyManager.permissionShowing，看屏幕而不是输出流的末尾）。 */
    permissionShowing(termId: string): boolean;
    /** 当前屏幕上有启动对话框（PtyManager.startupDialogShowing：信任文件夹、新的 MCP server）。 */
    startupDialogShowing(termId: string): boolean;
    /** 当前这一屏的文字：认只停在终端对话框里的限额提示。没给就不认。 */
    screenLines?(termId: string): string[];
  };
  /** session 的 transcript 文件；还没有时返回 null。 */
  transcriptFile: (sessionId: string) => string | null;
  judge: (input: StuckInput) => Promise<StuckVerdict | null>;
  /**
   * 活动变化时调用；内容没变不调（BTL-242）。visible：界面上看得到的变了（在做什么、卡住、撞限、跟踪的 session 多了少了）；
   * quiet：只是最后输出的时间和内容、新的工具调用（这些界面从 activity:event 推送拿，不用重取）。主进程里的后续（需要你、自动刷新、等待段）两种都要跑。
   */
  notify: (change: ActivityChange) => void;
  /**
   * 实况窗口的信号（BTL-190 第 7 点）：每个新的 tool_use、轮次开始和结束各一条。开始跟踪以前的记录（--resume 重放、Shipherd 启动前写的）、
   * 文件截短或轮转后重读出来的不推。
   */
  onEvent?: (e: ActivityEvent) => void;
  /**
   * transcript 显示这一轮没经过 Stop hook 就结束了（Esc 打断、API / 限额错误）：只在记录是现场写的（不是重放的）、
   * 这次读完轮次还是关着、UserPromptSubmit 的等待也过去了才调。调用方据此把 head 记成在等输入。
   */
  onTurnEnd?: (headId: string, at: number) => void;
  /**
   * 现场写入的 transcript 里出现了限额（用量、频率、过载、模型不可用）：同一个 head 的同一条记录只调一次，
   * 记录时间离现在超过 LIVE_LIMIT_WINDOW_MS（重放旧 transcript）的不调。
   */
  onLimit?: (headId: string, hit: LimitHit, at: number, model: string | null) => void;
  /** 撞限之后又有了新回复：接着干上了。 */
  onRecovered?: (headId: string) => void;
  /** 卡住判断的后台调用失败时（额度、网络、超时），不靠模型的结论；没给时照旧下一轮再试。 */
  unconfirmedStuck?: (quietMinutes: number) => StuckVerdict;
  /** 用户在终端里 /model 换了模型（null = 选回默认）。 */
  onModelChosen?: (headId: string, model: string | null) => void;
  /** 这个 session 实际在用的模型读到了或换了：session 列表要重取（活动事件不带它重取）。 */
  onModelSeen?: () => void;
  /** 盯 transcript 的 fs.watch；测试注入假的，null 不盯（只靠 tick）。默认用真的 fs.watch。 */
  watch?: WatchFn | null;
  /** 默认 300ms。 */
  watchDebounceMs?: number;
  /** 和对话另存、用量共用的 transcript 读取（BTL-276）；没给时自己建一个。 */
  hub?: TranscriptHub;
  /** 一次卡住只调一次。 */
  onStuck: (info: StuckInfo) => void;
  now: () => number;
  /** 默认 10 秒和 3 分钟。 */
  intervals?: ActivityIntervals;
  /** 测试注入；默认用 proc-tree 读真实进程树（子进程 CPU，以及 commands 这些后台命令的 shell 还在不在）。 */
  procTree?: (rootPid: number, commands: string[]) => Promise<ProcSample>;
  /** 测试注入；默认是 Claude 放命令输出的目录。 */
  tasksDir?: (transcriptFile: string, sessionId: string) => string | null;
  log?: (msg: string, err?: unknown) => void;
}

/** 限额记录晚于这么久就不当作现场发生的。 */
export const LIVE_LIMIT_WINDOW_MS = 10 * 60_000;

export interface DerivedActivity extends Pick<SessionActivity, "kind" | "detail" | "background" | "startedAt" | "prompt"> {
  /** 这一轮没结束或者有后台命令在跑，也没在等人确认或回答：才参与卡住检测。 */
  eligible: boolean;
}

function toolActivity(t: RunningTool): { kind: ActivityKind; detail: string | null } {
  if (EDIT_TOOLS.has(t.name)) return { kind: "edit", detail: t.file ? basename(t.file) : null };
  if (READ_TOOLS.has(t.name)) return { kind: "read", detail: null };
  if (AGENT_TOOLS.has(t.name)) return { kind: "agent", detail: null };
  if (USER_WAIT_TOOLS.has(t.name)) return { kind: "approval", detail: null };
  if (t.name === "Bash") return classifyCommand(t.command ?? "");
  return { kind: "command", detail: t.name.slice(0, DETAIL_LIMIT) };
}

/** 按开始时间排的后台任务，最新的在最后。 */
function sortedBackground(s: TranscriptState): BackgroundTask[] {
  return backgroundTasks(s).sort((a, b) => a.startedAt - b.startedAt);
}

/** transcript 状态加上终端有没有停在权限确认上，得出 session 此刻在做什么。 */
export function deriveActivity(s: TranscriptState, atPermissionPrompt: boolean, atStartupDialog = false): DerivedActivity {
  const task = sortedBackground(s).at(-1);
  const tool = currentTool(s);
  const running = tool && { ...toolActivity(tool), background: false, startedAt: tool.startedAt };
  const eligible = !atPermissionPrompt && !atStartupDialog && running?.kind !== "approval" && (s.turnOpen || !!task);
  const noTool = { detail: null, background: false, startedAt: null, eligible };
  // 启动对话框不要求有一轮在进行：claude 还没开始，transcript 可能还没有（BTL-262 审查）。
  if (atStartupDialog) return { kind: "approval", ...noTool, prompt: "startup" };
  if (atPermissionPrompt) return { kind: "approval", ...noTool };
  if (running) return { ...running, eligible };
  if (task) return { ...classifyCommand(task.command), background: true, startedAt: task.startedAt, eligible };
  return { kind: s.turnOpen ? "thinking" : "waiting", ...noTool };
}

/** 读不了返回 null。 */
const fileSize = (file: string): Promise<number | null> => stat(file).then((s) => s.size, () => null);

/** 给 Claude 看的一句话：现在在做什么。 */
export function describeActivity(a: SessionActivity): string {
  const m = M();
  return `${[m.activityKinds[a.kind], a.detail].filter(Boolean).join(" ")}${a.background ? m.activityBackground : ""}${a.prompt === "startup" ? m.activityStartupDialog : ""}`;
}

/** 卡住检测的范围：Shipherd 开的、不是修复 session 的所有 session（ticket、总控），已归档的 ticket 和 feature 除外。 */
interface StuckScope {
  ticketKey: string | null;
  featureId: number | null;
}

interface Tracked {
  id: string;
  termId: string;
  cwd: string;
  scope: StuckScope | null;
  file: string | null;
  tail: TranscriptTail | null;
  transcriptSize: number;
  /** 所有相关输出文件的大小之和。 */
  outputSize: number;
  /** 上一次看到的每个输出文件的大小：一时读不了时沿用，不能当成文件变了。 */
  fileSizes: Map<string, number>;
  outputText: string;
  lastOutputAt: number | null;
  /** 这一轮自己的输出（transcript、前台命令、子 agent）的大小，和最后一次变长的时间：不算后台任务（BTL-279）。 */
  turnSize: number;
  turnOutputAt: number | null;
  eligible: boolean;
  lastSampleAt: number;
  childCpuMs: number | null;
  /** 上一次采样以来子进程几乎没用 CPU；读不到为 null。 */
  childCpuQuiet: boolean | null;
  /** 第一次读完之前是 null。 */
  activity: SessionActivity | null;
  lastReply: string | null;
  lastReplyId: string | null;
  lastReplyAt: number | null;
  /** 上一次看到的后台任务 id（排好序拼起来）：变了就重新问进程树。 */
  shellKey: string;
  /** 这些后台任务的命令（问进程树时用来认 shell）。 */
  shellCommands: string[];
  /** 进程树里还有没有这些后台任务的 shell；还没问过、读不到为 null（照旧算在跑）。 */
  shellAlive: boolean | null;
  shellCheckedAt: number;
  /** 盯着 transcript 的 fs.watch（和别的消费者共用一个）；还没找到文件时为 null。 */
  watch: { ensure(): boolean; close(): void } | null;
  /** 最近的工具调用（含记忆读写），从旧到新，最多 RECENT_TOOLS 条。 */
  recent: ActivityEvent[];
  /** 比这早的记录不推给界面：开始跟踪的时间，文件截短或轮转以后是那一刻。 */
  eventsSince: number;
  /** TranscriptTail 从头重建过的次数：变了说明这次读到的是重读出来的旧记录。 */
  restarts: number;
  /** 已经报过的限额记录的时间（apiErrorAt）：每个 head 只记最近一条，不会越攒越多。 */
  limitReportedAt: number | null;
  /** 认不出的 API 报错记过日志的时间；终端里的限额对话框已经报过、还开着。 */
  unknownLoggedAt: number | null;
  limitDialogOpen: boolean;
  modelReportedAt: number | null;
  /** UserPromptSubmit 到的时间：transcript 动之前先当它在想；没有为 null。 */
  promptAt: number | null;
  /** 那时读到的 transcript 大小。 */
  promptSize: number;
  /** transcript 里最近一次轮次开始的时间；还没有为 null。 */
  turnStartAt: number | null;
  /** 这次读到的、没有 Stop hook 的轮次结束的时间（现场写的）；没有为 null。 */
  hooklessEndAt: number | null;
  /** transcript 里这一轮开着没有（最近一次读到的）；还没读过为 null。 */
  turnOpen: boolean | null;
  /** 最近一轮跟着它的 claude 进程一起没了（见 liveTurn）。 */
  cutOff: boolean;
}

/** 这一次更新里最多读一次进程树：后台任务的检查和卡住采样共用。 */
type Probe = () => Promise<ProcSample>;

/**
 * 每 10 秒看一遍有终端的 session：读 transcript 和命令输出得出活动，每 3 分钟采一次样判断是否卡住。
 * 键是 sessions.head() 的 id：/clear 后新 id 接替旧 id，旧 id 的记录清掉。全部只存内存。
 */
export class ActivityMonitor {
  /** 撞限后还没见到新回复的 head → 撞限时间。不放在 Tracked 里：终端关了重开也要认得出「接着干上了」。 */
  private readonly openLimits = new Map<string, number>();
  private readonly tickMs: number;
  private readonly stuckCheckMs: number;
  private readonly tracker: StuckTracker;
  private readonly tracked = new Map<string, Tracked>();
  /** 可疑、等着空出名额去判断的 session。 */
  private readonly wanted = new Set<string>();
  private readonly judging = new Set<string>();
  /** 每个 session 正在做的那次更新：tick 和 refreshSession 撞上时排队，同一段 transcript 不能读两遍（读到的位置会多走）。 */
  private readonly updating = new Map<string, Promise<Change>>();
  /** 全部 session 最近的记忆读写，从旧到新。 */
  private memory: ActivityEvent[] = [];
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private stopped = false;

  private readonly hub: TranscriptHub;

  constructor(private readonly d: ActivityDeps) {
    this.tickMs = d.intervals?.tickMs ?? ACTIVITY_TICK_MS;
    this.stuckCheckMs = d.intervals?.stuckCheckMs ?? STUCK_CHECK_MS;
    this.tracker = new StuckTracker(this.stuckCheckMs);
    this.hub = d.hub ?? new TranscriptHub();
  }

  start(): void {
    this.stopped = false;
    void this.tick(this.d.now());
    this.timer = setInterval(() => void perfTick("tick.activity", () => this.tick(this.d.now())), this.tickMs);
  }

  /** 退出时在关数据库之前调用：之后不再碰数据库，迟到的判断结果也不再生效。 */
  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    for (const t of this.tracked.values()) {
      t.watch?.close();
      t.tail?.close();
    }
  }

  async tick(now: number): Promise<void> {
    // 上一次还没读完（磁盘慢、ps 慢）就跳过这次
    if (this.ticking || this.stopped) return;
    this.ticking = true;
    try {
      const changed = await this.refresh(now);
      if (this.stopped) return;
      this.startJudges(now);
      if (changed !== "none") this.d.notify(changed);
    } catch (e) {
      this.d.log?.("activity tick failed", e);
    } finally {
      this.ticking = false;
    }
  }

  get(sessionId: string): SessionActivity | null {
    return this.tracked.get(sessionId)?.activity ?? null;
  }

  /**
   * 现在就重读这一个 session（和 tick 走同一条更新路径），活动变了就 notify。Stop 到的时候用：get() 是上一次 tick 的结果，
   * 那时它多半还在想或者在跑工具。没在跟踪（还没 tick 到、终端关了、/clear 换了 head）就什么也不做，留给下一次 tick。
   */
  async refreshSession(sessionId: string): Promise<void> {
    const t = this.tracked.get(sessionId);
    if (!t || this.stopped) return;
    const head = this.d.sessions.head(t.termId);
    if (head?.id !== sessionId || !this.d.pty.openIds().includes(t.termId)) return;
    try {
      // 排队期间 tick 可能已经把它忘了（终端退出）：那就不再读，免得又把它加回来。
      const changed = await this.serialUpdate(sessionId, () => (this.tracked.has(sessionId) ? this.update(head, t.termId, this.d.now()) : Promise.resolve<Change>("none")));
      if (changed !== "none" && !this.stopped) this.d.notify(changed);
    } catch (e) {
      this.d.log?.(`activity of session ${sessionId} failed`, e);
    }
  }

  /**
   * 收到 UserPromptSubmit（BTL-190 第 7 点）：马上重读。claude 可能还没把这条输入写进 transcript，
   * 这时先把停着的它当成在想，直到 transcript 动了（最多 30 秒）。id 可以是链上的旧 id。
   * 刚开的终端还没 tick 到：现在就开始跟踪（第一句话一发出去就算在干活，fs.watch 也马上挂上）。
   */
  async promptSubmitted(id: string): Promise<void> {
    const head = this.d.sessions.head(id);
    if (!head || this.stopped) return;
    let started: Change = "none";
    if (!this.tracked.has(head.id)) {
      const termId = this.d.pty.openIds().find((term) => this.d.sessions.head(term)?.id === head.id);
      if (termId === undefined) return;
      try {
        started = await this.serialUpdate(head.id, () => this.update(head, termId, this.d.now()));
      } catch (e) {
        this.d.log?.(`activity of session ${head.id} failed`, e);
        return;
      }
    }
    const t = this.tracked.get(head.id);
    if (!t || this.stopped) return;
    t.promptAt = this.d.now();
    t.promptSize = t.transcriptSize;
    await this.refreshSession(head.id);
    // 开始跟踪一个新的 session：界面上多了一张卡片。
    if (started !== "none" && !this.stopped) this.d.notify("visible");
  }

  /** 这个 session 最近的工具调用（含记忆读写），从旧到新，最多 3 条；没在跟踪为空。 */
  recent(sessionId: string): ActivityEvent[] {
    return [...(this.tracked.get(sessionId)?.recent ?? [])];
  }

  /** 全部 session 最近的记忆读写，从旧到新，最多 8 条。 */
  memoryLog(): ActivityEvent[] {
    return [...this.memory];
  }

  /** 当前命令输出的末尾，最多 4096 字节（不切开 UTF-8 字符）；读不到返回 ""。 */
  async output(sessionId: string): Promise<string> {
    return utf8Tail(this.tracked.get(sessionId)?.outputText ?? "", ACTIVITY_OUTPUT_LIMIT);
  }

  /** 最后一条 assistant 文字回复的结尾，最多 500 字符；没有终端在跑、还没读到时为 null。 */
  lastReply(sessionId: string): string | null {
    const r = this.tracked.get(sessionId)?.lastReply;
    if (!r) return null;
    const chars = [...r];
    return chars.length <= LAST_REPLY_LIMIT ? r : chars.slice(-LAST_REPLY_LIMIT).join("");
  }

  /** 最后一条 assistant 文字回复的全文和它的 message.id（“需要你”的判断用，调用方自己截）；没有回复或者回复没有 id 时为 null。 */
  /**
   * 这一轮自己的输出（transcript、前台命令、子 agent 的 transcript）最后一次变长的时间；后台任务的输出不算（BTL-279：
   * 空闲证据拿它判断「transcript 安静」，dev server 一直在写日志时不能永远当它在动）。没在跟踪、还没读到为 null。
   */
  turnOutputAt(sessionId: string): number | null {
    return this.tracked.get(sessionId)?.turnOutputAt ?? null;
  }

  lastReplyOf(sessionId: string): { id: string; text: string; at: number | null } | null {
    const t = this.tracked.get(sessionId);
    return t?.lastReply && t.lastReplyId ? { id: t.lastReplyId, text: t.lastReply, at: t.lastReplyAt } : null;
  }

  /**
   * transcript 显示它最近一轮已经结束（不看 hook，也不看后台任务）：最后一条回复是那一轮说完的话。还没读过、读到一轮还开着为 false。
   * 信箱用它补查回复（BTL-279 复核：回答那一轮的 UserPromptSubmit 和 Stop 都丢了，记录一直说在等）。
   */
  turnClosed(sessionId: string): boolean {
    return this.tracked.get(sessionId)?.turnOpen === false;
  }

  /** 最近一轮被切断了、没说完（BTL-329）：最后一条回复是更早的，或者只说到一半，「需要你」不拿它去判断。 */
  turnCutOff(sessionId: string): boolean {
    return this.tracked.get(sessionId)?.cutOff === true;
  }

  /** 用户点了“没事，忽略”：这一次不再提醒，直到 session 恢复活动后再次卡住。 */
  dismiss(sessionId: string): void {
    const t = this.tracked.get(sessionId);
    if (!t) return;
    this.tracker.dismiss(sessionId);
    if (this.syncVerdict(t)) this.d.notify("visible");
  }

  /** 看一遍所有打开的终端，返回有没有内容变化。 */
  private async refresh(now: number): Promise<Change> {
    const live = new Map<string, { head: Session; termId: string }>();
    for (const termId of this.d.pty.openIds()) {
      const head = this.d.sessions.head(termId);
      if (head) live.set(head.id, { head, termId });
    }
    let changed: Change = "none";
    for (const [id, t] of this.tracked) {
      if (live.has(id)) continue;
      t.watch?.close();
      t.tail?.close();
      this.tracked.delete(id);
      this.tracker.forget(id);
      this.wanted.delete(id);
      changed = "visible";
    }
    for (const { head, termId } of live.values()) {
      // 读文件的时候可能开始退出了，数据库随后就关
      if (this.stopped) return "none";
      try {
        changed = maxChange(changed, await this.serialUpdate(head.id, () => this.update(head, termId, now)));
      } catch (e) {
        this.d.log?.(`activity of session ${head.id} failed`, e);
      }
    }
    return changed;
  }

  /** 同一个 session 的更新一个接一个做。 */
  private serialUpdate(id: string, run: () => Promise<Change>): Promise<Change> {
    const prev = this.updating.get(id);
    const next = prev ? prev.then(run, run) : run();
    this.updating.set(id, next);
    const clear = () => {
      if (this.updating.get(id) === next) this.updating.delete(id);
    };
    next.then(clear, clear);
    return next;
  }

  private async update(head: Session, termId: string, now: number): Promise<Change> {
    const fresh = !this.tracked.has(head.id);
    const t = this.tracked.get(head.id) ?? this.track(head.id, termId);
    t.termId = termId;
    t.cwd = head.cwd;
    t.scope = this.scope(head);
    const { state: full, size } = await this.readTranscript(t);
    this.watchTranscript(t);
    const recentChanged = this.takeEvents(t, full, now);
    this.reportLimit(t, full, now);
    this.reportModel(t, full, now);
    const hookless = t.hooklessEndAt;
    const probe = this.probe(t, now);
    const state = await this.liveBackground(t, this.liveTurn(t, full), now, probe);
    const { eligible, ...found } = deriveActivity(state, this.d.pty.permissionShowing(termId), this.d.pty.startupDialogShowing(termId));
    const derived = this.holdPrompt(t, found, size, now);
    if (hookless !== null && !full.turnOpen && t.promptAt === null && !this.stopped) this.d.onTurnEnd?.(head.id, hookless);
    const output = await this.readOutput(t, state);
    const grew = size !== t.transcriptSize || output.size !== t.outputSize;
    if (size !== t.transcriptSize || output.turnSize !== t.turnSize) t.turnOutputAt = now;
    t.turnSize = output.turnSize;
    t.transcriptSize = size;
    t.outputSize = output.size;
    t.outputText = output.text;
    t.eligible = eligible;
    t.lastReply = state.lastReply;
    t.lastReplyId = state.lastReplyId;
    t.lastReplyAt = state.lastReplyAt;
    t.turnOpen = full.turnOpen;
    t.cutOff = full.turnOpen && !state.turnOpen;
    if (grew) t.lastOutputAt = now;
    await this.sample(t, grew, now, probe);
    const next: SessionActivity = { sessionId: t.id, ...derived, lastOutputAt: t.lastOutputAt, ...this.verdict(t), lastOutput: output.lines, limit: state.apiError ? state.apiLimit : null, ...(state.model && { model: state.model }) };
    const prev = t.activity;
    t.activity = next;
    if (next.model !== prev?.model && !this.stopped) this.d.onModelSeen?.();
    return fresh ? "visible" : activityChange(prev, next, recentChanged);
  }

  /** 用户刚在终端里 /model 换了模型：同一条只报一次，重放的旧记录不报。 */
  private reportModel(t: Tracked, state: TranscriptState, now: number): void {
    const c = state.modelChosen;
    if (!c || c.at === t.modelReportedAt) return;
    t.modelReportedAt = c.at;
    if (now - c.at <= LIVE_LIMIT_WINDOW_MS && c.at >= t.eventsSince && !this.stopped) this.d.onModelChosen?.(t.id, c.model);
  }

  /**
   * 新出现的限额记录报给 onLimit：同一条只报一次。太旧的（重放）不报，除非说的恢复时间还没到（重启、睡眠后还停在限额上）
   * 而且 session 没换过别的模型。
   */
  private reportLimit(t: Tracked, state: TranscriptState, now: number): void {
    if (this.stopped) return;
    const openAt = this.openLimits.get(t.id);
    if (openAt !== undefined && !state.apiError && state.lastReplyAt !== null && state.lastReplyAt > openAt) {
      this.openLimits.delete(t.id);
      this.d.onRecovered?.(t.id);
    }
    this.reportLimitDialog(t, state, now);
    const at = state.apiErrorAt;
    if (!state.apiError || at === null) return;
    if (!state.apiLimit) {
      if (at !== t.unknownLoggedAt && now - at <= LIVE_LIMIT_WINDOW_MS) {
        this.d.log?.(`limit: unrecognized API error in session ${t.id}: ${(state.apiErrorText ?? "").slice(0, 300)}`);
      }
      t.unknownLoggedAt = at;
      return;
    }
    if (at === t.limitReportedAt) return;
    t.limitReportedAt = at;
    const mine = modelFamily(this.d.sessions.head(t.id)?.model);
    const stillAhead = (state.apiLimit.resetsAt ?? 0) > now && (mine === null || mine === modelFamily(state.lastModel));
    if (now - at > LIVE_LIMIT_WINDOW_MS && !stillAhead) return;
    this.openLimits.set(t.id, at);
    this.d.onLimit?.(t.id, state.apiLimit, at, state.lastModel);
  }

  /** 对话记录里没有报错、只在终端里弹了限额菜单。 */
  private reportLimitDialog(t: Tracked, state: TranscriptState, now: number): void {
    const hit = this.d.pty.screenLines ? limitDialog(this.d.pty.screenLines(t.termId), now) : null;
    if (hit && !t.limitDialogOpen && !state.apiError) {
      this.openLimits.set(t.id, now);
      this.d.onLimit?.(t.id, hit, now, state.lastModel);
    }
    t.limitDialogOpen = hit !== null;
  }

  /** 找到 transcript 以后挂上 fs.watch（已经挂着就什么也不做；文件被换掉后在这里重新挂）。 */
  private watchTranscript(t: Tracked): void {
    if (!t.file || this.d.watch === null || this.stopped) return;
    const id = t.id;
    t.watch ??= this.hub.watch(t.file, "activity", {
      delayMs: this.d.watchDebounceMs ?? WATCH_DEBOUNCE_MS,
      onChange: () => void this.refreshSession(id),
      watch: this.d.watch,
      log: this.d.log,
    });
    t.watch.ensure();
  }

  /**
   * 取走这次读到的事件：工具调用记进 recent，记忆读写也记进全局的 memory，新的推给界面。
   * 文件截短或轮转以后重读出来的是旧事：recent 清空重来，只推那以后的。返回 recent 有没有变。
   */
  private takeEvents(t: Tracked, state: TranscriptState, now: number): Change {
    const pending = state.events.splice(0);
    const restarts = t.tail?.restarts ?? 0;
    let changed: Change = "none";
    if (restarts !== t.restarts) {
      t.restarts = restarts;
      t.eventsSince = now;
      // recent 清空：界面上已有的工具行要收掉，推送做不到，得重取。
      if (t.recent.length > 0) changed = "visible";
      t.recent = [];
    }
    t.hooklessEndAt = null;
    for (const raw of pending) {
      const e = liveEvent(t.id, raw);
      // 只认现场写的、没有 Stop hook 的结束；后面又开了新一轮的不算。
      if (raw.type === "turn-start") t.hooklessEndAt = null;
      else if (raw.type === "turn-end") t.hooklessEndAt = raw.hookless && raw.at >= t.eventsSince ? raw.at : null;
      if (e.kind === "turn-start") t.turnStartAt = e.at;
      if (e.kind !== "turn-start" && e.kind !== "turn-end") {
        t.recent = [...t.recent, e].slice(-RECENT_TOOLS);
        changed = maxChange(changed, "quiet");
      }
      if (e.kind === "memory-write" || e.kind === "memory-read") {
        this.memory = [...this.memory, e].sort((a, b) => a.at - b.at).slice(-RECENT_MEMORY);
      }
      if (e.at >= t.eventsSince && !this.stopped) this.d.onEvent?.(e);
    }
    return changed;
  }

  /**
   * UserPromptSubmit 到了、transcript 还没动：停着的先当在想。transcript 动了、已经记着这条输入开始的轮次
   * （hook 到之前就读到了，回得快的这一轮可能已经结束），或者过了 30 秒，就以 transcript 为准。
   */
  private holdPrompt(t: Tracked, a: Omit<DerivedActivity, "eligible">, size: number, now: number): Omit<DerivedActivity, "eligible"> {
    const recorded = t.promptAt !== null && t.turnStartAt !== null && t.turnStartAt >= t.promptAt - EVENT_SLACK_MS;
    if (t.promptAt !== null && (recorded || size !== t.promptSize || now - t.promptAt > PROMPT_HOLD_MS)) t.promptAt = null;
    if (t.promptAt === null || a.kind !== "waiting") return a;
    return { ...a, kind: "thinking", startedAt: t.promptAt };
  }

  private track(id: string, termId: string): Tracked {
    const t: Tracked = {
      id, termId, cwd: "", scope: null, file: null, tail: null, transcriptSize: 0, outputSize: 0, fileSizes: new Map(), outputText: "", lastOutputAt: null, turnSize: 0, turnOutputAt: null,
      eligible: false, lastSampleAt: Number.NEGATIVE_INFINITY, childCpuMs: null, childCpuQuiet: null, activity: null, lastReply: null, lastReplyId: null, lastReplyAt: null,
      shellKey: "", shellCommands: [], shellAlive: null, shellCheckedAt: Number.NEGATIVE_INFINITY,
      watch: null, recent: [], eventsSince: this.d.now() - EVENT_SLACK_MS, restarts: 0, limitReportedAt: null, modelReportedAt: null, unknownLoggedAt: null, limitDialogOpen: false, promptAt: null, promptSize: 0, turnStartAt: null, hooklessEndAt: null, turnOpen: null, cutOff: false,
    };
    this.tracked.set(id, t);
    return t;
  }

  private scope(head: Session): StuckScope | null {
    // 修复 session 和复盘分析 session 不判断卡住（也就不判断需要你）。
    if (head.origin !== "shipherd" || head.fixesSession !== null || head.lessonRunId !== null) return null;
    const ticket = head.ticketKey ? this.d.tickets.get(head.ticketKey) : null;
    if (head.ticketKey && (!ticket || ticket.archivedAt !== null)) return null;
    const featureId = ticket?.featureId ?? head.featureId;
    if (featureId !== null) {
      const feature = this.d.features.get(featureId);
      if (!feature || feature.archivedAt !== null) return null;
    }
    return { ticketKey: head.ticketKey, featureId };
  }

  private async readTranscript(t: Tracked): Promise<{ state: TranscriptState; size: number }> {
    t.file ??= this.d.transcriptFile(t.id);
    // 已经停了、或者这个 session 已经不跟踪了（还在途的一次刷新）：不再新挂 tail，挂上就没人关了。
    if (!t.file || this.stopped || this.tracked.get(t.id) !== t) return { state: newTranscriptState(), size: 0 };
    t.tail ??= new TranscriptTail(t.file, undefined, this.hub);
    return t.tail.read();
  }

  /**
   * 这一轮最后的动静比这个终端打开还早：跑它的 claude 进程已经没了（一轮中间被 ×、Shipherd 退出、崩溃），transcript 里不会再有它的结尾，
   * --resume 起来的 claude 停在输入框上。不当它结束，活动就一直是「在想」，消息一直送不进去（BTL-329）。不改 TranscriptTail 里的那份。
   */
  private liveTurn(t: Tracked, s: TranscriptState): TranscriptState {
    if (!s.turnOpen || s.turnOpenAt === null || s.turnOpenAt >= this.d.pty.openedAt(t.termId)) return s;
    return { ...s, turnOpen: false, running: new Map() };
  }

  /**
   * 去掉一定已经结束的后台任务，返回只剩活着的任务的状态（不改 TranscriptTail 里的那份）：
   * - 开始得比这个终端打开还早的：后台 shell 活不过它的 claude 进程，是 --resume 重放出来的旧任务；
   * - 进程树里已经没有它们的 shell 的（TaskStop 之外别的方式结束、没写通知）。进程树和卡住检查一样每 3 分钟看一次，
   *   看到没有了就不再看，直到后台任务变了；读不到就照旧算在跑。
   */
  private async liveBackground(t: Tracked, s: TranscriptState, now: number, probe: Probe): Promise<TranscriptState> {
    const openedAt = this.d.pty.openedAt(t.termId);
    let tasks = backgroundTasks(s).filter((task) => task.startedAt >= openedAt);
    const key = tasks.map((task) => task.taskId).sort().join(" ");
    if (key !== t.shellKey) {
      t.shellKey = key;
      t.shellCommands = tasks.map((task) => task.command);
      t.shellAlive = null;
    }
    if (tasks.length && t.shellAlive !== false && now - t.shellCheckedAt >= this.stuckCheckMs) await probe();
    if (t.shellAlive === false) tasks = [];
    if (tasks.length === s.background.size) return s;
    return { ...s, background: new Map(tasks.map((task) => [task.taskId, task])) };
  }

  /** 进程树读数，同一次更新里只读一次；读到后台任务的结论就记下来（已经知道没有了的不再问：前台命令的 shell 会让它们看起来又活了）。 */
  private probe(t: Tracked, now: number): Probe {
    let pending: Promise<ProcSample> | null = null;
    return () => {
      pending ??= (async () => {
        const commands = t.shellAlive === false ? [] : t.shellCommands;
        const pid = this.d.pty.pid(t.termId);
        const sample: ProcSample = pid === null ? { cpuMs: null, liveShell: null } : await (this.d.procTree ?? sampleProcTree)(pid, commands);
        if (commands.length) {
          t.shellAlive = sample.liveShell;
          t.shellCheckedAt = now;
        }
        return sample;
      })();
      return pending;
    };
  }

  /**
   * 前台 Bash 显示它自己的输出文件；其他情况显示最新后台任务的。
   * 大小把所有后台任务都算上：显示的是最新的，但旧的那个在涨也说明没有卡住。
   * 子 agent 在跑时再算上它的 transcript：只读的子 agent 在主 transcript、命令输出和子进程 CPU 上都看不出动静。
   * 这部分只算大小，不显示。
   */
  private async readOutput(t: Tracked, s: TranscriptState): Promise<{ size: number; turnSize: number; lines: string[]; text: string }> {
    const dir = t.file ? (this.d.tasksDir ?? tasksDirFor)(t.file, t.id) : null;
    const files = sortedBackground(s).flatMap((task) => task.outputFile ?? (dir ? [join(dir, `${task.taskId}.output`)] : []));
    const tool = currentTool(s);
    let shown = files.at(-1) ?? null;
    if (tool?.name === "Bash") shown = dir ? await foregroundOutputFile(dir, tool.startedAt, new Set(files.map((f) => basename(f)))) : null;
    const tail = shown ? await readOutputTail(shown) : null;
    const sizes = new Map<string, number>();
    if (shown) sizes.set(shown, tail?.size ?? t.fileSizes.get(shown) ?? 0);
    for (const f of files) if (f !== shown) sizes.set(f, (await fileSize(f)) ?? t.fileSizes.get(f) ?? 0);
    const agent = tool && AGENT_TOOLS.has(tool.name) ? tool : null;
    const subagents = agent && dir ? await subagentOutputSizes(dir, agent.startedAt) : null;
    if (subagents) for (const [f, n] of subagents) sizes.set(f, n ?? t.fileSizes.get(f) ?? 0);
    // 前台命令或子 agent 还在跑却读不到 tasks 目录：一时读不了，上次的大小继续算。
    const unread = tool?.name === "Bash" ? !shown : !!agent && !subagents;
    if (unread) for (const [f, n] of t.fileSizes) if (!sizes.has(f)) sizes.set(f, n);
    t.fileSizes = sizes;
    const size = [...sizes.values()].reduce((sum, n) => sum + n, 0);
    // 后台任务的输出文件不算这一轮的（dev server、watcher 一直在写，轮次早结束了）。
    const background = new Set(files);
    const turnSize = [...sizes].reduce((sum, [f, n]) => (background.has(f) ? sum : sum + n), 0);
    return { size, turnSize, lines: tail?.lines ?? [], text: tail ? utf8Tail(tail.text, JUDGE_OUTPUT_BYTES) : "" };
  }

  /** 卡住检测采样：平时每 3 分钟一次；已经卡住时一有动静马上采，红点不用等到下一次检查才消失。 */
  private async sample(t: Tracked, grew: boolean, now: number, probe: Probe): Promise<void> {
    if (!t.scope) {
      this.tracker.forget(t.id);
      this.wanted.delete(t.id);
      return;
    }
    if (grew || !t.eligible) this.wanted.delete(t.id);
    const moved = this.tracker.state(t.id).stuck && (grew || !t.eligible);
    if (!moved && now - t.lastSampleAt < this.stuckCheckMs) return;
    t.lastSampleAt = now;
    if (t.eligible) {
      const cpu = (await probe()).cpuMs;
      t.childCpuQuiet = cpuQuiet(t.childCpuMs, cpu);
      t.childCpuMs = cpu;
    }
    if (this.stopped) return;
    const sample = { transcriptSize: t.transcriptSize, outputSize: t.outputSize, childCpuMs: t.childCpuMs, eligible: t.eligible };
    const suspicious = this.tracker.observe(t.id, sample, now);
    if (suspicious && !this.judging.has(t.id)) this.wanted.add(t.id);
    if (!suspicious) this.wanted.delete(t.id);
  }

  private verdict(t: Tracked): Pick<SessionActivity, "stuck" | "reason" | "action"> {
    return t.scope ? this.tracker.state(t.id) : { stuck: null, reason: null, action: null };
  }

  /** 把卡住的结论写回活动，返回有没有变化。 */
  private syncVerdict(t: Tracked): boolean {
    if (!t.activity) return false;
    const next = { ...t.activity, ...this.verdict(t) };
    const changed = !isDeepStrictEqual(next, t.activity);
    t.activity = next;
    return changed;
  }

  /** 名额满了的留在 wanted 里，下一轮再看。判断要几十秒，不能挡住活动刷新，所以不等它。 */
  private startJudges(now: number): void {
    for (const id of this.wanted) {
      if (this.judging.size >= MAX_JUDGES) return;
      this.wanted.delete(id);
      const t = this.tracked.get(id);
      if (!t?.scope) continue;
      this.judging.add(id);
      this.judge(t, t.scope, now).catch((e: unknown) => this.d.log?.(`stuck judge of session ${id} failed`, e));
    }
  }

  private async judge(t: Tracked, scope: StuckScope, now: number): Promise<void> {
    const quietSince = t.lastOutputAt;
    let verdict: StuckVerdict | null = null;
    try {
      verdict = await this.d.judge(await this.judgeInput(t, now));
    } catch (e) {
      this.d.log?.(`stuck judge of session ${t.id} failed`, e);
    } finally {
      this.judging.delete(t.id);
    }
    // 判断没做成（额度、网络、超时）不能哑着：按「多久没输出」算，理由里写明没经模型确认（BTL-312）。
    if (!verdict && this.d.unconfirmedStuck && !this.stopped) {
      verdict = this.d.unconfirmedStuck(Math.max(1, Math.round((this.d.now() - (quietSince ?? now)) / 60_000)));
    }
    // 判断期间 session 退出或者 /clear：这个结论和现在的 session 无关了。
    if (this.stopped || this.tracked.get(t.id) !== t) return;
    // 有了新输出或者转去等人确认：“卡住”已经过时，“没卡住”照样算数，10 分钟静默期要记下。
    if (verdict?.stuck && (t.lastOutputAt !== quietSince || !t.eligible)) return;
    const result = this.tracker.judged(t.id, verdict, this.d.now());
    if (this.syncVerdict(t)) this.d.notify("visible");
    if (result === "newly_stuck" && verdict) this.d.onStuck({ sessionId: t.id, ...scope, reason: verdict.reason });
  }

  private async judgeInput(t: Tracked, now: number): Promise<StuckInput> {
    // 终端内容在终端宿主里（BTL-300），要问它要。
    const snap = await this.d.pty.snapshot(t.termId);
    return {
      sessionId: t.id,
      cwd: t.cwd,
      activity: t.activity ? describeActivity(t.activity) : "",
      minutes: Math.round((now - (t.lastOutputAt ?? now)) / 60_000),
      lastOutput: t.outputText,
      terminalTail: utf8Tail(stripAnsi(snap.data), JUDGE_TERMINAL_BYTES),
      childCpuQuiet: t.childCpuQuiet,
    };
  }
}
