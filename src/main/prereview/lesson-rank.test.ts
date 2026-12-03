import { describe, expect, it } from "vitest";
import { memDb } from "../test-utils";
import { LessonsRepo } from "../db/lessons-repo";
import { batchesOf, layersOf, PRE_REVIEW_BATCH, rankLessons, termsOf, type RankLesson } from "./lesson-rank";
import { relevantLessons } from "./lessons";

const l = (id: number, text: string, o: Partial<RankLesson> = {}): RankLesson => ({ id, text, hits: 1, lastSeenAt: 0, scopeLayer: null, ...o });
const ids = (r: { lesson: { id: number } }[]) => r.map((x) => x.lesson.id);

describe("termsOf", () => {
  it("splits camelCase, snake_case, kebab-case and dotted names, lowercases, and drops short and common words", () => {
    const t = termsOf("用 shareOriginalFileIds 前先校验；delete_redaction_data 和 redaction-service 的 app.controllers; the id");
    expect([...t]).toEqual(expect.arrayContaining(["shareoriginalfileids", "share", "original", "delete_redaction_data", "redaction", "redaction-service", "service", "controllers"]));
    expect(t.has("the")).toBe(false);
    expect(t.has("id")).toBe(false);
  });
});

describe("layersOf", () => {
  it("names the layers the changed files belong to", () => {
    expect([...layersOf(["web/components/Button.tsx"])]).toEqual(["ui"]);
    expect(layersOf(["svc/tests_integration/test_x.py", "svc/app/datastore/daos/a.py", "svc/app/controllers/x.py", "docs/a.md"])).toEqual(new Set(["test", "db", "api", "docs"]));
  });
});

describe("rankLessons", () => {
  it("keeps every rule; rules reviewers raised more often come first, then rules naming identifiers in the change, then the layer", () => {
    const lessons = [
      l(1, "Keep components small"),
      l(2, "Validate shareOriginalFileIds as UUIDs before use"),
      l(3, "Sort imports", { hits: 7 }),
      l(4, "Tests go in tests_unit", { scopeLayer: "api" }),
    ];
    const r = rankLessons(lessons, { files: ["web/app/share/actions.ts"], diffText: "+++ b/web/app/share/actions.ts\n+  const ids = input.shareOriginalFileIds;\n context line shareOriginalFileIds" });
    // 4 的层（api）和改动对不上，和 1 同分，按 id。
    expect(ids(r)).toEqual([3, 2, 1, 4]);
    expect(r.find((x) => x.lesson.id === 2)!.parts.terms).toBeGreaterThan(0);
  });
  it("only counts identifiers on changed lines, not on context lines or file headers", () => {
    const lessons = [l(1, "Never log customerSecret"), l(2, "Other rule")];
    const ctx = { files: ["a.ts"], diffText: "--- a/customerSecret.ts\n+++ b/customerSecret.ts\n context customerSecret\n+const x = 1;" };
    expect(rankLessons(lessons, ctx).find((x) => x.lesson.id === 1)!.parts.terms).toBe(0);
  });
  it("matches the rule's layer to the files", () => {
    const r = rankLessons([l(1, "a", { scopeLayer: "db" }), l(2, "b", { scopeLayer: "ui" })], { files: ["svc/migrations/001.sql"] });
    expect(ids(r)).toEqual([1, 2]);
    expect(r[0]!.parts.layer).toBe(true);
  });
  it("breaks ties by hits, then last seen, then id", () => {
    const r = rankLessons([l(3, "x", { lastSeenAt: 5 }), l(1, "x", { lastSeenAt: 5 }), l(2, "x", { lastSeenAt: 9 })], { files: ["a.ts"] });
    expect(ids(r)).toEqual([2, 1, 3]);
  });
  it("a word every candidate rule mentions adds little; a rare one adds more", () => {
    const lessons = [l(1, "component rule one"), l(2, "component rule two renderQueue"), l(3, "component rule three")];
    const r = rankLessons(lessons, { files: ["a.ts"], diffText: "+component renderQueue" });
    expect(ids(r)[0]).toBe(2);
  });
});

describe("batchesOf", () => {
  it("cuts in order into batches of at most the size, and always yields one batch", () => {
    const xs = Array.from({ length: 170 }, (_, i) => i);
    const b = batchesOf(xs);
    expect(PRE_REVIEW_BATCH).toBe(80);
    expect(b.map((x) => x.length)).toEqual([80, 80, 10]);
    expect(b.flat()).toEqual(xs);
    expect(batchesOf([])).toEqual([[]]);
    expect(batchesOf([1, 2, 3], 0)).toEqual([[1], [2], [3]]);
  });
});

describe("relevantLessons", () => {
  function seed() {
    const db = memDb();
    const repo = new LessonsRepo(db);
    repo.upsertRepo("acme/web", "", 1);
    repo.upsertRepo("acme/api", "", 1);
    const add = (slug: string, text: string, fields: Parameters<LessonsRepo["setFields"]>[1] = {}, status: "confirmed" | "pending" = "confirmed") => {
      const id = repo.addLesson({ scope: { kind: "repo", slug }, text, why: "w", at: 1, source: { prNumber: 1, url: null, slug, runId: null } });
      repo.setFields(id, fields, 1);
      repo.setStatus(id, status, 1);
      return id;
    };
    return { repo, add };
  }
  it("returns every confirmed rule that applies to the files, ranked, with no cap; skips other repos, pending, converted and out-of-scope rules", () => {
    const { repo, add } = seed();
    const many = Array.from({ length: 320 }, (_, i) => add("acme/web", `general rule ${i}`));
    const hot = add("acme/web", "Validate renderQueue inputs", { scopeGlobs: ["src/**"] });
    add("acme/web", "pending rule", {}, "pending");
    add("acme/web", "converted rule", { checkability: "converted" });
    add("acme/web", "python only", { scopeLang: "py" });
    add("acme/web", "docs only", { scopeGlobs: ["docs/**"] });
    add("acme/api", "other repo");
    const out = relevantLessons(repo, ["acme/web"], ["src/queue.ts"], "+++ b/src/queue.ts\n+renderQueue.push(x)");
    expect(out).toHaveLength(321);
    expect(out[0]!.id).toBe(hot);
    expect(new Set(out.map((x) => x.id))).toEqual(new Set([...many, hot]));
  });
  it("no changed files: no rules", () => {
    const { repo, add } = seed();
    add("acme/web", "x");
    expect(relevantLessons(repo, ["acme/web"], [])).toEqual([]);
  });
});
