import type { ExternalActionEntry } from "../../../shared/external";
import { api, mobileUi } from "../api";
import { auditIsEmpty } from "../shipherd-self-view";
import { S } from "../strings";
import { useStateRefetch } from "./useStateRefetch";
import { fullTimeSec } from "../time-text";

const formatTime = (ms: number) => fullTimeSec(ms);

/** 审计页：只有 Shipherd 替你做过的对外动作（BTL-243 起 Shipherd 不再调用任何模型，没有模型调用的记录了）。 */
export function AuditPage() {
  const external = useStateRefetch("externalAudit", () => api.externalAudit());
  const showMobile = mobileUi();
  const mobile = useStateRefetch("mobileAudit", () => (showMobile ? api.mobileAudit() : Promise.resolve([])));
  return <AuditBody external={external} mobile={mobile} showMobile={showMobile} />;
}

export function AuditBody({ external, mobile, showMobile }: { external: ExternalActionEntry[] | null; mobile: ExternalActionEntry[] | null; showMobile: boolean }) {
  // 手机端的内部开关关着时（BTL-307），以前留下的手机桥记录也不显示、不算数。
  const phone = showMobile ? mobile : [];
  return (
    <div className="page">
      <h2>{S.audit}</h2>
      <p className="muted">{S.lay.auditLede}</p>
      {external !== null && phone !== null && auditIsEmpty(external.length + phone.length) && <AuditEmptyNote />}
      <ExternalAudit entries={external} />
      {/* 手机桥单独一栏（BTL-302 审查 3）：不和对外动作抢前 200 行；没有记录时不显示。 */}
      {phone !== null && phone.length > 0 && <MobileAudit entries={phone} />}
    </div>
  );
}

/** 手机桥往中转发的记录（BTL-302）：新的在前，最多 200 条。 */
export function MobileAudit({ entries }: { entries: ExternalActionEntry[] }) {
  return (
    <section className="external-audit-section" data-testid="mobile-audit">
      <h3>{S.mobile.auditKind}</h3>
      <p className="muted">{S.mobile.auditNote}</p>
      <ExternalAuditList entries={entries} />
    </section>
  );
}

/** 一条记录都没有时的说明：Shipherd 默认不对外做事，所以空是正常的。 */
export function AuditEmptyNote() {
  return <p className="muted" data-testid="audit-empty-note">{S.lay.auditEmpty}</p>;
}

/** 对外动作的记录（契约 4.8，ws-b）：做了、失败、开关关着跳过的都在这里。新的在前，最多 200 条。 */
export function ExternalAuditList({ entries }: { entries: ExternalActionEntry[] }) {
  if (entries.length === 0) return <p className="muted">{S.externalAuditNone}</p>;
  const c = S.externalCols;
  return (
    <table className="ticket-table external-audit">
      <thead>
        <tr><th>{c.time}</th><th>{c.kind}</th><th>{c.where}</th><th>{c.target}</th><th>{c.summary}</th><th>{c.outcome}</th></tr>
      </thead>
      <tbody>
        {entries.map((e) => (
          <tr key={e.id} className={`outcome-${e.outcome}`}>
            <td>{formatTime(e.ts)}</td>
            <td>{e.kind === "update_check" ? S.update.auditKind : e.kind === "mobile_bridge" ? S.mobile.auditKind : S.externalActions[e.kind].label}</td>
            <td>{[e.repoSlug, e.ticketKey].filter(Boolean).join(" · ") || "—"}</td>
            <td>{e.target ?? "—"}</td>
            <td>
              {e.summary}
              {e.payload && (
                <details>
                  <summary className="muted">{c.payload}</summary>
                  <pre className="raw">{e.payload}</pre>
                </details>
              )}
            </td>
            <td className={e.outcome === "failed" ? "error" : undefined}>{e.error ? S.labelled(S.externalOutcome[e.outcome], e.error) : S.externalOutcome[e.outcome]}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function ExternalAudit({ entries }: { entries: ExternalActionEntry[] | null }) {
  return (
    <section className="external-audit-section" data-testid="external-audit">
      <h3>{S.externalAuditHeading}</h3>
      {entries !== null && <ExternalAuditList entries={entries} />}
    </section>
  );
}
