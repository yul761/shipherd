// 产品分组和登记过的仓库（lesson_products、lesson_product_repos、lesson_repos 三张表；表名是历史的）。
// 工作流程、PR 规则、大脑、效果页按它判断仓库属于哪个产品。
import type { Db } from "./database";

export interface ProductView {
  id: number;
  name: string;
  slugs: string[];
}

export class ProductsRepo {
  constructor(private readonly db: Db) {}

  repos(): { slug: string; localPath: string }[] {
    return (this.db.prepare(`SELECT slug, local_path FROM lesson_repos ORDER BY slug`).all() as { slug: string; local_path: string }[]).map((r) => ({ slug: r.slug, localPath: r.local_path }));
  }

  repo(slug: string): { slug: string; localPath: string } | null {
    const r = this.db.prepare(`SELECT slug, local_path FROM lesson_repos WHERE slug = ?`).get(slug) as { slug: string; local_path: string } | undefined;
    return r ? { slug: r.slug, localPath: r.local_path } : null;
  }

  register(slug: string, localPath: string, now: number): void {
    this.db
      .prepare(`INSERT INTO lesson_repos (slug, local_path, created_at) VALUES (?, ?, ?) ON CONFLICT (slug) DO UPDATE SET local_path = excluded.local_path`)
      .run(slug, localPath, now);
  }

  products(): ProductView[] {
    const rows = this.db.prepare(`SELECT id, name FROM lesson_products ORDER BY name`).all() as { id: number; name: string }[];
    return rows.map((p) => this.view(Number(p.id), p.name));
  }

  product(id: number): ProductView | null {
    const r = this.db.prepare(`SELECT id, name FROM lesson_products WHERE id = ?`).get(id) as { id: number; name: string } | undefined;
    return r ? this.view(Number(r.id), r.name) : null;
  }

  productsOf(slug: string): ProductView[] {
    const rows = this.db
      .prepare(`SELECT p.id, p.name FROM lesson_products p JOIN lesson_product_repos pr ON pr.product_id = p.id WHERE pr.repo_slug = ? ORDER BY p.name`)
      .all(slug) as { id: number; name: string }[];
    return rows.map((p) => this.view(Number(p.id), p.name));
  }

  private view(id: number, name: string): ProductView {
    const slugs = (this.db.prepare(`SELECT repo_slug FROM lesson_product_repos WHERE product_id = ? ORDER BY repo_slug`).all(id) as { repo_slug: string }[]).map((r) => r.repo_slug);
    return { id, name, slugs };
  }
}
