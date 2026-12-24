// ticket 的验收条件和证据对照（BTL-318）：界面、流水线、轮到你、简报都从这里取同一份结果。
import type { DodEdit } from "../../shared/dod";
import { computeDod, type DodView } from "../../shared/dod";
import { prGivenUp, type TicketPr } from "../db/ticket-prs-repo";
import type { DodRepo } from "./dod-repo";
import type { EvidenceRepo } from "./evidence-repo";

export interface DodServiceDeps {
  dod: DodRepo;
  evidence: EvidenceRepo;
  prs: { byTicket(key: string): Pick<TicketPr, "slug" | "headBranch" | "headSha" | "state" | "readGoneAt" | "readRetryAt" | "shipherdClosedAt">[] };
  now(): number;
  /** 条目改了：界面刷新、流水线重新判断。 */
  changed(ticketKey: string): void;
}

export class DodService {
  constructor(private readonly d: DodServiceDeps) {}

  view(ticketKey: string): DodView {
    const items = this.d.dod.list(ticketKey);
    if (items.length === 0) return { items: [], met: 0, total: 0 };
    const all = this.d.prs.byTicket(ticketKey);
    const sure = new Set(all.filter((p) => p.state !== "closed" && !prGivenUp(p)).map((p) => p.slug.toLowerCase()));
    const prs = all.filter((p) => {
      // Shipherd 自己关掉的 draft（栈的一层退回普通分支）不是有人放弃了：当作还没有 PR。
      if (p.state === "closed") return (p.shipherdClosedAt ?? null) === null;
      // GitHub 说不存在、也从没读到过的 PR（关联错了的链接）不算这个仓库的 PR。
      if (p.headSha === null && (p.readGoneAt ?? null) !== null) return false;
      // 放弃读了的 PR，「开着」不再当真：同仓库有别的 PR 时让给它；只有它一个时还是对照它。
      return p.state !== "open" || !prGivenUp(p) || !sure.has(p.slug.toLowerCase());
    });
    return computeDod(items, this.d.evidence.forTicket(ticketKey), prs.map((p) => ({ repoSlug: p.slug, branch: p.headBranch, headSha: p.headSha, state: p.state })));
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
