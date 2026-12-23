import { describe, expect, it, vi } from "vitest";
import { openDatabase } from "../db/database";
import { TableWatch } from "../db/table-watch";
import { PageReads } from "../diag/page-reads";
import { tableChangePusher } from "../diag/table-push";
import { DailyBriefRepo } from "../db/brief-repo";
import { JobsRepo } from "../db/jobs-repo";
import { DailyBriefService, type DailyBriefDeps } from "./brief-service";

const at = (day: number, h: number) => new Date(2026, 11, day, h, 0).getTime();

function setup(o: Partial<DailyBriefDeps> = {}) {
  const db = openDatabase(":memory:");
  const repo = new DailyBriefRepo(db);
  const state = { now: at(23, 7), notify: false };
  const notify = vi.fn();
  const service = new DailyBriefService({
    repo,
    jobs: new JobsRepo(db),
    now: () => state.now,
    time: () => "08:00",
    notifyOn: () => state.notify,
    notify,
    items: () => [{ ticketKey: "A-1", pr: null, featureId: null, others: 0, since: state.now, turn: { owner: "you", kind: "merge", risk: null } }],
    features: () => [],
    tickets: () => [],
    asks: () => [],
    merged: () => [],
    sessions: () => [],
    prLookup: () => () => null,
    workflow: () => null,
    ...o,
  });
  return { db, repo, service, state, notify };
}

describe("DailyBriefService", () => {
  it("第一次打开就生成，到了设定时间再生成一次，之后不动", () => {
    const { service, repo, state } = setup();
    service.tick();
    expect(repo.get("2026-12-23")?.generatedAt).toBe(at(23, 7));
    state.now = at(23, 7) + 60_000;
    service.tick();
    expect(repo.get("2026-12-23")?.generatedAt).toBe(at(23, 7));
    state.now = at(23, 8);
    service.tick();
    expect(repo.get("2026-12-23")?.generatedAt).toBe(at(23, 8));
    state.now = at(23, 9);
    service.tick();
    expect(repo.get("2026-12-23")?.generatedAt).toBe(at(23, 8));
  });

  it("view：今天现算并存下，前几天读存档，超过 14 天的清掉", () => {
    const { service, state } = setup();
    state.now = at(1, 9);
    service.view();
    state.now = at(22, 9);
    service.view();
    state.now = at(23, 9);
    const v = service.view();
    expect(v.days).toEqual(["2026-12-23", "2026-12-22"]);
    expect(v.brief?.day).toBe("2026-12-23");
    expect(service.view("2026-12-22").brief?.generatedAt).toBe(at(22, 9));
    expect(service.view("2026-12-01").brief).toBeNull();
  });

  it("通知默认关；开着时有要处理的事一天只发一条", () => {
    const { service, state, notify } = setup();
    service.tick();
    expect(notify).not.toHaveBeenCalled();
    state.notify = true;
    state.now = at(23, 8);
    service.tick();
    state.now = at(23, 10);
    service.tick();
    service.view();
    expect(notify).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledWith(1);
  });

  it("当天的起点不随重算变：上一份超过 14 天被清掉以后也一样", () => {
    const { service, state } = setup();
    state.now = at(1, 9);
    service.view();
    state.now = at(23, 9);
    const first = service.view().brief?.since;
    expect(first).toBe(new Date(2026, 11, 9).getTime());
    expect(service.view().brief?.since).toBe(first);
  });

  it("通知和谁生成的无关：页面先算过也照发；设定时间之前不发", () => {
    const { service, state, notify } = setup();
    state.notify = true;
    state.now = at(23, 0);
    service.tick();
    expect(notify).not.toHaveBeenCalled();
    state.now = at(23, 8) + 1000;
    service.view();
    service.tick();
    expect(notify).toHaveBeenCalledTimes(1);
  });
});

it("现算并存档不会推界面：页面取一次不能引出下一次（BTL-319）", async () => {
  let changed: ReturnType<typeof tableChangePusher> = () => {};
  const watch = new TableWatch((t, i) => changed(t, i));
  const db = openDatabase(":memory:", { watch });
  const pages = new PageReads(watch);
  const push = vi.fn();
  changed = tableChangePusher({ cache: { invalidateTables: () => [] }, pages, push }) ;
  const service = new DailyBriefService({
    repo: new DailyBriefRepo(db), jobs: new JobsRepo(db), now: () => at(23, 9), time: () => "", notifyOn: () => false, notify: () => {},
    items: () => [], features: () => [], tickets: () => [], asks: () => [], merged: () => [], sessions: () => [], prLookup: () => () => null, workflow: () => null,
  });
  pages.run("brief:view", () => service.view());
  pages.run("brief:view", () => service.view());
  await new Promise((r) => setTimeout(r, 1200));
  expect(push).not.toHaveBeenCalled();
});
