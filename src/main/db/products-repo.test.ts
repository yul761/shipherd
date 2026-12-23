import { describe, expect, it } from "vitest";
import { memDb } from "../test-utils";
import { ProductsRepo } from "./products-repo";

describe("ProductsRepo", () => {
  it("reads products and repos from an existing database", () => {
    const db = memDb();
    db.exec(`INSERT INTO lesson_repos (slug, local_path, created_at) VALUES ('o/a', '/a', 1), ('o/b', '/b', 1);
      INSERT INTO lesson_products (id, name, created_at) VALUES (1, 'Shop', 1);
      INSERT INTO lesson_product_repos (product_id, repo_slug) VALUES (1, 'o/b'), (1, 'o/a');`);
    const repo = new ProductsRepo(db);
    const shop = { id: 1, name: "Shop", slugs: ["o/a", "o/b"] };
    expect(repo.products()).toEqual([shop]);
    expect(repo.product(1)).toEqual(shop);
    expect(repo.product(2)).toBeNull();
    expect(repo.productsOf("o/b")).toEqual([shop]);
    expect(repo.repos()).toEqual([{ slug: "o/a", localPath: "/a" }, { slug: "o/b", localPath: "/b" }]);
    expect(repo.repo("o/x")).toBeNull();
  });
});
