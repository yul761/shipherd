import { describe, expect, it, vi } from "vitest";
import type { SessionView } from "../../../shared/types";

vi.stubGlobal("window", { shipherd: { uiLanguage: "en" } });
const { S } = await import("../strings");
const { sessionTitle } = await import("./SessionParts");

const base = { firstPrompt: "do it", id: "s1", termId: null, wakeError: null } as unknown as SessionView;

describe("sessionTitle", () => {
  it("shows the first prompt and id", () => {
    expect(sessionTitle(base).split("\n")).toEqual(["do it", "s1"]);
  });
  it("adds why the last background resume failed", () => {
    expect(sessionTitle({ ...base, wakeError: "boom" }).split("\n")).toContain(S.wakeFailed("boom"));
  });
});
