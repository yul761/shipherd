// ticket 页「记录」页签（UI 重做第 3 层）：状态记录、记忆两个小节并排。更新状态的按钮在概况里（BTL-244）。PR 的状态归概况和 PR 详情，这里不再说。
import { useCallback, useEffect, useState } from "react";
import type { HandoffRecord } from "../../../shared/types";
import { api } from "../api";
import { reportError } from "../errors";
import { S } from "../strings";
import { MemoryPanel } from "./MemoryPanel";
import { StatusEntry } from "./TicketStatus";

export function TicketLogTab({ ticketKey }: { ticketKey: string }) {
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

  return (
    <div className="ticket-log">
      <section className="ticket-log-handoffs">
        <h3>{S.lay.logHandoffs}</h3>
        {history.length === 0 && <p className="muted">{S.noHandoffs}</p>}
        {history.map((h) => (
          <StatusEntry key={h.id} h={h} />
        ))}
      </section>
      <section className="ticket-log-memory">
        <h3>{S.lay.logMemory}</h3>
        <MemoryPanel ticketKey={ticketKey} />
      </section>
    </div>
  );
}
