import { describe, expect, it } from "vitest";
import { memDb } from "../test-utils";
import { DodRepo } from "./dod-repo";
import { DodService } from "./dod-service";
import { EvidenceRepo } from "./evidence-repo";

describe("DodService", () => {
  const pr = { slug: "o/a", headBranch: "b", headSha: "h2", state: "open" as const };
  function setup() {
    const db = memDb();
    const dod = new DodRepo(db);
    const evidence = new EvidenceRepo(db);
    const prs = [pr, { ...pr, headSha: "h1", state: "merged" as const }, { ...pr, headSha: "dead", state: "closed" as const }];
    let changes = 0;
    const s = new DodService({ dod, evidence, prs: { byTicket: () => prs }, now: () => 100, changed: () => void changes++ });
    const add = (headSha: string, dodId: number) => evidence.add({ prId: null, ticketKey: "T-1", sessionId: "s", target: { repoSlug: "o/a", branch: "b", headSha }, kind: "ui", category: null, name: "p", command: null, claimed: null, summary: "", createdAt: 200, dodId, image: "x" });
    return { s, add, changes: () => changes };
  }

  it("judges against the current head of the ticket's PRs, ignoring closed ones", () => {
    const t = setup();
    expect(t.s.edit("T-1", { add: ["one"] })).toBeNull();
    const id = t.s.view("T-1").items[0].id;
    t.add("h1", id);
    expect(t.s.view("T-1").items[0]).toMatchObject({ met: false, stale: true });
    expect(t.s.missing("T-1")).toMatchObject({ met: 0, total: 1 });
    t.add("h2", id);
    expect(t.s.missing("T-1")).toBeNull();
  });
  it("is silent for tickets without criteria", () => {
    expect(setup().s.missing("T-9")).toBeNull();
  });
  it("applies an edit as a whole or not at all", () => {
    const t = setup();
    t.s.edit("T-1", { add: ["one", "two"] });
    const [a, b] = t.s.view("T-1").items;
    expect(t.s.edit("T-1", { update: [{ id: a.id, text: "uno" }], remove: [999] })).toEqual({ unknown: [999] });
    expect(t.s.view("T-1").items.map((i) => i.text)).toEqual(["one", "two"]);
    expect(t.s.edit("T-1", { update: [{ id: a.id, text: "uno" }], remove: [b.id], add: ["three"] })).toBeNull();
    expect(t.s.view("T-1").items.map((i) => i.text)).toEqual(["uno", "three"]);
    expect(t.changes()).toBe(2);
  });
});
