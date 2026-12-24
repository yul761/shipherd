import { useEffect, useState } from "react";
import { COMMENT_CATEGORIES, type CommentAction, type CommentCategory, type CommentItemView } from "../../../shared/loop";
import { api } from "../api";
import { reportError } from "../errors";
import { canCategorize, commentActions, commentSnippet, commentWhere } from "../loop-view";
import { S } from "../strings";
import { useStateRefetch } from "./useStateRefetch";

/** 说过「没有送」之后，那条的发送按钮停用这么久。 */
const STALE_HOLD_MS = 1000;

/** ticket 页「评论」标签（工作流 I）：每个 PR 的 review 评论、分类、状态，能送进 session、改分类、忽略、再回复。 */
export function TicketComments({ ticketKey }: { ticketKey: string }) {
  const prs = useStateRefetch(`loop-comments-${ticketKey}`, () => api.loopComments(ticketKey));
  const [note, setNote] = useState<string | null>(null);
  // 改过正文、没送成的那条：显示全文，改动可能不在第一行。
  const [stale, setStale] = useState<ReadonlySet<number>>(new Set());
  // 刚说过「没有送」的那条先不让点：连点的第二下会赶在你看清新内容之前送出去。
  const [cooling, setCooling] = useState<number | null>(null);
  useEffect(() => {
    if (cooling === null) return;
    const t = setTimeout(() => setCooling(null), STALE_HOLD_MS);
    return () => clearTimeout(t);
  }, [cooling]);
  if (prs === null) return null;
  if (prs.length === 0) return <p className="empty">{S.lp.commentsNone}</p>;
  const act = (a: CommentAction) => {
    setNote(null);
    api.loopCommentsAct(a).then((r) => {
      if (r === null) setNote(S.lp.actNone);
      if (r === "stale") {
        setNote(S.lp.actStale);
        setStale((s) => new Set(s).add(a.id));
        setCooling(a.id);
      }
    }, reportError);
  };
  return (
    <div className="ticket-comments" data-testid="ticket-comments">
      {note && <p className="muted" role="status">{note}</p>}
      {prs.map((pr) => (
        <div key={pr.prId} data-testid={`comments-pr-${pr.number}`}>
          <h4 className="policy-group">{S.lp.pr(pr.number)}</h4>
          {pr.items.length === 0 ? <p className="empty">{S.lp.commentsNone}</p> : (
            <table className="policy-table">
              <tbody>
                {pr.items.map((c) => <CommentRow key={c.id} c={c} full={c.outsider || stale.has(c.id)} held={c.id === cooling} act={act} />)}
              </tbody>
            </table>
          )}
        </div>
      ))}
    </div>
  );
}

function CommentRow({ c, full, held, act }: { c: CommentItemView; full: boolean; held: boolean; act: (a: CommentAction) => void }) {
  const label = { send: S.lp.send, dismiss: S.lp.dismiss, reply: S.lp.reply };
  const reason = c.reason === null ? null : (S.lp.reason[c.reason] ?? c.reason);
  // 仓库外的人写的，点「送进 session」之前要看得到会送进去的全部内容，不只第一行。
  const text = full ? c.body.trim() : commentSnippet(c.body);
  return (
    <tr data-testid="comment-row" data-state={c.state}>
      <td>
        <span className="pill">{S.lp.who[c.who]}</span> <code>{commentWhere(c, S.lp.wholePr)}</code>
        <br />
        {c.url ? <a href={c.url} className={full ? "comment-full" : undefined} onClick={(e) => (e.preventDefault(), void api.prOpen(c.url!).catch(reportError))}>{text}</a> : <span className={full ? "comment-full" : undefined}>{text}</span>}
      </td>
      <td>
        {c.outsider && <><strong>{S.lp.outsider}</strong><br /></>}
        {c.category === null ? <span className="muted">{S.lp.uncategorized}</span> : S.lp.category[c.category]}
        {c.source && <span className="muted"> · {S.lp.source[c.source]}</span>}
        {reason && <><br /><span className="muted">{reason}</span></>}
      </td>
      <td data-testid="comment-state">
        {S.lp.state[c.state]}
        {c.verified && <><br /><span className="muted">{S.lp.verified[c.verified]}</span></>}
        {c.repliedAt !== null && <><br /><span className="muted">{S.lp.replied}</span></>}
        {c.resolvedAt !== null && <><br /><span className="muted">{S.lp.resolved}</span></>}
        {c.replyError && <><br /><span className="error">{S.lp.replyError(c.replyError)}</span></>}
      </td>
      <td>
        <div className="actions">
          {commentActions(c).map((op) => <button key={op} data-testid={`comment-${op}`} disabled={op === "send" && held} onClick={() => act(op === "send" ? { op, id: c.id, body: c.body } : { op, id: c.id })}>{label[op]}</button>)}
          {canCategorize(c) && (
            <select aria-label={S.lp.categorize} title={S.lp.categorize} value="" onChange={(e) => e.target.value && act({ op: "categorize", id: c.id, category: e.target.value as CommentCategory })}>
              <option value="">{S.lp.categorize}</option>
              {COMMENT_CATEGORIES.map((k) => <option key={k} value={k}>{S.lp.category[k]}</option>)}
            </select>
          )}
        </div>
      </td>
    </tr>
  );
}
