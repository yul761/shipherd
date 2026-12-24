import type { HandoffOutcome, HandoffTrigger } from "../../shared/types";
import { S } from "./strings";

export function outcomeMessage(o: HandoffOutcome): string {
  if (o.status === "stored") return o.degraded ? S.handoffDegraded : S.handoffStored;
  if (o.status === "skipped") return S.handoffSkipped[o.reason] ?? o.reason;
  return S.handoffFailed(o.message);
}

export function triggerLabel(t: HandoffTrigger): string {
  return S.handoffTrigger[t];
}
