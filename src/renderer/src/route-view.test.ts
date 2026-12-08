import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Route } from "./App";
import type { FeatureView, TicketView } from "../../shared/types";
import { fixLanding, missingTicket, routeGone, shownRoute } from "./route-view";

const tickets = [{ key: "DMS-1" }] as TicketView[];
const features = [{ id: 2 }] as FeatureView[];

describe("routeGone", () => {
  it("says a ticket or feature page is gone when its target is not on the lists", () => {
    expect(routeGone({ page: "ticket", key: "DMS-9" }, tickets, features)).toBe(true);
    expect(routeGone({ page: "feature", id: 9 }, tickets, features)).toBe(true);
  });

  it("keeps a page whose target is still there", () => {
    expect(routeGone({ page: "ticket", key: "DMS-1" }, tickets, features)).toBe(false);
    expect(routeGone({ page: "feature", id: 2 }, tickets, features)).toBe(false);
  });

  it("never sends the user away from a page that has no target", () => {
    for (const page of ["home", "unclaimed", "archived", "settings", "audit", "effect", "all", "lessons", "shipherd"] as const) {
      expect(routeGone({ page }, [], [])).toBe(false);
    }
  });

  it("a route left over from an older version (the removed epic page) is gone, even when a feature has the same id", () => {
    const old = { page: "epic", id: 2, focusSession: null } as unknown as Route;
    expect(routeGone(old, tickets, features)).toBe(true);
    expect(routeGone({ page: "bogus" } as unknown as Route, tickets, features)).toBe(true);
  });
});

describe("fixLanding", () => {
  it("lands on the feature's control tab with the fix terminal, and every call is a new landing", () => {
    expect(fixLanding(2, "term-1", 1)).toEqual({ page: "feature", id: 2, landing: "control", focusTerm: "term-1", landingSeq: 1 });
    // 同一个修复 session 再开一次（已经开着）：别的字段都一样，只有 landingSeq 不同，页面才会再落一次。
    expect(fixLanding(2, "term-1", 2)).not.toEqual(fixLanding(2, "term-1", 1));
    expect(fixLanding(2, null, 3)).toMatchObject({ landing: "control", focusTerm: null });
  });
});

describe("missingTicket", () => {
  const tickets = [{ key: "BTL-1" }] as TicketView[];
  it("a card's look into a ticket that was just archived (the board not refreshed yet) is caught, not a blank page", () => {
    expect(missingTicket({ page: "ticket", key: "BTL-9", landing: { owner: "you", kind: "merge", risk: null } }, tickets)).toBe("BTL-9");
    expect(missingTicket({ page: "ticket", key: "BTL-1" }, tickets)).toBeNull();
    expect(missingTicket({ page: "home" }, tickets)).toBeNull();
  });
});

describe("App wiring: every way into a ticket page checks the ticket is still there", () => {
  // 页面上点 ticket（「进行中」行、feature 概况的 ticket 行、全部工作的表格、待 review 队列的 chip）都走 openTicket / go：
  // 刚归档的 ticket 报 S.ticketMissing，不跳到空白页。直接给 setRoute 的就绕过了这个检查。
  const app = readFileSync(join(__dirname, "App.tsx"), "utf8");
  const props = [...app.matchAll(/\bon(OpenTicket|Go)(?:=\{|:\s*)([^}\n,]*(?:\([^)]*\)[^}\n,]*)?)/g)].map((m) => `on${m[1]} ${m[2].trim()}`);
  it("finds the page props it checks", () => {
    expect(props.filter((p) => p.startsWith("onOpenTicket")).length).toBeGreaterThanOrEqual(3);
    expect(props.filter((p) => p.startsWith("onGo")).length).toBeGreaterThanOrEqual(4);
  });
  it("no onOpenTicket or onGo goes straight to setRoute", () => {
    expect(props.filter((p) => p.includes("setRoute"))).toEqual([]);
    // openTicketOnly 是 useCallback 包的 (key) => openTicket(key)（BTL-277：给 memo 的卡片、行一个稳定的回调）。
    for (const p of props) expect(p, p).toMatch(/^onOpenTicket \(key\) => openTicket\(key\)$|^onOpenTicket openTicketOnly$|^onGo go$/);
    expect(app).toMatch(/const openTicketOnly = useCallback\(\(key: string\) => openTicket\(key\), \[openTicket\]\);/);
  });
});

describe("shownRoute (BTL-308)", () => {
  it("with pre-review and lessons switched off, the pre-review queue falls back to home; the lessons page (checks, baselines, import and export) and every other page stay", () => {
    expect(shownRoute({ page: "prereview" }, false)).toEqual({ page: "home" });
    const lessons: Route = { page: "lessons" };
    expect(shownRoute(lessons, false)).toBe(lessons);
    const checks: Route = { page: "lessons", tab: "checks" };
    expect(shownRoute(checks, false)).toBe(checks);
    const settings: Route = { page: "settings", section: "review" };
    expect(shownRoute(settings, false)).toBe(settings);
  });

  it("with the switch on, nothing changes", () => {
    const lessons: Route = { page: "lessons", tab: "checks" };
    expect(shownRoute(lessons, true)).toBe(lessons);
    const prq: Route = { page: "prereview" };
    expect(shownRoute(prq, true)).toBe(prq);
  });
});
