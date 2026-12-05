import { describe, expect, it } from "vitest";
import type { MergeEvent, NowView } from "../../shared/types";
import { ViewCache } from "../diag/view-cache";
import { VIEW_KEYS } from "../diag/view-scopes";
import { MERGE_LIMIT, MERGE_WINDOW_MS, nowSource, recentMerges } from "./now-source";

describe("nowSource (BTL-302 review 1)", () => {
  it("the window and the phone bridge share one cached build; a new merge rebuilds it once", () => {
    let events: MergeEvent[] = [{ ticketKey: "A-1" } as unknown as MergeEvent];
    let builds = 0;
    const cache = new ViewCache({ now: () => 0 });
    const current = nowSource({
      merges: () => events,
      cached: (sig, build) => cache.getFor(VIEW_KEYS.now, sig, build),
      build: (m) => {
        builds++;
        return { merges: m } as unknown as NowView;
      },
    });
    const window = current;
    const phone = current;
    for (let i = 0; i < 5; i++) {
      window();
      phone();
    }
    expect(builds).toBe(1);
    events = [...events, { ticketKey: "A-2" } as unknown as MergeEvent];
    window();
    phone();
    expect(builds).toBe(2);
  });

  it("recentMerges asks for the last 7 days, at most 20", () => {
    const calls: [number, number][] = [];
    recentMerges({ recentEvents: (since, limit) => (calls.push([since, limit]), []) }, 1_000_000_000_000);
    expect(calls).toEqual([[1_000_000_000_000 - MERGE_WINDOW_MS, MERGE_LIMIT]]);
  });
});
