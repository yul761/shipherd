import { describe, expect, it } from "vitest";
import { isReadChannel } from "./read-channels";
import { IPC } from "../../shared/ipc";

describe("isReadChannel", () => {
  it("knows the refresh burst's channels are reads", () => {
    for (const c of [IPC.ticketsList, IPC.featuresList, IPC.nowView, IPC.turnBoard, IPC.sessionsLimits, IPC.healthGet, IPC.loopPolicyGet, IPC.memUsageHistory, IPC.sessionsUnclaimed, IPC.sessionsUnclaimedCount]) {
      expect(isReadChannel(c), c).toBe(true);
    }
  });

  it("treats writes as writes", () => {
    for (const c of [IPC.ticketsCreate, IPC.ticketsArchive, IPC.ticketsSetStatus, IPC.settingsSet, IPC.loopPolicySet, IPC.turnSendToAgent, IPC.ptyKill, IPC.intakePoll, IPC.convSend]) {
      expect(isReadChannel(c), c).toBe(false);
    }
  });

  it("views:refresh is not a write: a page change must not clear the whole view cache before and after it, invalidateAll alone decides (BTL-298 follow-up review 1)", () => {
    expect(isReadChannel(IPC.viewsRefresh)).toBe(true);
    expect(isReadChannel(IPC.sessionsRefresh)).toBe(false);
  });

  it("the effect pages and the other getters pages refetch are reads: pages refetch them on every data push (BTL-298 follow-up 7)", () => {
    for (const c of [IPC.loopEffect, IPC.intakeEffect, IPC.settingsFeaturePolicy, IPC.workflowTicket, IPC.workflowFeature]) expect(isReadChannel(c), c).toBe(true);
  });
});
