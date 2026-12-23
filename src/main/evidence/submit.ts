import { parseSubmitEvidence, type ReviewTarget } from "../../shared/evidence";
import type { Lang } from "../../shared/i18n";
import { MAIN_STRINGS } from "../strings";
import type { EvidenceRepo, NewEvidence } from "./evidence-repo";

export interface SubmitEvidenceDeps {
  repo: EvidenceRepo;
  /** session 的 worktree、ticket、仓库 slug；不认识为 null。 */
  place(sessionId: string): { cwd: string; ticketKey: string | null; slug: string | null } | null;
  git(cwd: string, args: string[]): Promise<string>;
  openPrFor(ticketKey: string | null, target: ReviewTarget): { id: number } | null;
  lang(): Lang;
  changed(): void;
  now(): number;
  log(msg: string, err?: unknown): void;
}

/** MCP submit_evidence：证据对着 worktree 当前的提交记下来（有没提交的改动就不收）。 */
export async function submitEvidence(d: SubmitEvidenceDeps, sessionId: string, raw: unknown): Promise<{ ok: boolean; message: string }> {
  const m = MAIN_STRINGS[d.lang()].evidence;
  const args = parseSubmitEvidence(raw);
  if (!args) return { ok: false, message: m.bad };
  const place = d.place(sessionId);
  if (!place?.slug) return { ok: false, message: m.unknown };
  let head: string;
  let branch: string;
  try {
    head = (await d.git(place.cwd, ["rev-parse", "HEAD"])).trim();
    branch = (await d.git(place.cwd, ["rev-parse", "--abbrev-ref", "HEAD"])).trim();
    if ((await d.git(place.cwd, ["status", "--porcelain", "--untracked-files=no"])).trim()) return { ok: false, message: m.dirty };
  } catch (e) {
    d.log(`submit_evidence ${sessionId}: git failed`, e);
    return { ok: false, message: m.noGit };
  }
  if (!/^[0-9a-f]{40,64}$/.test(head) || !branch || branch === "HEAD") return { ok: false, message: m.noGit };
  const target: ReviewTarget = { repoSlug: place.slug, branch, headSha: head };
  const base = { prId: d.openPrFor(place.ticketKey, target)?.id ?? null, ticketKey: place.ticketKey, sessionId, target, createdAt: d.now() };
  const rows: NewEvidence[] = [
    ...args.checks.map((c) => ({ ...base, kind: "check" as const, category: c.category, name: c.name, command: c.command || null, claimed: c.result, summary: c.output })),
    ...args.acceptance.map((a) => ({ ...base, kind: "acceptance" as const, category: null, name: a.criterion, command: null, claimed: null, summary: a.how })),
    ...(args.ui ?? []).map((u) => ({ ...base, kind: "ui" as const, category: null, name: u.path, command: null, claimed: null, summary: u.note ?? "" })),
    ...(args.notRun ?? []).map((n) => ({ ...base, kind: "not_run" as const, category: n.category ?? null, name: n.name, command: null, claimed: null, summary: n.reason })),
  ];
  for (const row of rows) d.repo.add(row);
  d.changed();
  return { ok: true, message: m.recorded(head.slice(0, 7), rows.length) };
}
