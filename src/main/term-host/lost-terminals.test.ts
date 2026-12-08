import { describe, expect, it } from "vitest";
import { memDb } from "../test-utils";
import { SessionsRepo } from "../db/sessions-repo";
import { LostTerminals } from "./lost-terminals";
import { HOST_LOST_EXIT_CODE } from "./client";

function setup() {
  const db = memDb();
  const repo = new SessionsRepo(db);
  const mark = (id: string) => (db.prepare(`SELECT term_open_at AS t FROM sessions WHERE id = ?`).get(id) as { t: number | null }).t;
  for (const [id, at] of [["a", 1], ["b", 2], ["c", 3]] as const) {
    repo.insertIfAbsent({ id, ticketKey: null, cwd: "/w", origin: "shipherd", createdAt: at });
    repo.markTermOpen(id, at * 10);
  }
  return { repo, mark, lost: new LostTerminals(repo) };
}

describe("LostTerminals (BTL-300 pre-review S1)", () => {
  it("a terminal the host took down keeps its term-open mark; an ordinary exit clears it", () => {
    const { mark, lost } = setup();
    lost.exited("a", HOST_LOST_EXIT_CODE, { quitting: false });
    lost.exited("b", 0, { quitting: false });
    expect(mark("a")).toBe(10);
    expect(mark("b")).toBeNull();
  });

  it("host gave up, then Shipherd quits before anyone restarts it: next start still finds them, exactly once", () => {
    const { repo, lost } = setup();
    lost.exited("a", HOST_LOST_EXIT_CODE, { quitting: false });
    lost.exited("b", HOST_LOST_EXIT_CODE, { quitting: false });
    // 退出 Shipherd 时 c 还开着（照旧不清）。
    lost.exited("c", HOST_LOST_EXIT_CODE, { quitting: true });
    // 没人点「重新启动」，直接退出；下次启动换一个新的 LostTerminals（内存里的列表没了）。
    const next = new LostTerminals(repo);
    expect(repo.takeTermOpen()).toEqual(["a", "b", "c"]);
    expect(repo.takeTermOpen()).toEqual([]);
    expect(next.take()).toEqual([]);
  });

  it("when the host comes back, take hands over the lost ones once and clears their marks (the resume re-marks what it opens)", () => {
    const { repo, mark, lost } = setup();
    lost.exited("a", HOST_LOST_EXIT_CODE, { quitting: false });
    lost.exited("b", HOST_LOST_EXIT_CODE, { quitting: false });
    expect(lost.take()).toEqual(["a", "b"]);
    expect(lost.take()).toEqual([]);
    expect(mark("a")).toBeNull();
    expect(mark("b")).toBeNull();
    // c 没被宿主带走，标记不动。
    expect(mark("c")).toBe(30);
    // 恢复回来的终端开起来时重新标上；之后退出 Shipherd，下次启动只看到开着的这些。
    repo.markTermOpen("a", 100);
    expect(repo.takeTermOpen()).toEqual(["c", "a"]);
  });

  it("losses across two crashes before a restart are all handed over together, without duplicates", () => {
    const { lost } = setup();
    lost.exited("a", HOST_LOST_EXIT_CODE, { quitting: false });
    lost.exited("a", HOST_LOST_EXIT_CODE, { quitting: false });
    lost.exited("b", HOST_LOST_EXIT_CODE, { quitting: false });
    expect(lost.take()).toEqual(["a", "b"]);
  });

  it("while quitting, an exit neither clears the mark nor joins the list", () => {
    const { mark, lost } = setup();
    lost.exited("a", 0, { quitting: true });
    lost.exited("b", HOST_LOST_EXIT_CODE, { quitting: true });
    expect(mark("a")).toBe(10);
    expect(mark("b")).toBe(20);
    expect(lost.take()).toEqual([]);
  });
});
