import { describe, expect, it } from "vitest";
import { prTurn, type PrTurnInput } from "./turn";

const base = (o: Partial<PrTurnInput> = {}): PrTurnInput => ({
  state: "open", isDraft: false, ci: "passing", review: null, reviewers: [], reviewRequests: [], mergeable: "mergeable", mergeState: "clean",
  mergeQueued: false, risk: null, pusher: null, ciDeliveredAt: null, commentsDeliveredAt: null, ciUndelivered: false, canResendCi: false,
  canSendComments: false, stackBelow: null, ...o,
});
const missing = { evidenceMissing: true };

describe("prTurn without evidence for every acceptance criterion (BTL-318)", () => {
  it("never says you can merge or review it", () => {
    for (const o of [{}, { review: "approved" as const }, { mergeState: "blocked" as const }]) {
      expect(prTurn(base({ ...o, ...missing }))).toEqual({ owner: "you", kind: "unattended", why: "no_evidence", canSend: false, sessionId: null });
    }
  });
  it("is the agent's turn while its session is working", () => {
    expect(prTurn(base({ ...missing, pusher: { sessionId: "s", working: true, stoppedAt: null } }))).toEqual({ owner: "agent", kind: "working", sessionId: "s" });
  });
  it("leaves more urgent reasons alone", () => {
    expect(prTurn(base({ ...missing, ci: "failing" }))).toMatchObject({ why: "ci_failing" });
    expect(prTurn(base({ ...missing, ci: "pending" }))).toMatchObject({ kind: "ci_running" });
  });
});
