import { describe, expect, it } from "vitest";
import { capModel, capModelArgs, nextUnderDefault, chosenModel } from "./default-model";

describe("capModel", () => {
  it("keeps the request when there is no default", () => {
    expect(capModel("opus", "")).toBe("opus");
    expect(capModel(null, "")).toBeNull();
    expect(capModel(undefined, "")).toBeNull();
  });
  it("uses the default when nothing is requested", () => {
    expect(capModel(null, "sonnet")).toBe("sonnet");
    expect(capModel(undefined, "claude-sonnet-5-6")).toBe("claude-sonnet-5-6");
  });
  it("lowers a higher request to the default and keeps a lower one", () => {
    expect(capModel("opus", "sonnet")).toBe("sonnet");
    expect(capModel("claude-opus-5-6", "sonnet")).toBe("sonnet");
    expect(capModel("fable", "opus")).toBe("opus");
    expect(capModel("haiku", "sonnet")).toBe("haiku");
    expect(capModel("sonnet", "opus")).toBe("sonnet");
  });
  it("falls back to the default when the two cannot be compared", () => {
    expect(capModel("glm-5", "sonnet")).toBe("sonnet");
    expect(capModel("opus", "glm-5")).toBe("glm-5");
    expect(capModel("glm-5", "glm-5")).toBe("glm-5");
  });
});

describe("chosenModel", () => {
  it("reads what /model printed", () => {
    expect(chosenModel("Set model to `Opus 5.6`")).toEqual({ model: "opus" });
    expect(chosenModel("Set model to \u001b[1mSonnet 5.6\u001b[22m and saved as your default for new sessions")).toEqual({ model: "sonnet" });
    expect(chosenModel("Set model to claude-haiku-5-5")).toEqual({ model: "haiku" });
    expect(chosenModel("Set model to glm-5")).toEqual({ model: "glm-5" });
    expect(chosenModel("Set model to Default (Opus 5.6)")).toEqual({ model: null });
  });
  it("ignores everything else", () => {
    expect(chosenModel("Kept model as `Opus 5.5`")).toBeNull();
    expect(chosenModel("Set model to something we cannot read!")).toBeNull();
  });
});

describe("default model: forks, limit switches and versions", () => {
  it("caps the model in arguments copied from another launch", () => {
    expect(capModelArgs(["--resume", "a"], "sonnet")).toEqual(["--model", "sonnet", "--resume", "a"]);
    expect(capModelArgs(["--model", "opus", "-p"], "sonnet")).toEqual(["--model", "sonnet", "-p"]);
    expect(capModelArgs(["--model", "opus"], "")).toEqual(["--model", "opus"]);
    expect(capModelArgs(["-p"], "")).toEqual(["-p"]);
  });

  it("never switches above the default after a limit", () => {
    const chain: Record<string, string | null> = { sonnet: "opus", opus: "haiku", haiku: null };
    const next = (m: string | null) => chain[m ?? "sonnet"] ?? null;
    expect(nextUnderDefault("sonnet", next, "sonnet")).toBe("haiku");
    expect(nextUnderDefault("sonnet", next, "")).toBe("opus");
    expect(nextUnderDefault("haiku", next, "sonnet")).toBeNull();
  });

  it("uses the named version for the same family, and keeps the 1M window of a /model pick", () => {
    expect(capModel("sonnet", "claude-sonnet-5-5")).toBe("claude-sonnet-5-5");
    expect(chosenModel("Set model to Sonnet 5.6 (1M context)")).toEqual({ model: "sonnet[1m]" });
  });
});
