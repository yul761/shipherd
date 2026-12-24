// ticket 的验收条件和证据对照（BTL-318）：界面、流水线、轮到你、简报都从这里取同一份结果。
import { computeDod, type DodView } from "../../shared/dod";
import type { TicketPr } from "../db/ticket-prs-repo";
import type { DodRepo } from "./dod-repo";
import type { EvidenceRepo } from "./evidence-repo";

export interface DodServiceDeps {
  dod: DodRepo;
  evidence: EvidenceRepo;
  prs: { byTicket(key: string): Pick<TicketPr, "slug" | "headBranch" | "headSha" | "state">[] };
  now(): number;
  /** 条目改了：界面刷新、流水线重新判断。 */
  changed(ticketKey: string): void;
}

export interface DodEdit {
  add?: readonly string[];
  update?: readonly { id: number; text: string }[];
  remove?: readonly number[];
}

export class DodService {
  constructor(private readonly d: DodServiceDeps) {}

  view(ticketKey: string): DodView {
    const items = this.d.dod.list(ticketKey);
    if (items.length === 0) return { items: [], met: 0, total: 0 };
    const heads = this.d.prs.byTicket(ticketKey).flatMap((p) => (p.state !== "closed" && p.headBranch && p.headSha ? [{ repoSlug: p.slug, branch: p.headBranch, headSha: p.headSha }] : []));
    return computeDod(items, this.d.evidence.forTicket(ticketKey), heads);
  }

  /** 有条目缺证据时返回对照结果；没有条目或都齐了为 null（没有 DoD 的 ticket 行为不变）。 */
  missing(ticketKey: string): DodView | null {
    const v = this.view(ticketKey);
    return v.met < v.total ? v : null;
  }

  /** 有认不出的编号就什么都不改，返回那些编号。 */
  edit(ticketKey: string, e: DodEdit): { unknown: number[] } | null {
    const known = new Set(this.d.dod.list(ticketKey).map((i) => i.id));
    const unknown = [...(e.update ?? []).map((u) => u.id), ...(e.remove ?? [])].filter((id) => !known.has(id));
    if (unknown.length) return { unknown };
    const now = this.d.now();
    for (const u of e.update ?? []) this.d.dod.update(ticketKey, u.id, u.text, now);
    for (const id of e.remove ?? []) this.d.dod.remove(ticketKey, id, now);
    this.d.dod.add(ticketKey, e.add ?? [], now);
    this.d.changed(ticketKey);
    return null;
  }
}
