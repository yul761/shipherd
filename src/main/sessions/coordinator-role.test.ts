import { describe, expect, it } from "vitest";
import { memDb } from "../test-utils";
import { SessionsRepo } from "../db/sessions-repo";
import { currentCoordinator, type CoordinatorDeps } from "./coordinator-role";

function setup() {
  const db = memDb();
  db.prepare(`INSERT INTO features (id, name, workspace_dir, created_at) VALUES (1, 'f', '/w', 1)`).run();
  const sessions = new SessionsRepo(db);
  const open = new Set<string>();
  const sleeping = new Set<string>();
  const typed = new Map<string, number>();
  const deps: CoordinatorDeps = {
    sessions,
    termOf: (id) => {
      for (const t of open) if (sessions.head(t)?.id === id) return t;
      return null;
    },
    hibernated: (id) => sleeping.has(id),
    lastUserInputAt: (t) => typed.get(t) ?? 0,
  };
  const add = (id: string, createdAt: number, o: { origin?: "shipherd" | "discovered"; shipherd?: boolean } = {}) =>
    sessions.insertIfAbsent({
      id, ticketKey: null, cwd: "/w", origin: o.origin ?? "shipherd", createdAt, lastActivityAt: createdAt,
      coordinator: !o.shipherd, featureId: o.shipherd ? null : 1, shipherd: o.shipherd,
    });
  const current = () => currentCoordinator(deps, "epic:1")?.id ?? null;
  return { sessions, open, sleeping, typed, deps, add, current };
}

describe("currentCoordinator (BTL-313)", () => {
  it("a newly opened coordinator takes over from one still open that was typed into earlier", () => {
    const w = setup();
    w.add("a", 100);
    w.open.add("a");
    w.typed.set("a", 150);
    w.add("b", 200);
    w.open.add("b");
    expect(w.current()).toBe("b");
  });

  it("typing into the old one again makes it current", () => {
    const w = setup();
    w.add("a", 100);
    w.add("b", 200);
    w.open.add("a").add("b");
    w.typed.set("a", 300);
    expect(w.current()).toBe("a");
  });

  it("an open one beats a newer closed one; a hibernated one counts as open", () => {
    const w = setup();
    w.add("a", 100);
    w.add("b", 200);
    w.open.add("a");
    expect(w.current()).toBe("a");
    w.open.clear();
    w.sleeping.add("a");
    expect(w.current()).toBe("a");
  });

  it("an open one stays current over a newer hibernated one", () => {
    const w = setup();
    w.add("a", 100);
    w.add("b", 200);
    w.open.add("a");
    w.sleeping.add("b");
    expect(w.current()).toBe("a");
  });

  it("with none open: the most recently active one Shipherd started, not a claude run outside Shipherd", () => {
    const w = setup();
    w.add("a", 100);
    w.add("x", 200, { origin: "discovered" });
    expect(w.current()).toBe("a");
  });

  it("an in-place /clear (Shipherd's refresh) keeps the chain's age, so it does not jump ahead of a newer coordinator", () => {
    const w = setup();
    w.add("a", 100);
    w.add("b", 200);
    w.add("a2", 300);
    w.sessions.setReplacedBy("a", "a2", "clear");
    w.open.add("a").add("b");
    expect(w.current()).toBe("b");
  });

  it("dismissed and replaced ones never are; no coordinator at all is null", () => {
    const w = setup();
    w.add("a", 100);
    w.sessions.dismiss("a");
    expect(w.current()).toBeNull();
  });

  it("the global coordinator is its own role", () => {
    const w = setup();
    w.add("g1", 100, { shipherd: true });
    w.add("g2", 200, { shipherd: true });
    w.open.add("g1").add("g2");
    expect(currentCoordinator(w.deps, "shipherd")?.id).toBe("g2");
  });
});
