import { describe, expect, it } from "vitest";
import type { LimitSession } from "../routing/limit-reporter";
import { withLimitNotices } from "./limit-notices";

const s: LimitSession = { id: "a", title: "BTL-1", ticketKey: "BTL-1", featureId: 1, coordinator: false, target: { page: "ticket", key: "BTL-1", sessionId: "a" } };
const boss: LimitSession = { ...s, id: "b", title: "Epic", coordinator: true };
const claude = { kind: "claude_limited" as const, hit: {} as never, retryAt: null };

describe("withLimitNotices", () => {
  it("one card for the incident, replacing the generic Claude-limited one", () => {
    const out = withLimitNotices({ models: ["opus"], sessions: [s, boss], resetsAt: 9, at: 1 }, [], () => null, [claude, { kind: "shared_mcp_failed" } as never]);
    expect(out).toEqual([
      { kind: "limit_blocked", models: ["opus"], titles: ["BTL-1", "Epic"], sessionIds: ["a", "b"], resetsAt: 9, at: 1, target: s.target },
      { kind: "shared_mcp_failed" } as never,
    ]);
  });

  it("a record for every switch; sessions that no longer exist are left out", () => {
    const switches = [{ sessionId: "b", from: "opus", to: "sonnet", at: 5 }, { sessionId: "gone", from: null, to: "sonnet", at: 6 }];
    expect(withLimitNotices(null, switches, (id) => (id === "b" ? boss : null), [claude])).toEqual([
      claude,
      { kind: "model_switched", sessionId: "b", title: "Epic", from: "opus", to: "sonnet", at: 5, coordinator: true, target: boss.target },
    ]);
  });
});
