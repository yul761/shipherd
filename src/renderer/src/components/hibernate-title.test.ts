// 休眠 session 按钮的提示（BTL-290）：为送消息叫醒在排队、或者因为内存不叫的，说清楚为什么还没醒，点开就醒。
import { describe, expect, it, vi } from "vitest";
import type { SessionView } from "../../../shared/types";

vi.mock("../api", () => ({ api: {} }));
const { sessionTitle } = await import("./HibernateParts");
const { S } = await import("../strings");

const base = { firstPrompt: "do it", id: "s1", termId: null, hibernatedAt: 1, hibernateReason: "pressure", wakeError: null } as unknown as SessionView;

describe("sessionTitle wake hold (BTL-290)", () => {
  it("says why a hibernated session with waiting messages is not woken yet", () => {
    for (const hold of ["queued", "memory", "max_running", "pressure", "pressure_recent"] as const) {
      expect(sessionTitle({ ...base, wakeHold: hold }).split("\n")).toContain(S.hib.held[hold]);
    }
  });

  it("says nothing extra without a hold, or once the session is open", () => {
    expect(sessionTitle({ ...base, wakeHold: null }).split("\n")).toHaveLength(3);
    expect(sessionTitle({ ...base, termId: "t1", wakeHold: "memory" }).split("\n")).toEqual(["do it", "s1"]);
  });
});
