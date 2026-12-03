import { lessonApplies } from "../../shared/lesson-scope";
import type { Lesson } from "../../shared/lessons";
import type { LessonsRepo } from "../db/lessons-repo";
import { rankLessons } from "./lesson-rank";

export { lessonApplies };

/**
 * 这些仓库（和它们所属产品）的已确认规矩里，适用于改动的文件的（设计 §0）：去掉 converted（已由检查管）和合并掉的，
 * 按和这次改动的相关度排（rankLessons）。不设上限：条数多时由调用方分批给模型（BTL-297）。
 */
export function relevantLessons(repo: LessonsRepo, slugs: readonly string[], files: readonly string[], diffText?: string): Lesson[] {
  const seen = new Set<number>();
  const all: Lesson[] = [];
  const productIds = new Set<number>();
  const add = (l: Lesson) => {
    if (seen.has(l.id) || l.mergedInto !== null || l.checkability === "converted") return;
    seen.add(l.id);
    if (lessonApplies(l, files)) all.push(l);
  };
  for (const slug of slugs) {
    for (const l of repo.lessons({ status: ["confirmed"], scope: { kind: "repo", slug } })) add(l);
    for (const p of repo.productsOf(slug)) productIds.add(p.id);
  }
  for (const productId of productIds) for (const l of repo.lessons({ status: ["confirmed"], scope: { kind: "product", productId } })) add(l);
  return rankLessons(all, { files, diffText }).map((r) => r.lesson);
}
