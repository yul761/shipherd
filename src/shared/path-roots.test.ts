import { describe, expect, it } from "vitest";
import { locateInRoots } from "./path-roots";

const roots = [
  { slug: "o/web", dirs: ["/wt/web"] },
  { slug: "o/api", dirs: ["/wt/api", "/wt/web/nested"] },
];

describe("locateInRoots", () => {
  it("picks the longest matching directory, after collapsing . and ..", () => {
    expect(locateInRoots("/wt/web/src/a.ts", roots, "linux")).toEqual({ slug: "o/web", rel: "src/a.ts" });
    expect(locateInRoots("/wt/web/nested/a.ts", roots, "linux")).toEqual({ slug: "o/api", rel: "a.ts" });
    expect(locateInRoots("/wt/web/../api/./a.ts", roots, "linux")).toEqual({ slug: "o/api", rel: "a.ts" });
    expect(locateInRoots("/elsewhere/a.ts", roots, "linux")).toBeNull();
    // 目录本身不算里面的文件。
    expect(locateInRoots("/wt/web", roots, "linux")).toBeNull();
  });

  it("ignores case on macOS and Windows, not on Linux, and reads backslashes as slashes", () => {
    expect(locateInRoots("/WT/Web/a.ts", roots, "darwin")).toEqual({ slug: "o/web", rel: "a.ts" });
    expect(locateInRoots("/WT/Web/a.ts", roots, "linux")).toBeNull();
    expect(locateInRoots("C:\\wt\\web\\a.ts", [{ slug: "o/web", dirs: ["c:/wt/web"] }], "win32")).toEqual({ slug: "o/web", rel: "a.ts" });
  });
});
