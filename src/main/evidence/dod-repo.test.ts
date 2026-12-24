import { describe, expect, it } from "vitest";
import { memDb } from "../test-utils";
import { DodRepo } from "./dod-repo";
import { EvidenceRepo } from "./evidence-repo";

describe("DodRepo", () => {
  it("adds items in order with stable ids, edits them and removes them without deleting rows", () => {
    const db = memDb();
    const repo = new DodRepo(db);
    repo.add("T-1", ["a", "b"], 10);
    repo.add("T-1", ["c"], 20);
    repo.add("T-2", ["other"], 20);
    const [a, b, c] = repo.list("T-1");
    expect([a.text, b.text, c.text, a.updatedAt]).toEqual(["a", "b", "c", 10]);
    expect(repo.update("T-1", a.id, "a2", 30)).toBe(true);
    expect(repo.update("T-2", a.id, "x", 30)).toBe(false);
    expect(repo.remove("T-1", b.id, 40)).toBe(true);
    expect(repo.remove("T-1", b.id, 41)).toBe(false);
    expect(repo.list("T-1")).toEqual([{ id: a.id, text: "a2", updatedAt: 30 }, { id: c.id, text: "c", updatedAt: 20 }]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM ticket_dod").get()).toEqual({ n: 4 });
  });
  it("keeps updatedAt when the text does not change", () => {
    const repo = new DodRepo(memDb());
    repo.add("T-1", ["a"], 10);
    const [a] = repo.list("T-1");
    expect(repo.update("T-1", a.id, "a", 99)).toBe(true);
    expect(repo.list("T-1")[0].updatedAt).toBe(10);
  });
});

describe("EvidenceRepo DoD columns", () => {
  it("stores which item a piece of evidence is for and the stored screenshot, and reads one back by id", () => {
    const repo = new EvidenceRepo(memDb());
    const base = { prId: null, ticketKey: "T-1", sessionId: "s", target: { repoSlug: "o/a", branch: "b", headSha: "h" }, kind: "ui" as const, category: null, name: "/p.png", command: null, claimed: null, summary: "", createdAt: 1 };
    const id = repo.add({ ...base, dodId: 3, image: "x.png" });
    const plain = repo.add(base);
    expect(repo.get(id)).toMatchObject({ dodId: 3, image: "x.png" });
    expect(repo.get(plain)).toMatchObject({ dodId: null, image: null });
    expect(repo.get(999)).toBeNull();
  });
});
