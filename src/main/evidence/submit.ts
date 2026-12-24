import { resolve } from "node:path";
import { missingLines, type DodItem, type DodView } from "../../shared/dod";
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
  /** ticket 的验收条件（BTL-318）和现在的对照结果。 */
  dod(ticketKey: string): DodItem[];
  status(ticketKey: string): DodView;
  /** 这个分支开着的 PR 现在记下的头提交；没有 PR 为 null。 */
  prHead?(ticketKey: string, target: ReviewTarget): string | null;
  /** 截图复制进数据目录，返回文件名；读不到或不是图片为 null。 */
  saveImage(path: string): Promise<string | null>;
  lang(): Lang;
  changed(ticketKey: string | null): void;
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
  const items = place.ticketKey ? d.dod(place.ticketKey) : [];
  const ids = [...args.checks, ...args.acceptance, ...(args.ui ?? [])].flatMap((x) => x.dod ?? []);
  const unknown = [...new Set(ids.filter((id) => !items.some((i) => i.id === id)))];
  if (unknown.length) return { ok: false, message: m.unknownDod(unknown.join(", "), items.map((i) => `[${i.id}] ${i.text}`).join("\n")) };
  // 指明了验收条件的截图要能读到：先全部存好，有一张不行就一条都不记。
  const images = new Map<string, string>();
  for (const u of args.ui ?? []) {
    if (!u.dod) continue;
    const file = await d.saveImage(resolve(place.cwd, u.path));
    if (!file) return { ok: false, message: m.badImage(u.path) };
    images.set(u.path, file);
  }
  /** 对着几条验收条件的一份证据记几行。 */
  const each = (dod: number[] | undefined, row: Omit<NewEvidence, "dodId">): NewEvidence[] => (dod ?? [null]).map((dodId) => ({ ...row, dodId }));
  const rows: NewEvidence[] = [
    ...args.checks.flatMap((c) => each(c.dod, { ...base, kind: "check", category: c.category, name: c.name, command: c.command || null, claimed: c.result, summary: c.output })),
    ...args.acceptance.flatMap((a) => each(a.dod, { ...base, kind: "acceptance", category: null, name: a.criterion, command: null, claimed: null, summary: a.how })),
    ...(args.ui ?? []).flatMap((u) => each(u.dod, { ...base, kind: "ui", category: null, name: u.path, command: null, claimed: null, summary: u.note ?? "", image: images.get(u.path) ?? null })),
    ...(args.notRun ?? []).map((n) => ({ ...base, kind: "not_run" as const, category: n.category ?? null, name: n.name, command: null, claimed: null, summary: n.reason })),
  ];
  for (const row of rows) d.repo.add(row);
  d.changed(place.ticketKey);
  let message = m.recorded(head.slice(0, 7), rows.length);
  if (items.length && place.ticketKey) {
    const view = d.status(place.ticketKey);
    message += `\n${view.met === view.total ? m.dodAll(view.total) : m.dodMissing(view.met, view.total, missingLines(view, Infinity))}`;
    const prHead = d.prHead?.(place.ticketKey, target);
    if (d.prHead && base.prId !== null && !prHead) message += `\n${m.prUnread}`;
    if (prHead && prHead !== head) message += `\n${m.prBehind(prHead.slice(0, 7), head.slice(0, 7))}`;
  }
  return { ok: true, message };
}
