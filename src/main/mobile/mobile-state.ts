// 发给手机的那份 state（BTL-302，docs/mobile/protocol.md 9.3）：从「待你决定」和「现在」页拼出来，只读。
// 在主线程上算（数据都在这里），只在手机在线时算；结果交给 worker 加密发走。
import { MAX_PLAINTEXT_BYTES, MAX_TEXT_CHARS, type MobileNowRow, type MobileQuestion, type MobileRowStatus, type MobileState } from "../../shared/mobile-protocol";
import type { InboxItemView, NowRow, NowView } from "../../shared/types";
import { countRows } from "../now/now-view";

export interface StateLabels {
  /** epic 总控叫什么："epic 手机端 的总控"。 */
  coordinator(epic: string): string;
  shipherd: string;
  /** 修复 session（没有 ticket 时）。 */
  fix: string;
}

const cut = (s: string | null, n = MAX_TEXT_CHARS): string | null => (s === null ? null : s.length > n ? s.slice(0, n) : s);

/** 还没答的提问（已经在卡片上答了、等着送进终端的不算）：发给手机的 questions 和推送的数字都用它。 */
export function openQuestions<T extends Pick<InboxItemView, "kind" | "answer">>(items: T[]): T[] {
  return items.filter((d) => d.kind === "decision" && d.answer === null);
}

/** 行的状态，顺序就是优先级：休眠、要你的（有问题、等确认）、卡住、撞限额、在干活、在换新或排队合并、停着。 */
export function rowStatus(r: NowRow): MobileRowStatus {
  if (r.hibernated) return "hibernated";
  if (r.decisions > 0) return "needs_you";
  if (r.activity?.stuck === true) return "stuck";
  if (r.needsYou !== null) return "needs_you";
  if (r.activity?.limit) return "limited";
  if (r.working) return "working";
  if (r.refreshing !== null || r.mergeQueued) return "waiting";
  return "idle";
}

/**
 * questions：还没答的「待你决定」（已经在卡片上答了、等着送进终端的不算），新的在前。
 * rows：「现在」页上有 session 的行（只有 PR、没有 session 的行不能捎话，不发）。counts 和桌面「现在」页用同一个算法。
 */
export function buildMobileState(decisions: InboxItemView[], now: NowView, at: number, labels: StateLabels): MobileState {
  const epicOf = new Map<number, string>();
  for (const f of now.features) if (f.id !== null) epicOf.set(f.id, f.name);
  const rowsWithEpic: { row: NowRow; epic: string | null }[] = [
    ...(now.shipherd ? [{ row: now.shipherd, epic: null }] : []),
    ...now.features.flatMap((f) => f.rows.map((row) => ({ row, epic: f.id === null ? null : f.name }))),
  ];
  const titleOf = new Map<string, string>();
  for (const { row } of rowsWithEpic) if (row.ticketKey && row.title) titleOf.set(row.ticketKey, row.title);

  const who = (o: { role?: InboxItemView["role"]; coordinator: boolean; ticketKey: string | null; epic: string | null; shipherd: boolean }): string => {
    if (o.shipherd) return labels.shipherd;
    if (o.ticketKey) return o.ticketKey;
    if (o.coordinator && o.epic) return labels.coordinator(o.epic);
    return labels.fix;
  };

  const questions: MobileQuestion[] = openQuestions(decisions)
    .sort((a, b) => b.createdAt - a.createdAt || b.id - a.id)
    .map((d) => {
      const epic = d.featureId !== null ? (epicOf.get(d.featureId) ?? null) : null;
      return {
        id: d.id, sessionId: d.sessionId,
        who: who({ coordinator: d.role === "feature_coordinator", ticketKey: d.ticketKey, epic, shipherd: d.role === "shipherd" }),
        ticket: d.ticketKey, title: d.ticketKey ? (titleOf.get(d.ticketKey) ?? null) : null,
        question: cut(d.text)!, context: cut(d.context), options: d.options.slice(0, 20).map((o) => cut(o, 500)!), askedAt: d.createdAt,
      };
    })
    .map((q) => fitQuestion(q));

  const rows: MobileNowRow[] = rowsWithEpic.flatMap(({ row, epic }) =>
    row.sessionId === null
      ? []
      : [{
          sessionId: row.sessionId,
          who: who({ coordinator: row.coordinator, ticketKey: row.ticketKey, epic: epic ?? row.where, shipherd: row === now.shipherd }),
          ticket: row.ticketKey, title: row.title, epic,
          status: rowStatus(row), needsYou: cut(row.needsYou, 500), questions: row.decisions,
          prs: row.prs.flatMap((p) => (p.number !== null && p.state !== null ? [{ number: p.number, state: p.state, ci: p.ci }] : [])),
        }],
  );

  const all = rowsWithEpic.map((r) => r.row);
  const c = countRows(all);
  return fitState({ at, questions, now: { counts: { running: now.running, needsYou: c.needsYou, stuck: c.stuck }, rows, truncated: false } });
}

