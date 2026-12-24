// 首页上全部工作的那张表：名字、谁该动、现在怎么样、进度。
// 状态全部来自 turn:board 的 scopes，这里只排序和显示；没有统计的行写「—」。
import { memo } from "react";
import type { ScopeTurnRow, Turn, TurnBoard } from "../../../shared/turn";
import type { FeatureView, TicketView } from "../../../shared/types";
import type { Route } from "../App";
import { barSegments, scopeLine, scopeRoute, scopeWho, ticketNowText, ticketWhoTurn } from "../home-view";
import { S } from "../strings";
import { WhoTag } from "./ScopeParts";

export interface WorkTableProps {
  board: TurnBoard | null;
  /** 只用到名字（BTL-277：传名字的投影，session 的活动变了这页不跟着重画）。 */
  features: Pick<FeatureView, "id" | "name">[];
  /** 单独的 ticket（不在任何 feature 里）。 */
  tickets: Pick<TicketView, "key" | "title">[];
  onGo: (r: Route) => void;
  onOpenTicket: (key: string) => void;
}

/** title：ticket 的标题（name 是 key 加标题，用来排序和 title 提示）；feature 为 null。 */
interface Row { kind: ScopeTurnRow["kind"]; id: number | string; name: string; title: string | null; scope: ScopeTurnRow | null }

const DASH = "—";

function rowsOf(p: WorkTableProps): Row[] {
  const scopes = new Map((p.board?.scopes ?? []).map((s) => [`${s.kind}:${s.id}`, s]));
  const row = (kind: Row["kind"], id: number | string, name: string, title: string | null = null): Row => ({ kind, id, name, title, scope: scopes.get(`${kind}:${id}`) ?? null });
  const rows = [
    ...p.features.map((f) => row("feature", f.id, f.name)),
    ...p.tickets.map((t) => row("ticket", t.key, t.title ? `${t.key} ${t.title}` : t.key, t.title || null)),
  ];
  // 轮到你多的在前，再按名字。
  return rows.sort((a, b) => (b.scope?.youCount ?? 0) - (a.scope?.youCount ?? 0) || a.name.localeCompare(b.name));
}

export function WorkTable(p: WorkTableProps) {
  const rows = rowsOf(p);
  const items = p.board?.items ?? [];
  return (
    <section className="home-work">
      <h3>{S.allWork}</h3>
      {rows.length === 0 ? <p className="muted">{S.hm.all.empty}</p> : (
        <table className="all-work-table">
          <thead>
            <tr><th>{S.hm.all.colName}</th><th>{S.hm.all.colWho}</th><th>{S.hm.all.colNow}</th><th>{S.hm.all.colProgress}</th></tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <WorkRow
                key={`${r.kind}:${r.id}`} kind={r.kind} id={r.id} name={r.name} title={r.title} scope={r.scope}
                // 单独的 ticket 写它自己的状态（ticketNowText）；feature 写合了几个、最慢的是谁。
                nowText={r.kind === "ticket" ? ticketNowText(items, r.scope, String(r.id), S) : r.scope ? scopeLine(r.scope, S) : DASH}
                // 谁该动：单独的 ticket 按它自己的轮次（同「进行中」、范围页的表格）；feature 按汇总行。
                turn={r.kind === "ticket" ? ticketWhoTurn(items, r.scope, String(r.id)) : null}
                onGo={p.onGo} onOpenTicket={p.onOpenTicket}
              />
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

interface WorkRowProps extends Row {
  nowText: string;
  turn: Turn | null;
  onGo: (r: Route) => void;
  onOpenTicket: (key: string) => void;
}

/** memo（BTL-277）：board 按结构留旧引用，别的行变了这一行不重画。 */
const WorkRow = memo(function WorkRow({ kind, id, name, title, scope: s, nowText, turn, onGo, onOpenTicket }: WorkRowProps) {
  const who = kind === "feature" && s ? scopeWho(s, S) : null;
  const bar = s ? barSegments(s.bar, s.total) : [];
  const open = () => (kind === "ticket" ? onOpenTicket(String(id)) : onGo(scopeRoute({ kind, id } as ScopeTurnRow)));
  return (
    <tr data-testid={`all-work-row-${kind}-${id}`}>
      <td className="name"><button className="row-name" title={name} aria-label={name} onClick={open}>
        {kind === "ticket" ? <><span className="key">{id}</span>{title && <span className="title">{title}</span>}</> : <span className="title">{name}</span>}
      </button></td>
      <td>{turn ? <WhoTag turn={turn} /> : who ? <span className={`turn-tag turn-${who.tone ?? "idle"}`}>{who.text}</span> : DASH}</td>
      <td>{nowText}</td>
      <td>
        {bar.length > 0 ? (
          <div className="turn-bar">{bar.map((b) => <i key={b.tone} className={`turn-${b.tone}`} style={{ width: `${b.pct}%` }} />)}</div>
        ) : DASH}
      </td>
    </tr>
  );
});
