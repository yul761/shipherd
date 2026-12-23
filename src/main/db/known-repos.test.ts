import { describe, expect, it } from "vitest";
import { openDatabase } from "./database";
import { ProductsRepo } from "./products-repo";
import { registerKnownRepos } from "./known-repos";

function setup() {
  const db = openDatabase(":memory:");
  const products = new ProductsRepo(db);
  const ticket = (key: string, path: string, archivedAt: number | null = null) => {
    db.prepare(`INSERT INTO tickets (key, title, status, repo_path, work_mode, branch, created_at, archived_at) VALUES (?, 't', 'active', ?, 'branch', 'b', 1, ?)`).run(key, path, archivedAt);
    db.prepare(`INSERT INTO ticket_repos (ticket_key, repo_path, work_mode, worktree_path, branch, created_at) VALUES (?, ?, 'branch', NULL, 'b', 1)`).run(key, path);
  };
  const feature = (path: string) => {
    db.prepare(`INSERT INTO features (id, name, workspace_dir, created_at) VALUES (1, 'f', '/w', 1)`).run();
    db.prepare(`INSERT INTO feature_repos (feature_id, repo_path, created_at) VALUES (1, ?, 1)`).run(path);
  };
  const slugs: Record<string, string> = { "/r/app": "o/app", "/r/app-2": "o/app", "/r/lib": "ghe.corp.com/o/lib", "/r/old": "o/old", "/r/gone": "o/gone" };
  const warmed: string[][] = [];
  const identity = {
    warm: async (paths: Iterable<string>) => void warmed.push([...paths]),
    resolve: (p: string) => (slugs[p] ? { slug: slugs[p] } : ({ reason: "no_remote" } as const)),
  };
  const run = () => registerKnownRepos({ db, products, identity, exists: (p) => p !== "/r/gone", now: () => 5 });
  return { db, products, ticket, feature, warmed, run };
}

describe("registerKnownRepos", () => {
  it("registers the repos of open tickets and features (fresh database)", async () => {
    const s = setup();
    s.ticket("T-1", "/r/app");
    s.ticket("T-2", "/r/old", 9);
    s.ticket("T-3", "/r/gone");
    s.ticket("T-4", "/r/no-remote");
    s.feature("/r/lib");
    await s.run();
    expect(s.products.repos()).toEqual([{ slug: "ghe.corp.com/o/lib", localPath: "/r/lib" }, { slug: "o/app", localPath: "/r/app" }]);
    expect(s.warmed).toHaveLength(1);
  });

  it("keeps a stored path while it is still in use and replaces it once it is not", async () => {
    const s = setup();
    s.products.register("o/app", "/r/app-2", 1);
    s.ticket("T-1", "/r/app");
    s.ticket("T-2", "/r/app-2");
    await s.run();
    expect(s.products.repo("o/app")?.localPath).toBe("/r/app-2");
    s.db.prepare(`UPDATE tickets SET archived_at = 2 WHERE key = 'T-2'`).run();
    await s.run();
    expect(s.products.repo("o/app")?.localPath).toBe("/r/app");
  });
});
