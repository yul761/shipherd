import { describe, expect, it } from "vitest";
import type { PortLike } from "../../shared/rpc";
import { TermHostSlot } from "./term-host-slot";

function port(name: string): PortLike & { name: string; closed: boolean } {
  return {
    name,
    closed: false,
    postMessage: () => undefined,
    on: () => undefined,
    start: () => undefined,
    close() {
      this.closed = true;
    },
  };
}

describe("TermHostSlot (BTL-310)", () => {
  it("holds a port that arrives before the client exists and hands it over on bind", () => {
    const slot = new TermHostSlot();
    const p = port("a");
    slot.offer(p, false);
    const got: [string, boolean][] = [];
    slot.bind((x, r) => got.push([(x as typeof p).name, r]));
    expect(got).toEqual([["a", false]]);
  });

  it("keeps only the newest pending port, closes the older one, and does not lose a restart", () => {
    const slot = new TermHostSlot();
    const a = port("a");
    const b = port("b");
    slot.offer(a, true);
    slot.offer(b, false);
    expect(a.closed).toBe(true);
    const got: [string, boolean][] = [];
    slot.bind((x, r) => got.push([(x as typeof a).name, r]));
    expect(got).toEqual([["b", true]]);
  });

  it("passes later ports straight through once bound", () => {
    const slot = new TermHostSlot();
    const got: [string, boolean][] = [];
    slot.bind((x, r) => got.push([(x as ReturnType<typeof port>).name, r]));
    expect(got).toEqual([]);
    slot.offer(port("c"), true);
    slot.offer(port("d"), false);
    expect(got).toEqual([["c", true], ["d", false]]);
  });
});
