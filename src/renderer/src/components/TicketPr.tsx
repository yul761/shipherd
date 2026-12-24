// ticket 概况页的 PR 一节：阶段、CI · review · 风险 · 就绪、未处理的评论，上下依次摆，三个组件内部不动。
// 6 步「阶段」默认收起，按 ticket 记住开合（BTL-244）；收起时小标题旁说走到哪了。
import { useEffect, useRef, type ReactNode } from "react";
import { onPrFocus, pinInPanel, takePrFocus } from "../pr-focus";
import { usePrStages } from "../pr-stages-view";
import { S } from "../strings";
import { prStageLine } from "../ticket-view";
import { GroupToggle } from "./HomeMore";
import { TicketPrStages } from "./PrStages";
import { TicketComments } from "./TicketComments";
import { TicketReview } from "./TicketReview";
import { useCollapsed } from "./useCollapsed";

/** 只负责摆放三块的位置和小标题。 */
export function TicketPrBody({ ticketKey, summary, stages, review, comments }: { ticketKey: string; summary: string | null; stages: ReactNode; review: ReactNode; comments: ReactNode }) {
  const [stagesCollapsed, toggleStages] = useCollapsed(`ticket-pr-stages:${ticketKey}`, true);
  return (
    <div className="ticket-pr">
      <section className="ticket-pr-stages">
        <h3>
          <GroupToggle open={!stagesCollapsed} onToggle={toggleStages}>{S.lay.prSecStages}</GroupToggle>
          {stagesCollapsed && summary !== null && <span className="ticket-pr-summary">{summary}</span>}
        </h3>
        {!stagesCollapsed && stages}
      </section>
      <section className="ticket-pr-review">
        <h3>{S.lay.prSecReview}</h3>
        {review}
      </section>
      <section className="ticket-pr-comments">
        <h3>{S.lay.prSecComments}</h3>
        {comments}
      </section>
    </div>
  );
}

export function TicketPr({ ticketKey }: { ticketKey: string }) {
  const stages = usePrStages({ ticketKey })?.find((t) => t.ticketKey === ticketKey) ?? null;
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let unpin = () => {};
    const go = () => {
      const target = takePrFocus(ticketKey);
      const el = target === "comments" ? ref.current?.querySelector<HTMLElement>(".ticket-pr-comments") : ref.current;
      if (target === null || !el) return;
      unpin();
      unpin = pinInPanel(el);
    };
    go();
    const off = onPrFocus(go);
    return () => { off(); unpin(); };
  }, [ticketKey]);
  return (
    <div ref={ref}>
      <TicketPrBody
        ticketKey={ticketKey}
        summary={stages === null ? null : prStageLine(stages, S)}
        stages={<TicketPrStages ticketKey={ticketKey} />}
        review={<TicketReview ticketKey={ticketKey} />}
        comments={<TicketComments ticketKey={ticketKey} />}
      />
    </div>
  );
}
