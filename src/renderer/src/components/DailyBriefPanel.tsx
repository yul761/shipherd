import { useCallback, useEffect, useState, type ReactNode } from "react";
import { BRIEF_FOLD, byEpic, type BriefAttention, type BriefDoing, type BriefDone, type BriefPr, type BriefUnattended, type DailyBrief, type DailyBriefView } from "../../../shared/daily-brief";
import type { TurnItem } from "../../../shared/turn";
import type { NowTarget } from "../../../shared/types";
import { api } from "../api";
import { reportError } from "../errors";
import { S } from "../strings";
import { shortTime } from "../time-text";
import { turnSentence } from "../turn-text";

/** 事件一来一串（session 在干活时更密）：最多这么久重读一次。 */
const THROTTLE_MS = 5000;

interface Actions {
  onOpen: (t: NowTarget) => void;
  onOpenPr: (url: string) => void;
}

/** 全局总控页上方的简报（BTL-319）。day 为 null 是今天（现算）。 */
export function DailyBriefPanel({ onOpen }: { onOpen: (t: NowTarget) => void }) {
  const [day, setDay] = useState<string | null>(null);
  const [view, setView] = useState<DailyBriefView | null>(null);
  const [round, setRound] = useState(0);
  const refresh = useCallback(() => setRound((n) => n + 1), []);
  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const load = () => api.dailyBrief(day ?? undefined).then((v) => live && setView(v), reportError);
    void load();
    const later = () => {
      timer ??= setTimeout(() => {
        timer = null;
        void load();
      }, THROTTLE_MS);
    };
    // 回答了提问、PR 变了是 data / views；撞额度、卡住看的是看板（turn:changed）。
    const offs = day === null ? [api.onStateChanged(later, ["data", "views"]), api.onTurnChanged(later)] : [];
    return () => {
      live = false;
      if (timer) clearTimeout(timer);
      for (const off of offs) off();
    };
  }, [day, round]);

  if (!view) return null;
  return (
    <DailyBriefCard view={view} day={day} onDay={setDay} onRefresh={refresh} onOpen={onOpen}
      onOpenPr={(url) => void api.prOpen(url).catch(reportError)} />
  );
}

export function DailyBriefCard(p: Actions & { view: DailyBriefView; day: string | null; onDay: (day: string | null) => void; onRefresh: () => void }) {
  const b = p.view.brief;
  const today = p.view.days[0];
  return (
    <section className="daily-brief" aria-label={S.brief.title}>
      <header>
        <h3>{p.day === null ? S.brief.title : S.brief.titleOf(p.day)}</h3>
        {b && <span className="muted">{S.brief.generated(shortTime(b.generatedAt), shortTime(b.since))}</span>}
        {p.view.days.length > 1 && (
          <select aria-label={S.brief.history} value={p.day ?? today} onChange={(e) => p.onDay(e.target.value === today ? null : e.target.value)}>
            {p.view.days.map((d, i) => <option key={d} value={d}>{i === 0 ? S.brief.today : d}</option>)}
          </select>
        )}
        {p.day === null && <button onClick={p.onRefresh}>{S.brief.refresh}</button>}
      </header>
      {b ? <Sections b={b} onOpen={p.onOpen} onOpenPr={p.onOpenPr} /> : <p className="muted">{S.brief.noSaved}</p>}
    </section>
  );
}

function Sections({ b, ...a }: Actions & { b: DailyBrief }) {
  if (b.attention.length + b.done.length + b.doing.length + b.unattended.length === 0) return <p className="brief-empty">{S.brief.nothing}</p>;
  return (
    <div className="brief-sections">
      <Section name="attention" title={S.brief.attention} count={b.attention.length} empty={S.brief.noAttention}>
        <Folded items={b.attention} render={(x, i) => <Attention key={i} x={x} {...a} />} />
      </Section>
      {b.done.length > 0 && (
        <Section name="done" title={S.brief.done} count={b.done.length}>
          <Grouped items={b.done} render={(x, i) => <Done key={i} x={x} {...a} />} />
        </Section>
      )}
      {b.doing.length > 0 && (
        <Section name="doing" title={S.brief.doing} count={b.doing.length}>
          <Grouped items={b.doing} render={(x, i) => <Doing key={i} x={x} {...a} />} />
        </Section>
      )}
      {b.unattended.length > 0 && (
        <Section name="unattended" title={S.brief.unattended} count={b.unattended.length}>
          <Folded items={b.unattended} render={(x, i) => <Unattended key={i} x={x} {...a} />} />
        </Section>
      )}
    </div>
  );
}

