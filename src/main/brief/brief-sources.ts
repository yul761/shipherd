// 把仓库里的数据换成简报的输入（BTL-319）。
import { effectiveStatus, FINISHED_STATUSES, type Session, type Ticket } from "../../shared/types";
import type { InboxItem } from "../db/inbox-repo";
import type { TicketPr } from "../db/ticket-prs-repo";
import type { DailyBriefDeps } from "./brief-service";

export interface BriefSourceDeps {
  /** 所有 ticket，含归档的。 */
  tickets(): Ticket[];
  features(): { id: number; name: string }[];
  /** 开着终端或休眠着的 Shipherd session 的 head。 */
  liveHeads(): Session[];
  sessionsByTicket(keys: string[]): Map<string, Session[]>;
  decisions(): InboxItem[];
  headId(sessionId: string): string;
  prs(): TicketPr[];
  evidence(prId: number, slug: string, branch: string | null): number;
  /** 验收条件逐条对照的结果（BTL-318）；total 为 0 是没写条件。 */
  dod(ticketKey: string): { met: number; total: number };
  workflow: DailyBriefDeps["workflow"];
}

export function briefSources(d: BriefSourceDeps): Pick<DailyBriefDeps, "features" | "tickets" | "asks" | "merged" | "sessions" | "prLookup" | "workflow"> {
  const title = (p: TicketPr) => p.title ?? `#${p.number}`;
  return {
    features: () => d.features().map((f) => ({ id: f.id, name: f.name })),
    tickets: () => {
      const all = d.tickets();
      const bySession = d.sessionsByTicket(all.map((t) => t.key));
      const withPr = new Set(d.prs().map((p) => p.ticketKey));
      const live = new Set(d.liveHeads().map((s) => s.ticketKey));
      return all.map((t) => ({
        key: t.key,
        title: t.title,
        featureId: t.featureId,
        finished: FINISHED_STATUSES.includes(effectiveStatus(t)),
        archived: t.archivedAt !== null,
        closure: t.closure ?? null,
        started: (bySession.get(t.key)?.length ?? 0) > 0 || withPr.has(t.key),
        hasSession: live.has(t.key),
      }));
    },
    asks: () => {
      const tickets = new Map(d.tickets().map((t) => [t.key, t]));
      return d.decisions().filter((x) => x.answer === null).map((x) => ({
        askId: x.id,
        sessionId: d.headId(x.sessionId),
        ticketKey: x.ticketKey,
        featureId: x.featureId ?? (x.ticketKey !== null ? tickets.get(x.ticketKey)?.featureId ?? null : null),
        question: x.text,
        options: x.options ?? [],
        at: x.createdAt,
      }));
    },
    merged: (since) => d.prs().flatMap((p) =>
      p.state === "merged" && p.mergedAt !== null && p.mergedAt >= since
        ? [{ ticketKey: p.ticketKey, repo: p.slug, number: p.number, title: title(p), url: p.url, mergedAt: p.mergedAt }]
        : []),
    // 总控（全局和 epic 的）闲着是常态，不算没人管。
    sessions: () => d.liveHeads().filter((s) => !s.shipherd && !s.coordinator).map((s) => ({
      sessionId: s.id, ticketKey: s.ticketKey, featureId: s.featureId ?? null, title: null, lastActivityAt: s.lastActivityAt ?? s.createdAt,
    })),
    prLookup: () => {
      const byUrl = new Map(d.prs().map((p) => [p.url.toLowerCase(), p]));
      return (url) => {
        const p = byUrl.get(url.toLowerCase());
        if (!p) return null;
        const { met, total } = d.dod(p.ticketKey);
        return { ci: p.ci, evidence: total > 0 ? { met, total } : d.evidence(p.id, p.slug, p.headBranch) };
      };
    },
    workflow: d.workflow,
  };
}
