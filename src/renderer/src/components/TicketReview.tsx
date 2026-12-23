import type { PrAssessmentView, TicketAssessmentView } from "../../../shared/assess";
import { api } from "../api";
import { reportError } from "../errors";
import { assessmentTitle, riskPill } from "../review-view";
import { S } from "../strings";
import { useStateRefetch } from "./useStateRefetch";

const R = () => S.rv;

/** ticket 页「Review」标签（工作流 G）：每个 PR 的就绪、风险和提交过的证据。 */
export function TicketReview({ ticketKey }: { ticketKey: string }) {
  const view = useStateRefetch(`review-${ticketKey}`, () => api.prAssessment(ticketKey));
  return view === null ? null : <TicketReviewBody view={view} />;
}

/** TicketReview 的显示部分（只吃 props，测试直接渲染它）。 */
export function TicketReviewBody({ view }: { view: TicketAssessmentView }) {
  if (view.prs.length === 0) return <p className="empty" data-testid="ticket-review-empty">{R().none}</p>;
  return (
    <div className="ticket-review" data-testid="ticket-review">
      {view.prs.map((a) => <Assessment key={a.prId} a={a} />)}
    </div>
  );
}

function Assessment({ a }: { a: PrAssessmentView }) {
  return (
    <div className="review-pr" data-testid={`review-pr-${a.number}`}>
      <h4 className="policy-group">
        <a href={a.url} onClick={(e) => (e.preventDefault(), void api.prOpen(a.url).catch(reportError))}>{assessmentTitle(a)}</a>
        {a.draft && <span className="muted"> · {R().draft}</span>}
        {a.risk && <span className={`pill ${riskPill(a.risk.level)}`} data-testid="review-risk-badge"> {R().riskBadge(R().level[a.risk.level])}</span>}
        {a.readiness && <span className={a.readiness.ready ? "pill approved" : "pill pending"} data-testid="review-ready-badge"> {a.readiness.ready ? R().ready : R().notReady}</span>}
      </h4>
      <Readiness a={a} />
      <RiskBlock a={a} />
      <EvidenceBlock a={a} />
    </div>
  );
}

function Readiness({ a }: { a: PrAssessmentView }) {
  return (
    <>
      <h5>{R().readiness}</h5>
      {!a.readiness ? <p className="muted">{R().notAssessed}</p> : (
        <ul className="review-conditions" data-testid="review-conditions">
          {a.readiness.conditions.map((c) => (
            <li key={c.key} data-state={c.state}>
              {R().cond[c.key]}{R().colon}<span className={c.state === "fail" ? "error" : c.state === "pass" ? "" : "muted"}>{R().condState[c.state]}</span>
              {c.detail && <span className="muted"> · {c.detail}</span>}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function RiskBlock({ a }: { a: PrAssessmentView }) {
  return (
    <>
      <h5>{R().risk}</h5>
      {!a.risk ? <p className="muted">{R().notAssessed}</p> : (
        <ul data-testid="review-risk">
          {a.risk.reasons.map((r, i) => (
            <li key={`${r.rule}-${i}`}>
              {R().rule[r.rule]} · {R().level[r.level]}
              {r.files && r.files.length > 0 && <span className="muted"> · {r.files.slice(0, 5).join(", ")}{r.files.length > 5 ? " …" : ""}</span>}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

/** session 用 submit_evidence 交的东西；没交过就不占地方。结果是它自己报的。 */
function EvidenceBlock({ a }: { a: PrAssessmentView }) {
  if (a.evidence.length === 0) return null;
  return (
    <>
      <h5>{R().evidence}</h5>
      <table className="policy-table" data-testid="review-evidence">
        <tbody>
          {a.evidence.map((e) => (
            <tr key={e.id}>
              <td>{R().kind[e.kind]}</td>
              <td>{e.name}{e.command && <><br /><code className="muted">{e.command}</code></>}</td>
              <td>{e.claimed ? R().claimed[e.claimed] : e.summary}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}
