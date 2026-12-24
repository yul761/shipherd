import { describe, expect, it } from "vitest";
import { TicketPrsRepo } from "../db/ticket-prs-repo";
import { TicketsRepo } from "../db/tickets-repo";
import { memDb } from "../test-utils";
import { DodRepo } from "./dod-repo";
import { DodService } from "./dod-service";
import { EvidenceRepo } from "./evidence-repo";

describe("DodService", () => {
  const pr = { slug: "o/a", headBranch: "b", headSha: "h2", state: "open" as const, readGoneAt: null, readRetryAt: null };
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

  /** 真的 ticket_prs 表：刚关联、还没读到的 PR 没有 head。 */
  function linked() {
    const db = memDb();
    new TicketsRepo(db).insert({ key: "T-1", title: "t", status: "active", statusManual: null, createdAt: 1, archivedAt: null });
    const prs = new TicketPrsRepo(db);
    const evidence = new EvidenceRepo(db);
    const s = new DodService({ dod: new DodRepo(db), evidence, prs, now: () => 100, changed: () => undefined });
    s.edit("T-1", { add: ["one"] });
    const prove = (slug: string, branch: string, headSha: string) =>
      evidence.add({ prId: null, ticketKey: "T-1", sessionId: "s", target: { repoSlug: slug, branch, headSha }, kind: "ui", category: null, name: "p", command: null, claimed: null, summary: "", createdAt: 200, dodId: s.view("T-1").items[0].id, image: "x" });
    const link = (slug: string, number: number, headBranch: string | null) =>
      prs.link({ ticketKey: "T-1", url: `https://github.com/${slug}/pull/${number}`, slug, repoId: null, number, headBranch, state: "open", source: "handoff", linkedAt: 1 }).pr;
    return { s, prs, prove, link, met: () => s.view("T-1").met };
  }
  it("a just-linked PR blocks its repository's evidence until it has been read (BTL-323)", () => {
    const t = linked();
    t.prove("o/a", "b", "h1");
    expect(t.met()).toBe(1);
    const pr = t.link("o/a", 1, "b");
    expect(pr.headSha).toBeNull();
    expect(t.met()).toBe(0);
    t.prs.update(pr.id, { headSha: "h1", checkedAt: 5 });
    expect(t.met()).toBe(1);
  });
  it("a linked PR that turned out not to exist does not block anything (BTL-323)", () => {
    const t = linked();
    t.prove("o/a", "b", "h1");
    t.prs.update(t.link("o/a", 404, null).id, { readGoneAt: 9 });
    expect(t.met()).toBe(1);
  });
  it("a closed PR's evidence stops counting while another repository's PR is open (BTL-323)", () => {
    const t = linked();
    t.prove("o/api", "b", "a1");
    t.prs.update(t.link("o/app", 1, "b").id, { headSha: "h1", checkedAt: 5 });
    const api = t.link("o/api", 2, "b");
    t.prs.update(api.id, { headSha: "a1", checkedAt: 5 });
    expect(t.met()).toBe(1);
    t.prs.update(api.id, { state: "closed" });
    expect(t.met()).toBe(0);
  });
  it("an open PR Shipherd gave up reading does not outrank a merged one, but alone it still decides (BTL-323)", () => {
    for (const lost of [{ headSha: "h1", checkedAt: 5, readGoneAt: 9 }, { readRetryAt: 9 }]) {
      const t = linked();
      t.prove("o/a", "b2", "h2");
      const old = t.link("o/a", 1, "b1");
      t.prs.update(old.id, lost);
      expect(t.met()).toBe(0);
      t.prs.update(t.link("o/a", 2, "b2").id, { headSha: "h2", checkedAt: 5, state: "merged" });
      expect(t.met()).toBe(1);
    }
  });
  it("a draft Shipherd closed itself is not an abandoned PR (BTL-323)", () => {
    const t = linked();
    t.prove("o/a", "b", "h1");
    const pr = t.link("o/a", 1, "b");
    t.prs.update(pr.id, { headSha: "h1", checkedAt: 5, state: "closed" });
    expect(t.met()).toBe(0);
    t.prs.markShipherdClosed(pr.url, 6);
    expect(t.met()).toBe(1);
  });
});