function Section(p: { name: string; title: string; count: number; empty?: string; children: ReactNode }) {
  return (
    <div className={`brief-section brief-${p.name}`}>
      <h4>{p.title}{p.count > 0 && <span className="muted"> {p.count}</span>}</h4>
      {p.count === 0 ? <p className="muted">{p.empty}</p> : p.children}
    </div>
  );
}

function Folded<T>({ items, render }: { items: T[]; render: (x: T, i: number) => ReactNode }) {
  const [all, setAll] = useState(false);
  const rest = items.length - BRIEF_FOLD;
  return (
    <>
      <ul>{(all ? items : items.slice(0, BRIEF_FOLD)).map(render)}</ul>
      {rest > 0 && <button className="link brief-more" aria-expanded={all} onClick={() => setAll(!all)}>{all ? S.brief.less : S.brief.more(rest)}</button>}
    </>
  );
}

/** 按 epic 分组，每组自己折叠。 */
function Grouped<T extends { featureId: number | null; epic: string | null }>({ items, render }: { items: T[]; render: (x: T, i: number) => ReactNode }) {
  return (
    <>
      {byEpic(items).map((g) => (
        <div key={g.featureId ?? "none"} className="brief-epic">
          <h5>{g.epic ?? S.brief.noEpic}</h5>
          <Folded items={g.items} render={render} />
        </div>
      ))}
    </>
  );
}

/** 一行的开头：ticket 号（或 PR、epic）和标题，能点就是按钮。 */
function Who({ x, pr, onOpen }: { x: { ticketKey: string | null; title: string | null; epic: string | null; target: NowTarget | null }; pr?: BriefPr | null; onOpen: Actions["onOpen"] }) {
  const name = x.ticketKey ?? (pr ? `${pr.repo}#${pr.number}` : x.epic ?? S.shipherdTitle);
  const title = x.title ?? pr?.title ?? null;
  const target = x.target;
  return (
    <>
      {target ? <button className="link brief-who" onClick={() => onOpen(target)}>{name}</button> : <b className="brief-who">{name}</b>}
      {title && <span className="brief-title">{title}</span>}
    </>
  );
}

function PrLink({ pr, onOpenPr }: { pr: BriefPr; onOpenPr: Actions["onOpenPr"] }) {
  return <button className="link" title={pr.title} onClick={() => onOpenPr(pr.url)}>{`#${pr.number}`}</button>;
}

const sentence = (turn: BriefAttention["turn"]) => turnSentence(turn, {} as TurnItem, S);

function Attention({ x, onOpen, onOpenPr }: Actions & { x: BriefAttention }) {
  return (
    <li>
      <Who x={x} pr={x.pr} onOpen={onOpen} />
      <span>{sentence(x.turn)}</span>
      {x.pr && <PrLink pr={x.pr} onOpenPr={onOpenPr} />}
      {x.ci && <span className="muted">{S.brief.ci[x.ci]}</span>}
      {x.evidence !== null && (
        <span className="muted">
          {typeof x.evidence !== "number" ? S.dod.count(x.evidence.met, x.evidence.total) : x.evidence > 0 ? S.brief.evidence(x.evidence) : S.brief.noEvidence}
        </span>
      )}
    </li>
  );
}

function Done({ x, onOpen, onOpenPr }: Actions & { x: BriefDone }) {
  return (
    <li>
      <Who x={{ ...x, title: null }} onOpen={onOpen} />
      <span>{S.brief.how[x.how](x.what)}</span>
      {x.prs.map((pr) => <PrLink key={pr.url} pr={pr} onOpenPr={onOpenPr} />)}
    </li>
  );
}

function Doing({ x, onOpen, onOpenPr }: Actions & { x: BriefDoing }) {
  return (
    <li>
      <Who x={x} pr={x.pr} onOpen={onOpen} />
      <span>{sentence(x.turn)}</span>
      {x.step && <span className="muted">{S.brief.step(S.workflow.steps[x.step], x.stepsDone ?? 0, x.stepsTotal ?? 0)}</span>}
      {x.pr && <PrLink pr={x.pr} onOpenPr={onOpenPr} />}
      {x.slow && <span className="brief-slow">{S.brief.slow(shortTime(x.since))}</span>}
    </li>
  );
}

function Unattended({ x, onOpen }: Actions & { x: BriefUnattended }) {
  return (
    <li>
      <Who x={x} onOpen={onOpen} />
      <span className="muted">{S.brief.why[x.why]}{x.since !== null && ` · ${S.brief.sinceAt(shortTime(x.since))}`}</span>
    </li>
  );
}
