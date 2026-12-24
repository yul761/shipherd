import { describe, expect, it } from "vitest";
import { briefSources, type BriefSourceDeps } from "./brief-sources";

describe("brief evidence (BTL-318)", () => {
  const pr = (id: number, ticketKey: string) => ({ id, ticketKey, url: `https://github.com/o/r/pull/${id}`, slug: "o/r", headBranch: "b", ci: "passing" });
  const info = briefSources({
    prs: () => [pr(1, "A-1"), pr(2, "B-1")] as never,
    evidence: () => 3,
    dod: (key: string) => (key === "A-1" ? { met: 1, total: 2 } : { met: 0, total: 0 }),
  } as unknown as BriefSourceDeps).prLookup();

  it("judges a ticket with acceptance criteria item by item, and keeps the record count for one without", () => {
    expect(info("https://github.com/o/r/pull/1")).toEqual({ ci: "passing", evidence: { met: 1, total: 2 } });
    expect(info("https://github.com/o/r/pull/2")).toEqual({ ci: "passing", evidence: 3 });
  });
});
