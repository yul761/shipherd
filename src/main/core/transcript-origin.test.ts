import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { derivedFrom, findCleared } from "./transcript-origin";

const dir = mkdtempSync(join(tmpdir(), "origin-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const line = (from: string, via: string) =>
  `{"type":"mode"}\n${JSON.stringify({ type: "derived-from", v: 1, sessionId: "x", sessions: [{ type: "claude_code_session", id: from, via }] })}\n{"type":"user"}\n`;

describe("transcript origin (BTL-313)", () => {
  it("reads the /clear origin from the head of a transcript; anything else is empty", () => {
    writeFileSync(join(dir, "new.jsonl"), line("old", "clear"));
    writeFileSync(join(dir, "forked.jsonl"), line("old", "fork"));
    expect(derivedFrom(join(dir, "new.jsonl"))).toEqual(["old"]);
    expect(derivedFrom(join(dir, "forked.jsonl"))).toEqual([]);
    expect(derivedFrom(join(dir, "missing.jsonl"))).toEqual([]);
  });

  it("finds the transcript a session was cleared into, among those written since", async () => {
    writeFileSync(join(dir, "old.jsonl"), "{}\n");
    writeFileSync(join(dir, "new.jsonl"), line("old", "clear"));
    expect(await findCleared(join(dir, "old.jsonl"), "old", 0)).toBe("new");
    expect(await findCleared(join(dir, "old.jsonl"), "old", Date.now() + 60_000)).toBeNull();
    expect(await findCleared(join(dir, "old.jsonl"), "other", 0)).toBeNull();
  });
});
