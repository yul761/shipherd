import type { BriefEvidence } from "../../shared/daily-brief";
// 每日简报的拼装（BTL-319）。纯函数：取数在 brief-service.ts。
import { BRIEF_KEEP_DAYS, type BriefAttention, type BriefDoing, type BriefDone, type BriefPr, type BriefUnattended, type DailyBrief } from "../../shared/daily-brief";
import { turnRank, type Turn, type TurnItem } from "../../shared/turn";
import type { NowTarget, TicketClosure, WatchedPr } from "../../shared/types";
import type { WorkflowStepId } from "../../shared/workflow";
import { addDays, dayStart, localDate } from "../schedule/calendar";

const HOUR = 3_600_000;
/** session 停下这么久以后算「没人管」，之前还算正在做。 */
export const STOPPED_UNATTENDED_MS = 2 * HOUR;
/** 开着的 session 这么久没动静算「没人管」。 */
export const QUIET_SESSION_MS = 24 * HOUR;
/** 同一步停这么久算慢；CI、合并队列本来就该很快。 */
export const SLOW_MS = 24 * HOUR;
export const SLOW_FAST_STEP_MS = 2 * HOUR;

export interface BriefTicket {
  key: string;
  title: string | null;
  featureId: number | null;
  /** 做完了或者关了（effectiveStatus）。 */
  finished: boolean;
  archived: boolean;
  closure: TicketClosure | null;
  /** 开工过：有过 session 或者 PR。 */
  started: boolean;
  /** 现在有开着的（或休眠着的）session。 */
  hasSession: boolean;
}

export interface BriefInput {
  day: string;
  now: number;
  since: number;
  features: { id: number; name: string }[];
  /** 所有 ticket，含归档的。 */
  tickets: BriefTicket[];
  /** 看板（turnService.board(null)）的条目。 */
  items: TurnItem[];
  /** 还没回答的 ask_user。 */
  asks: { askId: number; sessionId: string; ticketKey: string | null; featureId: number | null; question: string; options: string[]; at: number }[];
  /** 合了的 PR（时间窗外的这里再筛一次）。 */
  merged: (BriefPr & { ticketKey: string; mergedAt: number })[];
  /** 开着的 session 的 head。 */
  sessions: { sessionId: string; ticketKey: string | null; featureId: number | null; title: string | null; lastActivityAt: number }[];
  prInfo(url: string): { ci: WatchedPr["ci"]; evidence: BriefEvidence } | null;
  workflow(ticketKey: string): { current: WorkflowStepId | null; done: number; total: number } | null;
  /** 今天已经存下的那份（重算时接着它）。 */
  current?: DailyBrief | null;
  /** 更早一天的最后一份简报。 */
  previous: DailyBrief | null;
}

/** 「做完的」从哪算起：上一份简报到现在，至少覆盖昨天，最多往前 BRIEF_KEEP_DAYS 天。 */
export function briefSince(now: number, previousAt: number | null): number {
  const today = localDate(now);
  const yesterday = dayStart(addDays(today, -1));
  if (previousAt === null) return yesterday;
  return Math.max(Math.min(previousAt, yesterday), dayStart(addDays(today, -BRIEF_KEEP_DAYS)));
}

const sessionOf = (t: Turn): string | null => ("sessionId" in t ? t.sessionId : null);
const stoppedOnly = (t: Turn) => t.owner === "you" && t.kind === "unattended" && t.why === "agent_stopped";
const stepKey = (t: Turn) => `${t.owner}:${t.kind}`;

