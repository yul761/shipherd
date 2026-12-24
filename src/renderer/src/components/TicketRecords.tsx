// ticket 概况页最下面的「记录」：更早的状态记录和记忆，默认收起。最新一份状态和「更新状态」在上面的「状态」一节里（BTL-244），这里不再列。
import { useCallback, useEffect, useState, type ReactNode } from "react";
import type { HandoffRecord } from "../../../shared/types";
import { api } from "../api";
import { reportError } from "../errors";
import { S } from "../strings";
import { GroupToggle } from "./HomeMore";
import { MemoryPanel } from "./MemoryPanel";
import { StatusEntry } from "./TicketStatus";
import { useCollapsed } from "./useCollapsed";

export function TicketRecords({ ticketKey }: { ticketKey: string }) {
  const [collapsed, toggle] = useCollapsed(`ticket-records:${ticketKey}`, true);
  return (
    <section className="ticket-records">
      <h3><GroupToggle open={!collapsed} onToggle={toggle}>{S.lay.logTitle}</GroupToggle></h3>
      {!collapsed && <OpenRecords ticketKey={ticketKey} />}
    </section>
  );
}

/** 展开了才取数：记忆要打开 StateCore。 */
function OpenRecords({ ticketKey }: { ticketKey: string }) {
  const [history, setHistory] = useState<HandoffRecord[]>([]);

  const load = useCallback(async () => {
    try {
      setHistory(await api.handoffs(ticketKey));
    } catch (e) {
      reportError(e);
    }
  }, [ticketKey]);

  useEffect(() => {
    void load();
    return api.onStateChanged(() => void load());
  }, [load]);

  return <TicketRecordsBody history={history} memory={<MemoryPanel ticketKey={ticketKey} />} />;
}

/** history 新的在前（第一份就是「状态」里那份）。 */
export function TicketRecordsBody({ history, memory }: { history: HandoffRecord[]; memory: ReactNode }) {
  const earlier = history.slice(1);
  return (
    <div className="ticket-log">
      {earlier.length > 0 && (
        <section className="ticket-log-handoffs">
          <h3>{S.lay.logHandoffs}</h3>
          {earlier.map((h) => (
            <StatusEntry key={h.id} h={h} />
          ))}
        </section>
      )}
      <section className="ticket-log-memory">
        <h3>{S.lay.logMemory}</h3>
        {memory}
      </section>
    </div>
  );
}
