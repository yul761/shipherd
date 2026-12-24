// 首页「轮到你」：标题和一句概况、要你动手的卡片、新建和两个入口、全部工作的表、
// 折起来的「进行中」「替你做的选择」和「更多」（运行情况、栈、待 review）。状态都来自第 1 层的 turn:board，这里只排版。
import { useState, type ReactNode } from "react";
import type { NowView } from "../../../shared/types";
import type { Route } from "../App";
import { capCards, cardKey, homeLede, homeTitle, runningRows, youCards, type NameCtx } from "../home-view";
import { S } from "../strings";
import { AutoChoices } from "./AutoChoices";
import { HomeMore, GroupToggle, SetupSkipped } from "./HomeMore";
import { useNow } from "./TicketActivity";
import { RunRow } from "./ScopeParts";
import { TurnCard, type TurnCardProps } from "./TurnCard";
import type { TurnBoardState } from "./useTurnBoard";
import { useCollapsed } from "./useCollapsed";
import { useKeepSame } from "./useKeepSame";
import { useStateRefetch } from "./useStateRefetch";
import { ReviewQueue } from "./ReviewQueue";
import { ManagedStacks } from "./StacksPanel";
import { WorkTable, type WorkTableProps } from "./WorkTable";
import type { TurnBoard } from "../../../shared/turn";
import { api } from "../api";

export interface HomeBodyProps {
  board: TurnBoard | null;
  features: WorkTableProps["features"];
  tickets: WorkTableProps["tickets"];
  unclaimedCount: number;
  /** 「显示 Shipherd 之外开的 session」开着才有「未认领 session」入口（BTL-244，默认关）。 */
  showUnclaimed?: boolean;
  /** 有归档过的东西：首次使用首页上也要给「已归档」入口。 */
  hasArchived?: boolean;
  /** 从栈提醒跳来：「更多」展开并滚到栈那一块。 */
  focusMore?: "stacks";
  onNewTicket: () => void;
  onNewFeature: () => void;
  /** 最近一次拉取的错误；board 非空时表示「旧数据」。 */
  error: string | null;
  /** 一件工作都没有：整页只放 firstRun。 */
  noWork: boolean;
  firstRun: ReactNode;
  ctx: NameCtx;
  now: number;
  /** 给「运行情况」里的旧块；还没取到时为 null。 */
  nowView: NowView | null;
  liveTickets: Set<string>;
  onRetry: () => void;
  onFix: TurnCardProps["onFix"];
  onOpen: TurnCardProps["onOpen"];
  onGo: (r: Route) => void;
  onOpenTicket: (key: string) => void;
  onChanged: () => void;
  onResumeSetup: () => void;
}

export function HomeBody(p: HomeBodyProps) {
  const setup = <SetupSkipped onResumeSetup={p.onResumeSetup} />;
  if (p.noWork) {
    return (
      <div className="page home-page">
        {setup}
        {p.firstRun}
        {(p.hasArchived || p.showUnclaimed) && <div className="actions home-actions"><Entries {...p} /></div>}
      </div>
    );
  }
  const b = p.board;
  const cards = b ? youCards(b.items) : [];
  return (
    <div className="page home-page">
      {setup}
      {b ? (
        <>
          <header className="home-top">
            <h2>{homeTitle(cards.length, S)}</h2>
            <p className="muted">{homeLede(b.counts, S)}</p>
          </header>
          {p.error && (
            <p className="home-stale muted" role="status">
              {S.hm.boardStale} <button className="link" onClick={p.onRetry}>{S.hm.retry}</button>
            </p>
          )}
          <Cards cards={cards} {...p} />
        </>
      ) : p.error ? <BoardFailed onRetry={p.onRetry} /> : <p className="muted">{S.loading}</p>}
      <div className="actions home-actions">
        <button onClick={p.onNewTicket}>+ {S.newTicket}</button>
        <button onClick={p.onNewFeature}>+ {S.newFeature}</button>
        <span className="spacer" />
        <Entries {...p} />
      </div>
      <WorkTable board={b} features={p.features} tickets={p.tickets} onGo={p.onGo} onOpenTicket={p.onOpenTicket} />
      {b && <Running board={b} now={p.now} onOpenTicket={p.onOpenTicket} />}
      <AutoChoices />
      <More {...p} />
    </div>
  );
}

