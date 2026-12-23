import { describe, expect, it } from "vitest";
import { EVENT_CHANNELS, INVOKE_CHANNELS, IPC, SEND_CHANNELS } from "./ipc";

describe("IPC whitelist", () => {
  it("lists every channel exactly once", () => {
    const listed = [...INVOKE_CHANNELS, ...SEND_CHANNELS, ...EVENT_CHANNELS];
    expect(new Set(listed).size).toBe(listed.length);
    expect([...listed].sort()).toEqual(Object.values(IPC).sort());
  });

  it("exposes the memory channels as invoke-only", () => {
    for (const c of [IPC.memoryView, IPC.memoryWhy]) {
      expect(INVOKE_CHANNELS).toContain(c);
      expect(EVENT_CHANNELS).not.toContain(c);
    }
  });

  it("exposes conv:appended as an event only, and conv:list / conv:search as invokes (UI redesign layer 4)", () => {
    expect(EVENT_CHANNELS).toContain(IPC.convAppended);
    expect(INVOKE_CHANNELS).not.toContain(IPC.convAppended);
    expect(SEND_CHANNELS).not.toContain(IPC.convAppended);
    expect(INVOKE_CHANNELS).toContain(IPC.convList);
    expect(INVOKE_CHANNELS).toContain(IPC.convSearch);
  });

  it("exposes the conv:send and report-page channels as invokes only (UI redesign layer 5)", () => {
    for (const c of [IPC.convSend, IPC.inboxReports]) {
      expect(INVOKE_CHANNELS).toContain(c);
      expect(EVENT_CHANNELS).not.toContain(c);
    }
  });

  it("exposes the memory-changed notification as an event only (final review 4)", () => {
    expect(EVENT_CHANNELS).toContain(IPC.memoryChanged);
    expect(INVOKE_CHANNELS).not.toContain(IPC.memoryChanged);
    expect(SEND_CHANNELS).not.toContain(IPC.memoryChanged);
  });

  it("exposes the autostart channels as invoke-only", () => {
    for (const c of [IPC.appAutostartGet, IPC.appAutostartSet]) expect(INVOKE_CHANNELS).toContain(c);
    for (const c of [IPC.appKeepAwakeGet, IPC.appKeepAwakeSet]) expect(INVOKE_CHANNELS).toContain(c);
    expect(EVENT_CHANNELS).toContain(IPC.appKeepAwakeChanged);
  });

  it("exposes the update channels as invokes and the app menu as an event only (BTL-253)", () => {
    for (const c of [IPC.updateState, IPC.updateCheck, IPC.updateSkip, IPC.updateDismiss, IPC.updateOpenRelease]) {
      expect(INVOKE_CHANNELS).toContain(c);
      expect(EVENT_CHANNELS).not.toContain(c);
    }
    expect(EVENT_CHANNELS).toContain(IPC.appMenu);
    expect(INVOKE_CHANNELS).not.toContain(IPC.appMenu);
  });

  it("exposes opening a fix session as invoke-only", () => {
    expect(INVOKE_CHANNELS).toContain(IPC.sessionOpenFix);
    expect(EVENT_CHANNELS).not.toContain(IPC.sessionOpenFix);
  });

  it("exposes the feature summary run as invoke-only", () => {
    expect(INVOKE_CHANNELS).toContain(IPC.featuresSummaryRun);
    expect(EVENT_CHANNELS).not.toContain(IPC.featuresSummaryRun);
  });

  it("exposes the usage summary as invoke-only", () => {
    expect(INVOKE_CHANNELS).toContain(IPC.usageSummary);
    expect(EVENT_CHANNELS).not.toContain(IPC.usageSummary);
  });
});
