import { describe, expect, it } from "vitest";
import { scopeBrief, type DailyBrief } from "../../shared/daily-brief";
import type { TurnItem } from "../../shared/turn";
import { briefSince, buildDailyBrief, type BriefInput, type BriefTicket } from "./daily-brief";

const HOUR = 3_600_000;
const NOW = new Date(2026, 11, 23, 9, 0).getTime();

const ticket = (key: string, featureId: number | null, o: Partial<BriefTicket> = {}): BriefTicket => ({
  key, title: `title ${key}`, featureId, finished: false, archived: false, closure: null, started: true, hasSession: true, ...o,
});
const pr = (n: number) => ({ repo: "o/web", number: n, title: `PR ${n}`, url: `https://github.com/o/web/pull/${n}` });
const item = (ticketKey: string | null, featureId: number | null, turn: TurnItem["turn"], o: Partial<TurnItem> = {}): TurnItem => ({
  ticketKey, featureId, turn, pr: null, since: NOW - HOUR, others: 0, ...o,
});

/** 2 个 epic，各有已合并、进行中、等 review、卡住的 ticket，加 1 个待回答的提问。 */
const demo = (): BriefInput => ({
  day: "2026-12-23",
  now: NOW,
  since: NOW - 30 * HOUR,
  features: [{ id: 1, name: "Offline" }, { id: 2, name: "Billing" }],
  tickets: [1, 2].flatMap((f) => [
    ticket(`T${f}-1`, f, { finished: true }), ticket(`T${f}-2`, f), ticket(`T${f}-3`, f), ticket(`T${f}-4`, f),
  ]),
  items: [1, 2].flatMap((f) => [
    item(`T${f}-2`, f, { owner: "agent", kind: "working", sessionId: `s${f}2` }),
    item(`T${f}-3`, f, { owner: "you", kind: "merge", risk: null }, { pr: pr(f * 10 + 3) }),
    item(`T${f}-4`, f, { owner: "you", kind: "stuck", source: "blocked_report", detail: "no creds", sessionId: `s${f}4` }),
  ]),
  asks: [{ askId: 7, sessionId: "s12", ticketKey: "T1-2", featureId: 1, question: "A or B?", options: ["A", "B"], at: NOW - 2 * HOUR }],
  merged: [1, 2].map((f) => ({ ticketKey: `T${f}-1`, ...pr(f * 10 + 1), mergedAt: NOW - 10 * HOUR })),
  sessions: [],
  prInfo: (url) => (url.endsWith("/13") ? { ci: "passing", evidence: 2 } : { ci: "failing", evidence: 0 }),
  workflow: () => ({ current: "implement", done: 1, total: 5 }),
  previous: null,
});

const keys = (xs: { ticketKey: string | null }[]) => xs.map((x) => x.ticketKey);

