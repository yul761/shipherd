// 「轮到你」页的「替你做的选择」：session 用 report(kind: "choice") 记下的、它自己选掉的事。
import { useRef, useState } from "react";
import type { AutoChoice } from "../../../shared/interrupts";
import { api } from "../api";
import { reportError } from "../errors";
import { S } from "../strings";
import { timeText } from "../tone";
import { GroupToggle } from "./HomeMore";
import { useStateRefetch } from "./useStateRefetch";

export function AutoChoicesFold({ choices, unreviewed, onReview }: { choices: AutoChoice[]; unreviewed: number; onReview: (ids: number[] | null) => void }) {
  // 有没看的就展开；看完之后别在眼前自己收起来。用户点过就按用户的。
  const hadUnread = useRef(false);
  hadUnread.current ||= unreviewed > 0;
  const [toggled, setToggled] = useState<boolean | null>(null);
  if (choices.length === 0) return null;
  const open = toggled ?? hadUnread.current;
  return (
    <section className="home-choices">
      <h3>
        <GroupToggle open={open} onToggle={() => setToggled(!open)}>{S.ij.autoHeading}</GroupToggle>
        {unreviewed > 0 && <span className="badge">{S.ij.autoUnreviewed(unreviewed)}</span>}
      </h3>
      {open && (
        <>
          {unreviewed > 0 && (
            <div className="actions">
              <button onClick={() => onReview(null)}>{S.ij.markAllReviewed}</button>
            </div>
          )}
          <ul className="plain auto-choices" data-testid="auto-choices">
            {choices.map((c) => (
              <li key={c.id} className={c.reviewedAt ? "muted" : undefined}>
                <span className="muted">{timeText(c.createdAt)} · {S.ij.autoSource[c.source]}{c.ticketKey ? ` · ${c.ticketKey}` : ""}</span>
                <div className="pre-wrap">{c.text}</div>
                {!c.reviewedAt && <button onClick={() => onReview([c.id])}>{S.ij.markReviewed}</button>}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

export function AutoChoices() {
  const state = useStateRefetch("interrupts:choices", api.interruptsState);
  if (!state) return null;
  const review = (ids: number[] | null) => void api.interruptsAct({ op: "choices_review", ids }).catch(reportError);
  return <AutoChoicesFold choices={state.autoChoices} unreviewed={state.unreviewed} onReview={review} />;
}
