import { describe, expect, it } from "vitest";
import { pageChangedSignal, pageIdentity, refreshForPage } from "./page-refresh";

describe("pageChangedSignal (BTL-298: refresh at once on a page change)", () => {
  it("fires when the page or the thing it shows changes, not on the first page or a re-render of the same page", () => {
    const s = pageChangedSignal();
    expect(s.observe("home")).toBe(false);
    expect(s.observe("home")).toBe(false);
    expect(s.observe("ticket:A")).toBe(true);
    expect(s.observe("ticket:A")).toBe(false);
    expect(s.observe("ticket:B")).toBe(true);
    expect(s.observe("home")).toBe(true);
  });

  it("names a page by what it shows; landing details and nonces do not make it another page", () => {
    expect(pageIdentity({ page: "ticket", key: "BTL-1" })).toBe(pageIdentity({ page: "ticket", key: "BTL-1", landing: { owner: "idle", kind: "not_started" } }));
    expect(pageIdentity({ page: "ticket", key: "BTL-1" })).not.toBe(pageIdentity({ page: "ticket", key: "BTL-2" }));
    expect(pageIdentity({ page: "feature", id: 3, landingSeq: 1 })).toBe(pageIdentity({ page: "feature", id: 3, landingSeq: 2 }));
    expect(pageIdentity({ page: "feature", id: 3 })).not.toBe(pageIdentity({ page: "feature", id: 4 }));
    expect(pageIdentity({ page: "settings", nonce: 1 })).toBe(pageIdentity({ page: "settings", nonce: 2 }));
    expect(pageIdentity({ page: "home" })).not.toBe(pageIdentity({ page: "shipherd" }));
  });
});

describe("refreshForPage (BTL-298 follow-up 4: one fetch per page change)", () => {
  it("asks main to drop its cached views first, and only then reloads the global stores; the new page fetches its own data once on mount", async () => {
    const log: string[] = [];
    let done!: () => void;
    const p = refreshForPage({
      invalidate: () => (log.push("invalidate"), new Promise<void>((r) => (done = r))),
      reload: [() => log.push("live"), () => log.push("turn")],
    });
    expect(log).toEqual(["invalidate"]);
    done();
    await p;
    expect(log).toEqual(["invalidate", "live", "turn"]);
  });

  it("reloads nothing when main could not be asked (it is quitting)", async () => {
    const log: string[] = [];
    await refreshForPage({ invalidate: () => Promise.reject(new Error("gone")), reload: [() => log.push("live")] });
    expect(log).toEqual([]);
  });
});
