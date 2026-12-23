import { describe, expect, it } from "vitest";
import { sessionRepoId } from "./session-repo";

const repos = [{ id: 1, repoPath: "/r/app", worktreePath: null }, { id: 2, repoPath: "/r/other", worktreePath: null }];

describe("sessionRepoId", () => {
  it("places a session with no repo id by its cwd", () => {
    expect(sessionRepoId({ repoId: null, cwd: "/r/app/sub" }, repos)).toBe(1);
    expect(sessionRepoId({ repoId: null, cwd: "/elsewhere" }, repos)).toBeNull();
  });
  it("places a cwd after collapsing ../ and never falls back to a lone repo when it is outside every root", () => {
    expect(sessionRepoId({ repoId: null, cwd: "/r/app/../other" }, repos)).toBe(2);
    expect(sessionRepoId({ repoId: null, cwd: "/r/app/../../elsewhere" }, [repos[0]!])).toBeNull();
    expect(sessionRepoId({ repoId: null, cwd: "/R/APP/sub" }, [repos[0]!], "darwin")).toBe(1);
    expect(sessionRepoId({ repoId: null, cwd: "/R/APP" }, [repos[0]!], "linux")).toBeNull();
  });
});