describe("buildDailyBrief", () => {
  it("2 个 epic 的四部分内容", () => {
    const b = buildDailyBrief(demo());
    expect(b.attention.map((a) => [a.ticketKey, a.turn.owner === "you" ? a.turn.kind : null])).toEqual([
      ["T1-2", "answer"], ["T1-4", "stuck"], ["T2-4", "stuck"], ["T1-3", "merge"], ["T2-3", "merge"],
    ]);
    expect(b.attention.find((a) => a.ticketKey === "T1-3")).toMatchObject({ epic: "Offline", ci: "passing", evidence: 2, pr: pr(13) });
    expect(b.attention.find((a) => a.ticketKey === "T2-3")).toMatchObject({ epic: "Billing", ci: "failing", evidence: 0 });
    expect(b.done).toEqual([
      expect.objectContaining({ ticketKey: "T1-1", epic: "Offline", how: "merged", what: "PR 11" }),
      expect.objectContaining({ ticketKey: "T2-1", epic: "Billing", how: "merged", what: "PR 21" }),
    ]);
    expect(keys(b.doing)).toEqual(["T1-2", "T2-2"]);
    expect(b.doing[0]).toMatchObject({ step: "implement", stepsDone: 1, stepsTotal: 5, slow: false });
    expect(b.unattended).toEqual([]);
  });

  it("看板已经带着的提问不重复", () => {
    const i = demo();
    i.items.push(item("T1-2", 1, { owner: "you", kind: "answer", question: "A or B?", options: [], askId: 7, sessionId: "s12" }));
    expect(buildDailyBrief(i).attention.filter((a) => a.turn.owner === "you" && a.turn.kind === "answer")).toHaveLength(1);
  });

  it("时间窗外的合并不算；关掉的带理由；上一份里开着、现在完成的算做完", () => {
    const i = demo();
    i.merged = [{ ticketKey: "T1-1", ...pr(11), mergedAt: i.since - 1 }];
    i.tickets.push(ticket("C-1", null, { finished: true, closure: { at: NOW - HOUR, reason: "不做了", source: "user" } }));
    const previous = buildDailyBrief(demo());
    i.tickets = i.tickets.map((t) => (t.key === "T2-2" ? { ...t, finished: true } : t));
    i.items = i.items.filter((x) => x.ticketKey !== "T2-2");
    i.previous = previous;
    expect(buildDailyBrief(i).done.map((d) => [d.ticketKey, d.how, d.what])).toEqual([
      ["T2-2", "done", "title T2-2"], ["C-1", "closed", "不做了"],
    ]);
  });

  it("同一步停了很久标成慢：时间从上一份简报沿用", () => {
    const first = buildDailyBrief(demo());
    const i = demo();
    i.now = NOW + 24 * HOUR;
    i.items = i.items.map((x) => ({ ...x, since: i.now - HOUR }));
    i.previous = first;
    const d = buildDailyBrief(i).doing[0];
    expect(d).toMatchObject({ since: NOW - HOUR, slow: true });
  });

  it("没人管的：停了很久的、开着没动静的、没有 session 的进行中 ticket", () => {
    const i = demo();
    i.tickets.push(ticket("U-1", null), ticket("U-2", null, { hasSession: false }), ticket("U-3", null, { hasSession: false, started: false }));
    i.items.push(item("U-1", null, { owner: "you", kind: "unattended", why: "agent_stopped", canSend: false, sessionId: "u1" }, { since: NOW - 5 * HOUR }));
    i.sessions = [
      { sessionId: "old", ticketKey: null, featureId: 2, title: "fix", lastActivityAt: NOW - 30 * HOUR },
      { sessionId: "new", ticketKey: null, featureId: 2, title: "x", lastActivityAt: NOW - HOUR },
      { sessionId: "s12", ticketKey: "T1-2", featureId: 1, title: "busy", lastActivityAt: NOW - 30 * HOUR },
    ];
    expect(buildDailyBrief(i).unattended.map((u) => [u.why, u.ticketKey ?? u.sessionId])).toEqual([
      ["stopped", "U-1"], ["quiet", "old"], ["no_session", "U-2"],
    ]);
  });

  it("今天合了的 ticket 只列在做完的里，不再算没人管", () => {
    const i = demo();
    i.tickets.push(ticket("M-1", null, { hasSession: false }));
    i.merged = [{ ...pr(99), ticketKey: "M-1", mergedAt: NOW - HOUR }];
    const b = buildDailyBrief(i);
    expect(keys(b.done)).toContain("M-1");
    expect(keys(b.unattended)).not.toContain("M-1");
  });

  it("一个 ticket 的几个 PR 各列一条；有 PR 时「session 停着」那条不另列", () => {
    const i = demo();
    i.tickets.push(ticket("P-1", null));
    i.items.push(
      item("P-1", null, { owner: "you", kind: "merge", risk: null }, { pr: pr(71) }),
      item("P-1", null, { owner: "you", kind: "merge", risk: null }, { pr: pr(72) }),
      item("P-1", null, { owner: "you", kind: "unattended", why: "agent_stopped", canSend: false, sessionId: "p1" }, { since: NOW - 5 * HOUR }),
    );
    const b = buildDailyBrief(i);
    expect(b.attention.filter((a) => a.ticketKey === "P-1").map((a) => a.pr?.number)).toEqual([71, 72]);
    expect(keys(b.unattended)).not.toContain("P-1");
  });

  it("停下的时间拿不到时（休眠、重启后）用最后一次活动", () => {
    const i = demo();
    i.tickets.push(ticket("H-1", null));
    i.items.push(item("H-1", null, { owner: "you", kind: "unattended", why: "agent_stopped", canSend: false, sessionId: "h1" }, { since: NOW }));
    i.sessions.push({ sessionId: "h1", ticketKey: "H-1", featureId: null, title: null, lastActivityAt: NOW - 30 * HOUR });
    expect(buildDailyBrief(i).unattended).toContainEqual(expect.objectContaining({ ticketKey: "H-1", why: "stopped", since: NOW - 30 * HOUR }));
  });

  it("昨天认出来的手动完成，今天还列着，时间不变", () => {
    const i = demo();
    i.tickets.push(ticket("D-1", null, { finished: true }));
    const at = NOW - 20 * HOUR;
    i.previous = {
      day: "2026-12-22", generatedAt: at, since: at - HOUR, attention: [], doing: [], unattended: [],
      done: [{ ticketKey: "D-1", featureId: null, epic: null, title: "D-1", target: null, how: "done", what: "D-1", prs: [], at }],
    };
    expect(buildDailyBrief(i).done).toContainEqual(expect.objectContaining({ ticketKey: "D-1", at }));
  });

  it("刚停下的算正在做，不算没人管", () => {
    const i = demo();
    i.items = [item("T1-2", 1, { owner: "you", kind: "unattended", why: "agent_stopped", canSend: false, sessionId: "s" })];
    i.asks = [];
    const b = buildDailyBrief(i);
    expect(keys(b.doing)).toEqual(["T1-2"]);
    expect(b.attention).toEqual([]);
  });

  it("scopeBrief 只留一个 epic", () => {
    const b: DailyBrief = scopeBrief(buildDailyBrief(demo()), 2);
    expect([...b.attention, ...b.done, ...b.doing].every((x) => x.featureId === 2)).toBe(true);
    expect(b.done).toHaveLength(1);
  });
});

describe("briefSince", () => {
  const yesterday = new Date(2026, 11, 22).getTime();
  it("没有上一份：昨天 0 点", () => expect(briefSince(NOW, null)).toBe(yesterday));
  it("上一份更早（周末）：从上一份算起", () => expect(briefSince(NOW, yesterday - 40 * HOUR)).toBe(yesterday - 40 * HOUR));
  it("上一份是昨天晚上：仍然覆盖整个昨天", () => expect(briefSince(NOW, NOW - 10 * HOUR)).toBe(yesterday));
  it("最多往前 14 天", () => expect(briefSince(NOW, 0)).toBe(new Date(2026, 11, 9).getTime()));
});
