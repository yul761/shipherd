import { describe, expect, it } from "vitest";
import { pageChangedSignal, pageIdentity } from "./page-refresh";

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
    expect(pageIdentity({ page: "home" })).not.toBe(pageIdentity({ page: "all" }));
  });
});
