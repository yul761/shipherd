import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { defaultSavePath } from "./save-path";

describe("defaultSavePath", () => {
  it("uses Documents, falls back to home when Electron cannot resolve it, and to the bare name last", () => {
    expect(defaultSavePath(() => "/docs", "x.json")).toBe(join("/docs", "x.json"));
    const noDocs = (n: "documents" | "home") => {
      if (n === "documents") throw new Error("Failed to get 'documents' path");
      return "/home/me";
    };
    expect(defaultSavePath(noDocs, "x.json")).toBe(join("/home/me", "x.json"));
    expect(defaultSavePath(() => { throw new Error("no"); }, "x.json")).toBe("x.json");
  });
});
