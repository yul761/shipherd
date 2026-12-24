import { useEffect, useRef, useState } from "react";
import type { StackActionResult, StackView, StacksFilter } from "../../../shared/stacks";
import { api } from "../api";
import { reportError } from "../errors";
import { isBottom, lastRunLines, layerActions, stackAutoRebaseNote } from "../stack-view";
import { S } from "../strings";
import { useStateRefetch } from "./useStateRefetch";

const STATE_PILL: Record<string, string> = { branch_only: "none", draft: "pending", ready: "approved", merged: "merged" };

/** 首页「更多」里的「栈」区块（工作流 K）：Shipherd 管的栈，从下到上每一层，最近一次 rebase，和几个按钮。 */
export function ManagedStacks({ filter, onOpenTicket, focus = false }: { filter: StacksFilter; onOpenTicket: (key: string) => void; focus?: boolean }) {
  const view = useStateRefetch(`stacks:${filter.featureId ?? ""}`, () => api.stacks(filter));
  // 从栈提醒跳来：内容到了以后滚到这一块。
  const section = useRef<HTMLElement>(null);
  const ready = view !== null;
  useEffect(() => {
    if (focus && ready) section.current?.scrollIntoView({ block: "start" });
  }, [focus, ready]);
  if (!view) return null;
  return (
    <section ref={section} className="managed-stacks" data-testid="managed-stacks">
      <h3>{S.sk.title}</h3>
      <p className="muted">{S.sk.intro}</p>
      {view.updateRefs === false && <p className="muted" data-testid="stacks-no-update-refs">{S.sk.noUpdateRefs}</p>}
      {view.stacks.length === 0 ? (
        <p className="muted" data-testid="stacks-none">{S.sk.none}</p>
      ) : (
        view.stacks.map((s) => <StackCard key={s.id} stack={s} onOpenTicket={onOpenTicket} />)
      )}
    </section>
  );
}

function StackCard({ stack: s, onOpenTicket }: { stack: StackView; onOpenTicket: (key: string) => void }) {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ text: string; error: boolean } | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const act = (fn: () => Promise<StackActionResult>) => {
    setBusy(true);
    setResult(null);
    void fn()
      .then((r) => setResult(r.ok ? { text: r.message ?? S.sk.done, error: false } : { text: r.message, error: true }), reportError)
      .finally(() => setBusy(false));
  };
  const now = Date.now();
  // 从上往下画：栈顶在上，栈底在下，和 git log 一样。
  const layers = [...s.layers].reverse();
  const note = stackAutoRebaseNote(s, S);
  return (
    <div className="stack-card" data-testid={`stack-${s.id}`}>
      <div className="stack-head">
        <strong>{s.name}</strong>
        <span className="muted"> {S.sk.repoTrunk(s.repoSlug ?? s.repoPath, s.trunk)} · {S.sk.source[s.source]}</span>
      </div>
      {note && <p className="muted" data-testid={`stack-${s.id}-${s.autoRebase ? "on" : "off"}`}>{note}</p>}
      <ol className="stack-layers" reversed>
        {layers.map((l) => (
          <li key={l.id} className={`stack-layer state-${l.state}`} data-testid={`stack-layer-${l.branch}`}>
            <span className={`pill ${STATE_PILL[l.state] ?? "none"}`} data-testid={`stack-layer-${l.branch}-state`}>{S.sk.state[l.state]}</span>
            <code>{l.branch}</code>
            {isBottom(s, l) && <span className="muted"> · {S.sk.bottom}</span>}
            {l.ticketKey && <> <button className="chip" onClick={() => onOpenTicket(l.ticketKey!)}>{l.ticketKey}</button></>}
            {l.prUrl && <> <button className="link" title={l.prUrl} onClick={() => void api.prOpen(l.prUrl!).catch(reportError)}>#{l.prNumber}</button></>}
            {l.behind !== null && l.behind > 0 && <span className="muted"> · {S.sk.behind(l.behind)}</span>}
            {l.unpushed && <span className="error" data-testid={`stack-layer-${l.branch}-unpushed`}> · {S.sk.unpushed}</span>}
            {layerActions(s, l).map((a) => (
              <button key={a} className="stack-layer-action" data-testid={`stack-layer-${l.branch}-${a}`} disabled={busy} onClick={() => act(() => api.stacksLayerMode(l.id, a === "toDraft" ? "draft" : "branch"))}>
                {S.sk[a]}
              </button>
            ))}
          </li>
        ))}
      </ol>
      {lastRunLines(s.lastRun, S, now).map((line, i) => <p key={i} className={i > 0 && s.lastRun?.outcome === "conflict" ? "error" : "muted"}>{line}</p>)}
      <div className="actions">
        <button data-testid={`stack-${s.id}-rebase`} disabled={busy || !s.autoRebase} onClick={() => act(() => api.stacksRebase(s.id))}>{S.sk.rebaseNow}</button>
        {s.restorable && <button data-testid={`stack-${s.id}-restore`} disabled={busy} onClick={() => act(() => api.stacksRestore(s.id))}>{S.sk.restore}</button>}
        {confirmRemove ? (
          <button className="danger" data-testid={`stack-${s.id}-remove-confirm`} disabled={busy} onClick={() => (setConfirmRemove(false), act(() => api.stacksRemove(s.id)))}>{S.sk.removeConfirm}</button>
        ) : (
          <button data-testid={`stack-${s.id}-remove`} disabled={busy} onClick={() => setConfirmRemove(true)}>{S.sk.remove}</button>
        )}
      </div>
      {result && <p className={result.error ? "error" : "muted"} role="status" data-testid={`stack-${s.id}-result`}>{result.text}</p>}
    </div>
  );
}
