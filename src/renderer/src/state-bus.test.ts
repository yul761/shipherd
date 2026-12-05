import { describe, expect, it } from "vitest";
import { partsFor } from "./live-store";
import { CACHED_VIEW_SCOPES, createStateBus, GLANCE_SCOPES, LIVE_SCOPES } from "./state-bus";

describe("state bus (BTL-242)", () => {
  it("listeners without scopes hear only data; old payloads count as data", () => {
    const bus = createStateBus();
    const heard: string[][] = [];
    bus.subscribe((s) => heard.push(s));
    bus.dispatch({ scopes: ["activity"] });
    bus.dispatch({ scopes: ["procs"] });
    expect(heard).toEqual([]);
    bus.dispatch(undefined);
    bus.dispatch({ scopes: ["activity", "data"] });
    expect(heard).toEqual([["data"], ["activity", "data"]]);
  });

  it("live listeners hear activity and procs; unsubscribe stops it", () => {
    const bus = createStateBus();
    let n = 0;
    const off = bus.subscribe(() => n++, LIVE_SCOPES);
    bus.dispatch({ scopes: ["procs"] });
    bus.dispatch({ scopes: ["activity"] });
    bus.dispatch({ scopes: ["messages"] });
    expect(n).toBe(2);
    off();
    bus.dispatch({ scopes: ["data"] });
    expect(n).toBe(2);
    expect(bus.size()).toBe(0);
  });

  it("output (a session only printed more) reaches the ticket glance, not the other live views", () => {
    const bus = createStateBus();
    let live = 0;
    let glance = 0;
    bus.subscribe(() => live++, LIVE_SCOPES);
    bus.subscribe(() => glance++, GLANCE_SCOPES);
    bus.dispatch({ scopes: ["output"] });
    bus.dispatch({ scopes: ["activity"] });
    expect(live).toBe(1);
    expect(glance).toBe(2);
  });

  it("views (a cached view changed after a database write) reaches only the live store, not data, live or glance listeners (BTL-298 follow-up 3)", () => {
    const bus = createStateBus();
    const n = { data: 0, live: 0, glance: 0, store: 0 };
    bus.subscribe(() => n.data++);
    bus.subscribe(() => n.live++, LIVE_SCOPES);
    bus.subscribe(() => n.glance++, GLANCE_SCOPES);
    bus.subscribe(() => n.store++, CACHED_VIEW_SCOPES);
    bus.dispatch({ scopes: ["views"] });
    expect(n).toEqual({ data: 0, live: 0, glance: 0, store: 1 });
    // live store 照样听 LIVE_SCOPES 的每一种。
    for (const s of LIVE_SCOPES) expect(CACHED_VIEW_SCOPES).toContain(s);
  });

  it("one throwing listener does not stop the others", () => {
    const bus = createStateBus();
    let n = 0;
    bus.subscribe(() => {
      throw new Error("x");
    });
    bus.subscribe(() => n++);
    const err = console.error;
    console.error = () => {};
    try {
      bus.dispatch({ scopes: ["data"] });
    } finally {
      console.error = err;
    }
    expect(n).toBe(1);
  });

  it("mobile (the phone bridge's own status) reaches only listeners that ask for it; the live store refetches nothing for it (BTL-302 review 2)", () => {
    const bus = createStateBus();
    const n = { data: 0, live: 0, glance: 0, store: 0, mobile: 0 };
    bus.subscribe(() => n.data++);
    bus.subscribe(() => n.live++, LIVE_SCOPES);
    bus.subscribe(() => n.glance++, GLANCE_SCOPES);
    bus.subscribe(() => n.store++, CACHED_VIEW_SCOPES);
    bus.subscribe(() => n.mobile++, ["mobile"]);
    for (let i = 0; i < 10; i++) bus.dispatch({ scopes: ["mobile"] });
    expect(n).toEqual({ data: 0, live: 0, glance: 0, store: 0, mobile: 10 });
    expect([...partsFor(["mobile"])]).toEqual([]);
    expect([...partsFor(["procs", "mobile"])]).toEqual(["now"]);
  });
});