const bytes = (x: unknown): number => new TextEncoder().encode(JSON.stringify({ v: 1, type: "state", seq: Number.MAX_SAFE_INTEGER, ts: Date.now(), body: x })).length;

/**
 * 一个问题自己就放不下（很长的中文问题、背景，加上很多长选项）：先缩背景，再缩问题本身，直到单独一个问题的 state 放得下。
 * 选项一个字都不动（手机答的就是选项原文）。这样 fitState 去掉问题时不会把唯一的一个也去掉。
 */
export function fitQuestion(q: MobileQuestion, limit = MAX_PLAINTEXT_BYTES - 256): MobileQuestion {
  const size = (x: MobileQuestion) => bytes({ at: 0, questions: [x], now: { counts: { running: 0, needsYou: 0, stuck: 0 }, rows: [], truncated: true } });
  let out = q;
  for (const key of ["context", "question"] as const) {
    if (size(out) <= limit) return out;
    const text = out[key];
    if (!text) continue;
    // 二分找放得下的最长前缀（按 UTF-16 码元；切开的半个代理对 JSON 会转义，不影响上限）。
    let lo = 0;
    let hi = text.length;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (size({ ...out, [key]: text.slice(0, mid) }) <= limit) lo = mid;
      else hi = mid - 1;
    }
    out = { ...out, [key]: key === "context" && lo === 0 ? null : text.slice(0, lo) };
  }
  return out;
}

/**
 * 明文超过上限时从后往前去掉：先去掉不需要你的行，再去掉需要你的行，最后去掉最老的问题；去掉了就 truncated。
 * 留一点余量给信封。
 */
export function fitState(s: MobileState, limit = MAX_PLAINTEXT_BYTES - 256): MobileState {
  if (bytes(s) <= limit) return s;
  const rows = [...s.now.rows];
  const questions = [...s.questions];
  const out = (): MobileState => ({ ...s, questions, now: { ...s.now, rows, truncated: true } });
  const calm = (r: MobileNowRow) => r.status !== "needs_you" && r.status !== "stuck";
  // 每一项只量一次，去掉时减掉它的字节和一个逗号（不每轮都把整份重新序列化）；最后再量一次整份，不够再接着去。
  const enc = new TextEncoder();
  const itemBytes = (x: unknown) => enc.encode(JSON.stringify(x)).length + 1;
  let total = bytes(out());
  const drop = (): boolean => {
    let i = -1;
    for (let k = rows.length - 1; k >= 0; k--) {
      if (calm(rows[k]!)) {
        i = k;
        break;
      }
    }
    if (i < 0 && rows.length > 0) i = rows.length - 1;
    if (i >= 0) total -= itemBytes(rows.splice(i, 1)[0]);
    else if (questions.length > 0) total -= itemBytes(questions.pop());
    else return false;
    return true;
  };
  for (;;) {
    while (total > limit && drop());
    total = bytes(out());
    if (total <= limit || !drop()) break;
    total = bytes(out());
  }
  return out();
}