/** 「已归档」「未认领 session」两个入口。 */
function Entries(p: HomeBodyProps) {
  return (
    <>
      <button onClick={() => p.onGo({ page: "archived" })}>{S.archived}</button>
      {p.showUnclaimed && <button onClick={() => p.onGo({ page: "unclaimed" })}>{S.hm.all.unclaimedBtn(p.unclaimedCount)}</button>}
    </>
  );
}

const anyArchived = () => Promise.all([api.archivedTickets(), api.archivedFeatures()]).then(([t, f]) => t.length + f.length > 0);

/** App 用的：多一个每分钟走一次的 now，和两个入口要不要出。 */
export function HomePage({ state, ...p }: Omit<HomeBodyProps, "now" | "board" | "error" | "onRetry" | "showUnclaimed" | "hasArchived"> & { state: TurnBoardState }) {
  const now = useNow();
  // 入口跟着设置走：改了设置会发 stateChanged，这里跟着重取。
  const settings = useStateRefetch("settings:home", api.settings);
  // 归档列表只有首次使用首页要看（别的时候入口一直在）。
  const hasArchived = useStateRefetch(`home-archived:${p.noWork}`, p.noWork ? anyArchived : () => Promise.resolve(false));
  return (
    <HomeBody {...p} now={now} board={state.board} error={state.error} onRetry={state.reload}
      showUnclaimed={settings?.showOutsideSessions === "1"} hasArchived={hasArchived === true} />
  );
}

function BoardFailed({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="home-failed" role="alert">
      <p>{S.hm.boardFailed}</p>
      <button onClick={onRetry}>{S.hm.retry}</button>
    </div>
  );
}

function Cards({ cards, ctx, now, onFix, onOpen, onGo, onChanged }: { cards: ReturnType<typeof youCards> } & HomeBodyProps) {
  const [expanded, setExpanded] = useState(false);
  const { shown, hidden } = capCards(cards, expanded);
  if (cards.length === 0) return null;
  return (
    <section className="home-cards">
      {shown.map((item) => (
        <TurnCard key={cardKey(item)}
          item={item} ctx={ctx} now={now} onFix={onFix} onOpen={onOpen} onGo={onGo} onChanged={onChanged} />
      ))}
      {hidden > 0 && <button className="link" onClick={() => setExpanded(true)}>{S.hm.showAll(cards.length)}</button>}
    </section>
  );
}

function Running({ board, now, onOpenTicket }: { board: TurnBoard; now: number; onOpenTicket: (key: string) => void }) {
  // 这个记号在存储里的意思是「展开了」，默认收起。
  const [open, toggle] = useCollapsed("home:running");
  // 每次重算出新的行对象：内容没变就留旧的，memo 的 RunRow 才命中。
  const rows = useKeepSame(runningRows(board.items, S, now));
  return (
    <section className="home-running">
      <h3><GroupToggle open={open} onToggle={toggle}>{S.hm.running(rows.length)}</GroupToggle></h3>
      {open && rows.map((r) => (
        <RunRow key={r.key} row={r} onOpenTicket={onOpenTicket} />
      ))}
    </section>
  );
}

/** 「更多」：运行情况、Shipherd 管的栈、待 review。默认收起；从栈提醒跳来时展开。 */
function More({ nowView, onOpen, onOpenTicket, liveTickets, onGo, focusMore }: HomeBodyProps) {
  // 这个记号在存储里的意思是「展开了」。
  const [stored, toggle] = useCollapsed("home:more");
  const [forced, setForced] = useState(focusMore !== undefined);
  const open = forced || stored;
  const onToggle = () => {
    if (!forced) return toggle();
    setForced(false);
    if (stored) toggle();
  };
  return (
    <section className="home-more-fold">
      <h3><GroupToggle open={open} onToggle={onToggle}>{S.hm.moreHeading}</GroupToggle></h3>
      {open && (
        <>
          {nowView ? <HomeMore view={nowView} onOpen={onOpen} onOpenTicket={onOpenTicket} liveTickets={liveTickets} onGo={onGo} /> : <p className="muted">{S.loading}</p>}
          <ManagedStacks filter={{ featureId: null }} onOpenTicket={onOpenTicket} focus={focusMore === "stacks"} />
          <ReviewQueue onOpenTicket={onOpenTicket} />
        </>
      )}
    </section>
  );
}
