// 把开着的 ticket、epic 用到的仓库登记进 lesson_repos：「按仓库设置」的下拉框和打开 PR 链接的主机白名单都读这张表。
import { existsSync } from "node:fs";
import type { Db } from "./database";
import type { ProductsRepo } from "./products-repo";

export interface KnownReposDeps {
  db: Db;
  products: ProductsRepo;
  identity: { warm(paths: Iterable<string>): Promise<void>; resolve(path: string): { slug: string } | { reason: string } };
  exists?: (path: string) => boolean;
  now: () => number;
}

export async function registerKnownRepos(d: KnownReposDeps): Promise<void> {
  const paths = (
    d.db
      .prepare(
        `SELECT tr.repo_path FROM ticket_repos tr JOIN tickets t ON t.key = tr.ticket_key WHERE t.archived_at IS NULL
         UNION SELECT fr.repo_path FROM feature_repos fr JOIN features f ON f.id = fr.feature_id WHERE f.archived_at IS NULL`,
      )
      .all() as { repo_path: string }[]
  ).map((r) => r.repo_path);
  // 仓库身份先在后台查好（BTL-275）：下面的 resolve 就不在主线程同步起 git。
  await d.identity.warm(paths);
  const exists = d.exists ?? existsSync;
  const candidates = new Map<string, string[]>();
  for (const path of paths) {
    if (!exists(path)) continue;
    const r = d.identity.resolve(path);
    if ("slug" in r) (candidates.get(r.slug) ?? candidates.set(r.slug, []).get(r.slug)!).push(path);
  }
  for (const [slug, found] of candidates) {
    const stored = d.products.repo(slug);
    // 已存的路径还在用就不动。
    if (!stored || !found.includes(stored.localPath)) d.products.register(slug, found[0]!, d.now());
  }
}
