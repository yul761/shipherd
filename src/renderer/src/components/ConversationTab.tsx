// 对话 tab（UI 重做第 5 层）：一条时间线——主流对话、换新分隔线，总控对话区还穿插子 session 的汇报。
// 下面的输入框发给开发 session。ticket 页还能「并排显示终端」。
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { CONV_QUERY_MAX, type ConvMessage } from "../../../shared/conversation";
import type { InboxScope } from "../../../shared/types";
import { api, ShipherdError } from "../api";
import {
  buildTimeline, draftCheck, keepSelection, latestOnly, mergeConvPage, mergeReportPage, queuedText, sendBlockText, turnBlocks,
  type ConvFilter, type ConvLoaded, type ReportsLoaded, type TimelineItem,
} from "../conversation-view";
import { reportError } from "../errors";
import { resetClock } from "../availability-view";
import { saveConvSplit, savedConvSplit } from "../local-prefs";
import { S } from "../strings";
import { ReportBody } from "./InboxPanes";
import { STATE_DEBOUNCE_MS } from "./useStateRefetch";

/** 一页取多少条对话、多少条汇报。 */
const CONV_PAGE = 50;
const REPORT_PAGE = 30;

/** 只吃 props 的时间线：同一轮的几条 agent 消息合成一块（turnBlocks）。 */
export function ConversationFeed(p: { items: TimelineItem[]; hasOlder: boolean; onOlder: () => void; now: number; emptyText?: string }) {
  return (
    <div className="feed">
      {p.hasOlder && <button className="older" onClick={p.onOlder}>{S.conv.older}</button>}
      {p.items.length === 0 && <p className="muted">{p.emptyText ?? S.conv.empty}</p>}
      {turnBlocks(p.items).map((b) => {
        if (b.kind === "turn") return <div key={b.key} className="msg-a">{b.msgs.map((m) => <p key={m.id}>{m.text}</p>)}</div>;
        const it = b.item;
        switch (it.kind) {
          case "msg": return <div key={it.key} className="msg-u">{S.conv.you}{it.msg.text}</div>;
          case "sep": return <div key={it.key} className="sep"><span>{S.conv.refreshSep(resetClock(it.at, p.now))}</span></div>;
          case "report": return <div key={it.key} className={`inbox-report ${it.report.reportKind ?? "progress"}`}><ReportBody r={it.report} /></div>;
        }
      })}
    </div>
  );
}

/** 搜索结果：平铺。还没搜时为 null。 */
export function SearchHits({ hits }: { hits: ConvMessage[] | null }) {
  if (hits === null) return null;
  if (hits.length === 0) return <p className="muted">{S.conv.noMatch}</p>;
  return (
    <div className="feed">
      {hits.map((m) => (
        <div key={m.id} className={m.role === "user" ? "msg-u" : "msg-a"}>
          {m.role === "user" && S.conv.you}{m.text}
        </div>
      ))}
    </div>
  );
}

export function SendBar(p: {
  busy: boolean; notice: string | null;
  draft: string; onDraft: (s: string) => void; onSend: () => void;
}) {
  const check = draftCheck(p.draft);
  return (
    <div className="conv-input">
      <textarea rows={3} value={p.draft} placeholder={S.conv.sendPlaceholder} onChange={(e) => p.onDraft(e.target.value)} />
      <div className="conv-actions">
        <button className="primary" disabled={p.busy || check.blank || check.over} onClick={p.onSend}>{S.conv.send}</button>
      </div>
      {check.over && <p className="error">{S.conv.tooLong(check.max)}</p>}
      {p.notice && <p className="error conv-notice">{p.notice}</p>}
    </div>
  );
}

/** 发一句的结果：clear 清草稿；notice 给了就显示（undefined：期间切了 session，不动提示）。 */
export interface SendResult {
  clear: boolean;
  notice?: string;
}

/** 发送栏按一下「发送」：空的、超长的、正在发的不发。 */
export async function runSend(
  now: { draft: string; busy: boolean },
  send: (draft: string) => Promise<SendResult>,
  set: { draft: (v: string) => void; busy: (v: boolean) => void; notice: (v: string | null) => void },
): Promise<void> {
  const check = draftCheck(now.draft);
  if (now.busy || check.blank || check.over) return;
  set.busy(true);
  set.notice(null);
  try {
    const r = await send(now.draft);
    if (r.clear) set.draft("");
    if (r.notice !== undefined) set.notice(r.notice);
  } finally {
    set.busy(false);
  }
}

/**
 * 发送栏和它的草稿（BTL-242）：草稿放在这里，打一个字只重画这一块，不再重画整条时间线。
 * 草稿是整个 tab 共用的，切 session 不清；提示跟着 session（resetKey）清掉。
 */
