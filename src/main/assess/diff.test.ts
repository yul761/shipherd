import { describe, expect, it } from "vitest";
import { filesFromCompare, localChangedFiles, parseNumstatZ } from "./diff";

describe("changed files", () => {
  it("parses numstat -z including renames and binaries, with / paths", () => {
    expect(parseNumstatZ("3\t1\tsrc\\a.ts\0-\t-\timg.png\x000\t0\t\0old.ts\0new.ts\0")).toEqual([
      { path: "src/a.ts", added: 3, deleted: 1, binary: false },
      { path: "img.png", added: 0, deleted: 0, binary: true },
      { path: "new.ts", added: 0, deleted: 0, binary: false },
    ]);
  });

  it("falls back from origin/<base> to <base> and returns null when neither resolves", async () => {
    const run = async (_: string, a: string[]) => {
      if (a[0] === "merge-base") { if (a[2] === "origin/main") throw new Error("no"); return "mb"; }
      return "1\t0\ta.ts\0";
    };
    expect(await localChangedFiles("/w", "s1", "main", run)).toEqual([{ path: "a.ts", added: 1, deleted: 0, binary: false }]);
    expect(await localChangedFiles("/w", "s1", "main", async () => { throw new Error("x"); })).toBeNull();
  });

  it("counts lines from GitHub compare patches; an empty patch is binary", () => {
    expect(filesFromCompare([{ filename: "a.ts", patch: "--- a\n+++ b\n+x\n+y\n-z" }, { filename: "b.png", patch: "" }])).toEqual([
      { path: "a.ts", added: 2, deleted: 1, binary: false },
      { path: "b.png", added: 0, deleted: 0, binary: true },
    ]);
  });
});
