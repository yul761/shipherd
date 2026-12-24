import type { StackLayerView, StackNoticeInfo, StackRunView, StackView } from "../../shared/stacks";
import { resetClock } from "./availability-view";
import type { UiStrings } from "./strings";

/** 「现在」页一条栈提醒的字。 */
export function stackNoticeText(n: StackNoticeInfo, S: UiStrings): string {
  const t = S.sk.notice;
  switch (n.reason) {
    case "conflict": return t.conflict(n.stackName, n.branch, (n.files ?? []).join(", ") || "—");
    case "draft_stale": return t.draft_stale(n.stackName, n.branch, n.days ?? 0);
    case "behind": return t.behind(n.stackName, n.commits ?? 0, n.days ?? 0);
    case "stuck": return t.stuck(n.stackName, n.detail ?? "—");
    case "prs_unreadable": return t.prs_unreadable(n.stackName, n.host ?? null);
    case "markers": return t.markers(n.stackName, n.branch, (n.files ?? []).join(", "), n.where ?? "rewritten");
    case "held_below": return t.held_below(n.stackName, (n.branches ?? [n.branch]).join(", "), n.by ?? "—");
    case "no_push_remote": return t.no_push_remote(n.stackName, n.branch);
    case "ticket_closed": return t.ticket_closed(n.stackName, (n.branches ?? [n.branch]).join(", "));
    case "confirm":
      return t.confirm(n.stackName, (n.branches ?? [n.branch]).join(", "), n.detail === "handoff" || n.detail === "remote_ahead" ? n.detail : "ready_pr", n.push ?? true, n.toSession ?? true);
    case "rewritten": {
      const all = n.branches ?? [n.branch];
      const asked = n.asked ?? [];
      return t.rewritten(n.stackName, all.join(", "), asked.join(", "), all.filter((b) => !asked.includes(b)).join(", "));
    }
  }
}

/** 栈卡片上 autoRebase 的那句话；开着的不说。 */
export function stackAutoRebaseNote(s: StackView, S: UiStrings): string | null {
  return s.autoRebase ? null : S.sk.autoRebaseOff;
}

/** 最近一次 rebase 的一行字（没有为 null），外加冲突和没推的分支。 */
export function lastRunLines(r: StackRunView | null, S: UiStrings, now: number): string[] {
  if (!r) return [];
  const lines = [S.sk.lastRun(S.sk.outcome[r.outcome], S.sk.trigger[r.trigger], resetClock(r.startedAt, now))];
  if (r.reason && (r.outcome === "deferred" || r.outcome === "failed")) lines[0] += ` · ${r.reason}`;
  if (r.conflict) lines.push(S.sk.conflict(r.conflict.branch, r.conflict.files.join(", ") || "—"));
  if (r.outcome === "needs_confirm" && r.confirm) lines.push(S.sk.confirmLine(r.confirm.why, r.confirm.branches.join(", "), r.confirm.push ?? true, r.confirm.toSession ?? true));
  if (r.unpushed.length > 0) lines.push(S.sk.unpushedList(r.unpushed.join(", ")));
  return lines;
}

/** 一层能按的按钮：栈底（第一个没合并的）不开 draft；分支能开成 draft，draft 能降回分支；合并了的不能动。 */
export function layerActions(s: StackView, l: StackLayerView): ("toDraft" | "toBranch")[] {
  if (l.state === "merged") return [];
  const bottom = s.layers.find((x) => x.state !== "merged");
  if (l.state === "draft") return ["toBranch"];
  if (bottom?.id === l.id || l.state === "ready") return [];
  return ["toDraft"];
}

export const isBottom = (s: StackView, l: StackLayerView): boolean => s.layers.find((x) => x.state !== "merged")?.id === l.id;