export function buildDailyBrief(i: BriefInput): DailyBrief {
  const epics = new Map(i.features.map((f) => [f.id, f.name]));
  const tickets = new Map(i.tickets.map((t) => [t.key, t]));
  const epicOf = (id: number | null) => (id === null ? null : epics.get(id) ?? null);

  const target = (ticketKey: string | null, featureId: number | null, sessionId: string | null): NowTarget | null => {
    if (ticketKey !== null) return { page: "ticket", key: ticketKey, sessionId };
    if (featureId !== null) return { page: "feature", id: featureId, sessionId };
    return sessionId !== null ? { page: "shipherd", sessionId } : null;
  };
  const base = (ticketKey: string | null, featureId: number | null, sessionId: string | null) => ({
    ticketKey,
    featureId,
    epic: epicOf(featureId),
    title: ticketKey !== null ? tickets.get(ticketKey)?.title ?? null : null,
    target: target(ticketKey, featureId, sessionId),
  });

  // 要你处理的
  const attention: BriefAttention[] = [];
  const askIds = new Set<number>();
  for (const it of i.items) {
    if (it.turn.owner !== "you" || stoppedOnly(it.turn)) continue;
    if (it.turn.kind === "answer" && it.turn.askId !== null) askIds.add(it.turn.askId);
    const info = it.pr ? i.prInfo(it.pr.url) : null;
    const b = base(it.ticketKey, it.featureId, sessionOf(it.turn));
    const notice = it.turn.kind === "shipherd" && "target" in it.turn.notice ? (it.turn.notice.target as NowTarget) : null;
    attention.push({ ...b, ...(notice && { target: notice }), pr: it.pr, turn: it.turn, since: it.since, ci: info?.ci ?? null, evidence: info?.evidence ?? null });
  }
  for (const a of i.asks) {
    if (askIds.has(a.askId)) continue;
    const turn: Turn = { owner: "you", kind: "answer", question: a.question, options: a.options, askId: a.askId, sessionId: a.sessionId };
    attention.push({ ...base(a.ticketKey, a.featureId, a.sessionId), pr: null, turn, since: a.at, ci: null, evidence: null });
  }
  attention.sort((a, b) => turnRank(a.turn)[1] - turnRank(b.turn)[1] || a.since - b.since);

  // 正在做的、停了很久的
  const doing: BriefDoing[] = [];
  const unattended: BriefUnattended[] = [];
  const onBoard = new Set<string>();
  const sessionsOnBoard = new Set<string>();
  const prevDoing = new Map((i.previous?.doing ?? []).map((d) => [`${d.ticketKey}\n${d.pr?.url ?? ""}`, d]));
  for (const a of attention) {
    if (a.ticketKey !== null) onBoard.add(a.ticketKey);
    const s = sessionOf(a.turn);
    if (s !== null) sessionsOnBoard.add(s);
  }
  // 条目是逐项的：ticket 上有 PR 或别的在动的条目时，「session 停着」那条不另列；有 PR 条目时，只说「agent 在干活」的那条也不另列。
  const busy = new Set(i.items.filter((x) => !stoppedOnly(x.turn)).map((x) => x.ticketKey));
  const withPr = new Set(i.items.filter((x) => x.pr !== null).map((x) => x.ticketKey));
  const lastActivity = new Map(i.sessions.map((s) => [s.sessionId, s.lastActivityAt]));
  const rows = new Set<string>();
  for (const it of i.items) {
    const stopped = stoppedOnly(it.turn);
    if (it.ticketKey !== null && it.pr === null) {
      if (stopped && busy.has(it.ticketKey)) continue;
      if (it.turn.owner === "agent" && withPr.has(it.ticketKey)) continue;
    }
    // 总控自己停着不算在做什么，也不算没人管。
    if (stopped && it.ticketKey === null) continue;
    if (it.turn.owner !== "agent" && it.turn.owner !== "external" && !stopped) continue;
    const s = sessionOf(it.turn);
    if (it.ticketKey !== null) onBoard.add(it.ticketKey);
    if (s !== null) sessionsOnBoard.add(s);
    const b = base(it.ticketKey, it.featureId, s);
    // 休眠的、重启后没开终端的拿不到「最后一次回话」，停下的时间会是现在：用 session 最后一次活动兜底。
    const stoppedAt = stopped ? Math.min(it.since, (s !== null ? lastActivity.get(s) : undefined) ?? it.since) : it.since;
    if (stopped && i.now - stoppedAt >= STOPPED_UNATTENDED_MS) {
      unattended.push({ ...b, why: "stopped", sessionId: s, since: stoppedAt });
      continue;
    }
    // 总控自己在干活不列。
    if (it.ticketKey === null) continue;
    const row = `${it.ticketKey}\n${it.pr?.url ?? ""}`;
    if (rows.has(row)) continue;
    rows.add(row);
    const w = i.workflow(it.ticketKey);
    const step = w?.current ?? null;
    const prev = prevDoing.get(row);
    const fast = it.turn.owner === "external" && (it.turn.kind === "ci_running" || it.turn.kind === "merge_queue");
    // CI、合并队列每一轮都是新的：不沿用昨天的时间。
    const since = !fast && prev && stepKey(prev.turn) === stepKey(it.turn) && prev.step === step ? Math.min(prev.since, it.since) : it.since;
    doing.push({
      ...b, pr: it.pr, turn: it.turn, since, step, stepsDone: w?.done ?? null, stepsTotal: w?.total ?? null,
      slow: i.now - since >= (fast ? SLOW_FAST_STEP_MS : SLOW_MS),
    });
  }
  doing.sort((a, b) => Number(b.slow) - Number(a.slow) || a.since - b.since);

  for (const s of i.sessions) {
    if (sessionsOnBoard.has(s.sessionId) || i.now - s.lastActivityAt < QUIET_SESSION_MS) continue;
    if (s.ticketKey !== null && onBoard.has(s.ticketKey)) continue;
    const b = base(s.ticketKey, s.featureId, s.sessionId);
    unattended.push({ ...b, title: b.title ?? s.title, why: "quiet", sessionId: s.sessionId, since: s.lastActivityAt });
    if (s.ticketKey !== null) onBoard.add(s.ticketKey);
  }
  // 做完的：合并的 PR（按 ticket 并成一条）、关掉的 ticket、上一份里还开着现在完成了的。
  const done = new Map<string, BriefDone>();
  const inWindow = (at: number) => at >= i.since && at <= i.now;
  const seenPr = new Set<string>();
  for (const p of [...i.merged].sort((a, b) => a.mergedAt - b.mergedAt)) {
    if (!inWindow(p.mergedAt) || seenPr.has(p.url)) continue;
    seenPr.add(p.url);
    const ref: BriefPr = { repo: p.repo, number: p.number, title: p.title, url: p.url };
    const d = done.get(p.ticketKey);
    if (d) {
      d.prs.push(ref);
      d.what = d.prs.map((x) => x.title).join("；");
      d.at = p.mergedAt;
    } else {
      const featureId = tickets.get(p.ticketKey)?.featureId ?? null;
      done.set(p.ticketKey, { ...base(p.ticketKey, featureId, null), how: "merged", what: p.title, prs: [ref], at: p.mergedAt });
    }
  }
  for (const t of i.tickets) {
    if (done.has(t.key) || !t.closure || !inWindow(t.closure.at)) continue;
    done.set(t.key, { ...base(t.key, t.featureId, null), how: "closed", what: t.closure.reason, prs: [], at: t.closure.at });
  }
  // 手动标完成的没有时间戳：之前认出来过的接着列，时间不变。
  for (const d of [...(i.previous?.done ?? []), ...(i.current?.done ?? [])]) {
    if (d.how !== "done" || d.ticketKey === null || done.has(d.ticketKey) || !inWindow(d.at) || !tickets.get(d.ticketKey)?.finished) continue;
    done.set(d.ticketKey, d);
  }
  for (const before of [i.previous, i.current]) {
    if (!before) continue;
    for (const x of [...before.attention, ...before.doing, ...before.unattended]) {
      const t = x.ticketKey !== null ? tickets.get(x.ticketKey) : undefined;
      if (!t || !t.finished || t.closure || done.has(t.key)) continue;
      done.set(t.key, { ...base(t.key, t.featureId, null), how: "done", what: t.title ?? t.key, prs: [], at: i.now });
    }
  }
  // 进行中但没开着 session 的；刚合了、关了的已经列在「做完的」里，不再重复。
  for (const t of i.tickets) {
    if (t.finished || t.archived || !t.started || t.hasSession || onBoard.has(t.key) || done.has(t.key)) continue;
    unattended.push({ ...base(t.key, t.featureId, null), why: "no_session", sessionId: null, since: null });
  }
  const order = (id: number | null) => (id === null ? Number.MAX_SAFE_INTEGER : id);
  return {
    day: i.day,
    generatedAt: i.now,
    since: i.since,
    attention,
    done: [...done.values()].sort((a, b) => order(a.featureId) - order(b.featureId) || a.at - b.at),
    doing,
    unattended,
  };
}
