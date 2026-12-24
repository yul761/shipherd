// ticket 概况页的验收条件对照表（BTL-318）：逐条列出、有没有证据、截图（点开看大图）、输出（展开看）。条件在这里增改。
import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import type { DodEdit, DodItemStatus, DodView } from "../../../shared/dod";
import type { EvidenceItem } from "../../../shared/evidence";
import { api } from "../api";
import { reportError } from "../errors";
import { S } from "../strings";
import { useStateRefetch } from "./useStateRefetch";

type Edit = (edit: DodEdit) => Promise<void>;
type LoadImage = (name: string) => Promise<string | null>;

function Shot({ e, loadImage }: { e: EvidenceItem; loadImage: LoadImage }) {
  const [src, setSrc] = useState<string | null>(null);
  const [big, setBig] = useState(false);
  useEffect(() => {
    let live = true;
    if (e.image) void loadImage(e.image).then((v) => live && setSrc(v), reportError);
    return () => { live = false; };
  }, [e.image, loadImage]);
  return (
    <>
      <button type="button" className="dod-shot" title={S.dod.zoom} disabled={src === null} onClick={() => setBig(true)}>
        {src !== null && <img src={src} alt={e.name} />}
        <span>{e.name}</span>
      </button>
      {big && src !== null && (
        <div className="modal-backdrop" onClick={() => setBig(false)}>
          <img className="dod-zoom" src={src} alt={e.name} />
        </div>
      )}
    </>
  );
}

function Item({ item, onEdit, loadImage }: { item: DodItemStatus; onEdit: Edit; loadImage: LoadImage }) {
  const [draft, setDraft] = useState<string | null>(null);
  const save = (ev: FormEvent) => {
    ev.preventDefault();
    if (!draft?.trim()) return;
    onEdit({ update: [{ id: item.id, text: draft.trim() }] }).then(() => setDraft(null), reportError);
  };
  return (
    <li className="dod-item" data-testid="dod-item" data-met={item.met}>
      <div className="dod-line">
        <span className={item.met ? "dod-mark met" : "dod-mark"}>{item.met ? S.dod.has : S.dod.none}</span>
        {draft === null ? (
          <>
            <span className="dod-text">{item.text}</span>
            <button type="button" className="link" onClick={() => setDraft(item.text)}>{S.dod.edit}</button>
            <button type="button" className="link" onClick={() => void onEdit({ remove: [item.id] }).catch(reportError)}>{S.dod.remove}</button>
          </>
        ) : (
          <form className="dod-edit" onSubmit={save}>
            <input value={draft} onChange={(e) => setDraft(e.target.value)} autoFocus />
            <button type="submit">{S.dod.save}</button>
            <button type="button" onClick={() => setDraft(null)}>{S.dod.cancel}</button>
          </form>
        )}
      </div>
      {item.stale && <p className="muted dod-stale">{S.dod.stale}</p>}
      {item.noPr.length > 0 && <p className="muted dod-stale dod-nopr">{S.dod.noPr(item.noPr.join(S.lay.nameSep))}</p>}
      {item.evidence.map((e) => (e.kind === "ui" ? <Shot key={e.id} e={e} loadImage={loadImage} /> : (
        <details key={e.id} className="dod-output">
          <summary>{e.name}{e.claimed === "fail" && <span className="dod-mark"> · {S.dod.failed}</span>}</summary>
          {e.command && <code>{e.command}</code>}
          <pre>{e.summary}</pre>
        </details>
      )))}
    </li>
  );
}

export function TicketDodBody({ view, onEdit, loadImage }: { view: DodView; onEdit: Edit; loadImage: LoadImage }) {
  const [draft, setDraft] = useState("");
  const add = (ev: FormEvent) => {
    ev.preventDefault();
    const lines = draft.split("\n").map((l) => l.trim()).filter(Boolean);
    if (lines.length === 0) return;
    onEdit({ add: lines }).then(() => setDraft(""), reportError);
  };
  return (
    <section className="ticket-dod" data-testid="ticket-dod">
      <h3>{S.dod.title}{view.total > 0 && <span className="ticket-pr-summary">{S.dod.count(view.met, view.total)}</span>}</h3>
      {view.total === 0 ? <p className="muted">{S.dod.empty}</p> : (
        <ul>{view.items.map((i) => <Item key={i.id} item={i} onEdit={onEdit} loadImage={loadImage} />)}</ul>
      )}
      <form className="dod-add" onSubmit={add}>
        <textarea value={draft} onChange={(e) => setDraft(e.target.value)} placeholder={S.dod.addHint} rows={2} data-testid="dod-add" />
        <button type="submit" disabled={!draft.trim()}>{S.dod.add}</button>
      </form>
    </section>
  );
}

const loadImage: LoadImage = (name) => api.dodImage(name);

export function TicketDod({ ticketKey }: { ticketKey: string }): ReactNode {
  const view = useStateRefetch(`dod-${ticketKey}`, () => api.dodView(ticketKey));
  if (view === null) return null;
  return <TicketDodBody key={ticketKey} view={view} loadImage={loadImage} onEdit={async (edit) => { await api.dodEdit(ticketKey, edit); }} />;
}
