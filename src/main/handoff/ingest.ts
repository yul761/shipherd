import type { Handoff, Pr } from "../../shared/handoff";
import type { HandoffTrigger, TicketStatus } from "../../shared/types";
import { rememberMergedPrs, splitOwnAndRemembered } from "../../shared/pr-memory";
import { withTransaction, type Db } from "../db/database";
import type { HandoffsRepo } from "../db/handoffs-repo";
import type { TicketsRepo } from "../db/tickets-repo";
import { deriveStatus } from "./status";

export interface IngestDeps {
  db: Db;
  tickets: TicketsRepo;
  handoffs: HandoffsRepo;
  now: () => number;
  /** 存下来的 PR 列表链接到 ticket_prs。在事务里调用：抛错会让这条 handoff 一起回滚。 */
  linkPrs?: (ticketKey: string, prs: Pr[]) => void;
  /** ticket_prs 里这个 ticket 是否有链接的 PR 还开着。 */
  linkedOpen?: (ticketKey: string) => boolean;
  /** 这个 ticket 链接的、Shipherd 放弃读了的 PR（prUrlKey 形式）。 */
  givenUpPrs?: (ticketKey: string) => ReadonlySet<string>;
  /** Shipherd 自己关掉的 PR（prUrlKey 形式，栈退回普通分支时关掉的 draft）：不算「关了没合」（BTL-270）。 */
  shipherdClosedPrs?: (ticketKey: string) => ReadonlySet<string>;
  /** 这个 PR 链接不在 ticket 的任何一个仓库里（Shipherd 不跟踪它，状态不看它）。 */
  foreignPr?: (ticketKey: string, url: string) => boolean;
}

export interface IngestInput {
  ticketKey: string;
  sessionId: string | null;
  trigger: HandoffTrigger;
  /** 校验通过的 handoff；null 表示 degraded。 */
  payload: Handoff | null;
  rawText: string | null;
  sourceRef?: string | null;
}

export type IngestResult =
  | { stored: true; handoffId: number; degraded: boolean; status: TicketStatus | null }
  | { stored: false; reason: "no_ticket" | "duplicate" | "no_block" };

type StatusDeps = Pick<IngestDeps, "tickets" | "handoffs" | "now" | "linkedOpen" | "givenUpPrs" | "shipherdClosedPrs" | "foreignPr">;

const foreignOf = (d: StatusDeps, ticketKey: string): ((url: string) => boolean) | undefined =>
  d.foreignPr ? (url) => d.foreignPr?.(ticketKey, url) ?? false : undefined;

/** 写入一条 handoff（只追加），重新推导 ticket 状态。全部在一个事务里。 */
export function ingestHandoff(d: IngestDeps, input: IngestInput): IngestResult {
  if (!d.tickets.get(input.ticketKey)) return { stored: false, reason: "no_ticket" };
  const now = d.now();
  const given = input.payload;
  const reported = given?.prs ?? [];
  return withTransaction(d.db, (): IngestResult => {
    // ticket 以 Shipherd 的记录为准，模型写错了也不影响归属。以前合并过的 PR 记着（模型这次没提、或者报错了状态）。
    const stored = given ? rememberMergedPrs(given.prs, [d.handoffs.knownPrs(input.ticketKey)]) : [];
    const payload = given ? { ...given, ticket: input.ticketKey, prs: stored } : null;
    const id = d.handoffs.insert({
      ticketKey: input.ticketKey, sessionId: input.sessionId, trigger: input.trigger, createdAt: now,
      payload, rawText: input.rawText, sourceRef: input.sourceRef ?? null,
    });
    if (id === null) return { stored: false, reason: "duplicate" };
    if (!payload) return { stored: true, handoffId: id, degraded: true, status: null };
    d.linkPrs?.(input.ticketKey, payload.prs);

    // 状态按模型自己报的 PR 算；记着的和链接的只能让它保持 in_review。
    const { own, remembered } = splitOwnAndRemembered(reported, stored);
    const status = deriveStatus({ ...payload, prs: own }, {
      remembered, linkedOpen: d.linkedOpen?.(input.ticketKey) ?? false, givenUp: d.givenUpPrs?.(input.ticketKey), shipherdClosed: d.shipherdClosedPrs?.(input.ticketKey), foreign: foreignOf(d, input.ticketKey),
    });
    d.tickets.setStatus(input.ticketKey, status, now);
    return { stored: true, handoffId: id, degraded: false, status };
  });
}

/**
 * 关掉的 ticket 重开以后重新推导。没有完整 handoff 时不动。已经是 done 的还是 done；
 * 否则 handoff 里的 PR 都当“记着的”，只用来看有没有开着的，不会把 active 变成 done。
 */
export function rederiveTicketStatus(d: StatusDeps, ticketKey: string): TicketStatus | null {
  const latest = d.handoffs.latestValid(ticketKey);
  if (!latest?.payload) return null;
  const status =
    d.tickets.get(ticketKey)?.status === "done"
      ? "done"
      : deriveStatus({ ...latest.payload, prs: [] }, {
          remembered: latest.payload.prs, linkedOpen: d.linkedOpen?.(ticketKey) ?? false, givenUp: d.givenUpPrs?.(ticketKey), shipherdClosed: d.shipherdClosedPrs?.(ticketKey), foreign: foreignOf(d, ticketKey),
        });
  d.tickets.setStatus(ticketKey, status, d.now());
  return status;
}
