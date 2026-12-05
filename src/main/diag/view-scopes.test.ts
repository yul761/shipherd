import { describe, expect, it } from "vitest";
import { STATE_SCOPES } from "../../shared/state-scope";
import { SCOPE_INVALIDATES, turnChangedBy, VIEW_DEPENDS, VIEW_KEYS } from "./view-scopes";

describe("SCOPE_INVALIDATES", () => {
  it("drops everything on data", () => {
    expect(SCOPE_INVALIDATES.data).toBeUndefined();
  });

  it("an activity change drops the views that read activity and keeps the ticket list", () => {
    expect(SCOPE_INVALIDATES.activity).toEqual([VIEW_KEYS.features, VIEW_KEYS.turnInput, VIEW_KEYS.now]);
  });

  it("an activity change keeps the PR part of the board: only whether the pusher is working depends on activity, and that is read per build (BTL-298)", () => {
    expect(SCOPE_INVALIDATES.activity).not.toContain(VIEW_KEYS.turnPrs);
    expect(VIEW_DEPENDS[VIEW_KEYS.turnInput]).toContain(VIEW_KEYS.turnPrs);
  });

  it("a memory sample or more output keeps every view but the Now page (BTL-275: it shows memory readings and recent activity)", () => {
    expect(SCOPE_INVALIDATES.procs).toEqual([VIEW_KEYS.now]);
    expect(SCOPE_INVALIDATES.output).toEqual([VIEW_KEYS.now]);
  });

  it("a mailbox attempt count change keeps every view but the Now page: the mailbox ticks every 10 s and no cached view reads it (BTL-279 second review)", () => {
    expect(SCOPE_INVALIDATES.messages).toEqual([VIEW_KEYS.now]);
  });

  it("every scope drops the Now page, so a refetch after any state:changed builds it afresh (BTL-275)", () => {
    for (const s of STATE_SCOPES) {
      if (s === "mobile") continue;
      const keys = SCOPE_INVALIDATES[s];
      if (keys !== undefined) expect(keys, s).toContain(VIEW_KEYS.now);
    }
  });

  it("every scope that drops a view also drops the views built from it", () => {
    for (const s of STATE_SCOPES) {
      const keys = SCOPE_INVALIDATES[s];
      if (keys === undefined) continue;
      for (const [key, deps] of Object.entries(VIEW_DEPENDS)) if (deps.some((d) => keys.includes(d))) expect(keys, `${s} drops ${key}`).toContain(key);
    }
  });
});

describe("views scope (BTL-298 follow-up 3)", () => {
  it("views drops every cached view, like data", () => {
    expect(STATE_SCOPES).toContain("views");
    expect(SCOPE_INVALIDATES.views).toBeUndefined();
  });

  it("the boards refetch on data, activity and views, not on memory samples, output or mailbox counts", () => {
    expect(turnChangedBy(["views"])).toBe(true);
    expect(turnChangedBy(["data"])).toBe(true);
    expect(turnChangedBy(["activity"])).toBe(true);
    expect(turnChangedBy(["procs", "output", "messages"])).toBe(false);
  });
});

describe("mobile scope (BTL-302 review 2)", () => {
  it("the phone bridge's own status drops no cached view and does not refetch the board", () => {
    expect(SCOPE_INVALIDATES.mobile).toEqual([]);
    expect(turnChangedBy(["mobile"])).toBe(false);
  });
});