export function Composer(p: { resetKey: string; send: (draft: string) => Promise<SendResult> }) {
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  useEffect(() => setNotice(null), [p.resetKey]);
  const onSend = () => void runSend({ draft, busy }, p.send, { draft: setDraft, busy: setBusy, notice: setNotice });
  return <SendBar busy={busy} notice={notice} draft={draft} onDraft={setDraft} onSend={onSend} />;
}

export function ConversationTab(p: {
  /** 链上任意 id；默认显示的那个 session。 */
  rootSessionId: string;
  /** 多于一个时顶上出切换条（id 用链根）。 */
  sessions: { id: string; label: string }[];
  /** ticket 页传：渲染这个 session 的终端（复用 TicketPage 已有的 TerminalPane 状态）。不传就不出「并排显示终端」。 */
  renderTerminal?: (sessionId: string) => ReactNode;
  /** 总控对话区传：把这个范围的汇报按时间排进来。 */
  reportScope?: InboxScope;
  /** 「并排显示终端」按页面记，这是页面的名字（比如 `ticket:BTL-7`）；不给时用 rootSessionId。 */
  page?: string;
  /** 落点要求换到 rootSessionId 时加一（ticket 页从卡片进来）；其余时候 rootSessionId 变了也不跟着跳。 */
  focusKey?: number;
  /** 放在输入框上面（总控页的 ShipherdReplies）。 */
  footer?: ReactNode;
}) {
  // 选中的 session 只在两种时候变：用户点了切换条；或者它从列表里没了（回到默认）。
  // 默认的那个（rootSessionId）按最近活动变了不跟着跳；落点明确要换时由 focusKey 推一次。
  const [selected, setSelected] = useState(p.rootSessionId);
  const sessionIds = p.sessions.map((s) => s.id).join("\n");
  useEffect(() => setSelected((cur) => keepSelection(cur, p.sessions, p.rootSessionId)), [sessionIds]);
  useEffect(() => {
    if (p.focusKey !== undefined) setSelected(p.rootSessionId);
  }, [p.focusKey]);
  const scope = p.reportScope ?? null;
  const scopeKey = scope ? JSON.stringify(scope) : null;

  const [conv, setConv] = useState<ConvLoaded | null>(null);
  const [reports, setReports] = useState<ReportsLoaded | null>(null);
  const [filter, setFilter] = useState<ConvFilter>("all");
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<ConvMessage[] | null>(null);
  const splitPage = p.page ?? p.rootSessionId;
  const [split, setSplit] = useState(() => savedConvSplit(splitPage));
  /** 搜索只认最后一次：先发的晚回来不覆盖后发的。 */
  const searchSeq = useRef(latestOnly());

  /** 每切一次 session 加一：旧 session 的回包不再写进来。 */
  const gen = useRef(0);
  /** 当前显示的链根（取自消息）；推送事件带的是链根，拿它比。 */
  const root = conv?.messages[0]?.rootSessionId ?? null;
  const rootRef = useRef(root);
  rootRef.current = root;

  useEffect(() => {
    const g = ++gen.current;
    const live = () => gen.current === g;
    setConv(null);
    setReports(null);
    setHits(null);
    const latest = () => {
      api.convList(selected, { limit: CONV_PAGE }).then((pg) => live() && setConv((c) => mergeConvPage(c, pg, false)), reportError);
    };
    const latestReports = () => {
      if (!scope) return;
      api.inboxReports(scope, { limit: REPORT_PAGE }).then((pg) => live() && setReports((r) => mergeReportPage(r, pg, false)), (e) => {
        // 汇报取不到：报错，但对话照常显示（当作没有汇报）。
        reportError(e);
        if (live()) setReports((r) => r ?? { reports: [], hasMore: false });
      });
    };
    latest();
    latestReports();
    // hook 事件一来一串：合并成一次重取（同 useStateRefetch 的防抖）。
    let timer: ReturnType<typeof setTimeout> | null = null;
    let reportTimer: ReturnType<typeof setTimeout> | null = null;
    const onRoot = (r: string) => {
      if (r !== rootRef.current && r !== selected) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(latest, STATE_DEBOUNCE_MS);
    };
    const offs = [api.onConvAppended(onRoot)];
    if (scope) {
      offs.push(api.onStateChanged(() => {
        if (reportTimer) clearTimeout(reportTimer);
        reportTimer = setTimeout(latestReports, STATE_DEBOUNCE_MS);
      }));
    }
    return () => {
      gen.current++;
      if (timer) clearTimeout(timer);
      if (reportTimer) clearTimeout(reportTimer);
      for (const off of offs) off();
    };
  }, [selected, scopeKey]);

  // 第一次载入这个 session 的对话：滚到最新的那条。
  const end = useRef<HTMLDivElement>(null);
  const loaded = conv !== null;
  useEffect(() => {
    if (loaded) end.current?.scrollIntoView({ block: "end" });
  }, [loaded, selected]);

  function loadOlder() {
    const g = gen.current;
    if (conv?.hasMore && conv.messages.length > 0) {
      api.convList(selected, { before: conv.messages[0].id, limit: CONV_PAGE }).then((pg) => gen.current === g && setConv((c) => mergeConvPage(c, pg, true)), reportError);
    }
    if (scope && reports?.hasMore && reports.reports.length > 0) {
      api.inboxReports(scope, { before: reports.reports[0].id, limit: REPORT_PAGE }).then((pg) => gen.current === g && setReports((r) => mergeReportPage(r, pg, true)), reportError);
    }
  }

  function search(q: string) {
    const g = gen.current;
    const latest = searchSeq.current();
    if (!q.trim()) return setHits(null);
    api.convSearch(selected, q.trim()).then((h) => gen.current === g && latest() && setHits(h), reportError);
  }

  /** 发出去（Composer 调）。回包回来时已经切了 session：不出提示（发出去了照样清草稿，草稿是整个 tab 共用的）。 */
  async function send(text: string): Promise<SendResult> {
    const g = gen.current;
    const current = () => gen.current === g;
    try {
      // 排进开发 session 的信箱（BTL-248）：停着的马上原样输入，第 4 层从 transcript 记进对话；在忙、关着的说一句什么时候送到。
      // 排上了就清草稿，不管这期间切没切 session；被挡下时草稿留着。
      const r = await api.convSend(selected, text);
      if (r.ok) {
        const queued = current() ? queuedText(r.state, S) : null;
        return queued === null ? { clear: true } : { clear: true, notice: queued };
      }
      return current() ? { clear: false, notice: sendBlockText(r.reason, S) } : { clear: false };
    } catch (e) {
      // 主进程拒掉的（ShipherdError）在发送栏下面说一句；别的照常报到顶上的错误条。
      if (!(e instanceof ShipherdError)) reportError(e);
      return current() ? { clear: false, notice: S.conv.block.failed } : { clear: false };
    }
  }

  const toggleSplit = () => {
    setSplit(!split);
    saveConvSplit(splitPage, !split);
  };

  const now = Date.now();
  const ready = conv !== null && (scope === null || reports !== null);
  // 时间线只在对话或汇报变了才重拼（BTL-242）。
  const items = useMemo(
    () => (ready
      ? buildTimeline({
        messages: conv.messages, refreshMarks: conv.refreshMarks, convHasMore: conv.hasMore,
        reports: reports?.reports ?? [], reportsHasMore: reports?.hasMore ?? false,
      })
      : []),
    [ready, conv, reports],
  );
  const hasOlder = filter === "all" && (!!conv?.hasMore || !!reports?.hasMore);
  const filters: [ConvFilter, string][] = [["all", S.conv.filterAll], ["search", S.conv.filterSearch]];

  const body = (
    <div className="conv">
      {p.sessions.length > 1 && (
        <div className="conv-switch">
          {p.sessions.map((s) => (
            <button key={s.id} className={s.id === selected ? "active" : undefined} aria-pressed={s.id === selected} onClick={() => setSelected(s.id)}>{s.label}</button>
          ))}
        </div>
      )}
      <div className="tools">
        {filters.map(([f, label]) => (
          <button key={f} className={f === filter ? "active" : undefined} aria-pressed={f === filter} onClick={() => setFilter(f)}>{label}</button>
        ))}
        {p.renderTerminal && <button className="conv-side" onClick={toggleSplit}>{split ? S.conv.hideTerminal : S.conv.sideTerminal}</button>}
      </div>
      {filter === "search" ? (
        <>
          <form className="conv-search" onSubmit={(e) => { e.preventDefault(); search(query); }}>
            <input type="search" value={query} maxLength={CONV_QUERY_MAX} placeholder={S.conv.searchPlaceholder} onChange={(e) => setQuery(e.target.value)} />
          </form>
          <SearchHits hits={hits} />
        </>
      ) : (
        ready && <ConversationFeed items={items} hasOlder={hasOlder} onOlder={loadOlder} now={now} emptyText={scope ? S.lay.ctlEmpty : undefined} />
      )}
      <div ref={end} />
      {p.footer}
      <Composer resetKey={selected} send={send} />
    </div>
  );
  // 并排和不并排是同一棵树（BTL-242）：body 一直在同一个位置，切换时 Composer 不重建，没发出去的草稿和「发送中」都还在。
  const sideBySide = !!p.renderTerminal && split;
  return (
    <div className={sideBySide ? "conv-split" : "conv-shell"}>
      {sideBySide && <div className="conv-term">{p.renderTerminal!(selected)}</div>}
      {body}
    </div>
  );
}
