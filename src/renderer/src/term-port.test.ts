import { describe, expect, it } from "vitest";
import { rpcEvt } from "../../shared/rpc";
import { testHooksFromArgv, TEST_HOOKS_ARG } from "../../shared/test-hooks-flag";
import { TermPortClient } from "./term-port";

/** 一条假的 DOM MessagePort：拿到 onmessage 后由测试往里推消息。 */
function fakePort() {
  const p = {
    onmessage: null as ((e: { data: unknown }) => void) | null,
    postMessage: () => undefined,
    start: () => undefined,
    close: () => undefined,
    push: (data: unknown) => p.onmessage?.({ data }),
  };
  return p;
}

describe("TermPortClient probe (BTL-310 typing stress)", () => {
  it("hands every data chunk to the probe before xterm gets it", () => {
    const seen: string[] = [];
    const c = new TermPortClient((id, data) => seen.push(`probe ${id} ${data}`));
    c.onData("t1", (d) => seen.push(`xterm ${d}`));
    const port = fakePort();
    c.setPort(port as unknown as MessagePort);
    port.push(rpcEvt("data", { id: "t1", data: "QJ" }));
    port.push(rpcEvt("data", { id: "t2", data: "x" }));
    port.push(rpcEvt("exit", { id: "t1", code: 0 }));
    expect(seen).toEqual(["probe t1 QJ", "xterm QJ", "probe t2 x"]);
  });

  it("without a probe, data still reaches xterm", () => {
    const seen: string[] = [];
    const c = new TermPortClient();
    c.onData("t1", (d) => seen.push(d));
    const port = fakePort();
    c.setPort(port as unknown as MessagePort);
    port.push(rpcEvt("data", { id: "t1", data: "QJ" }));
    expect(seen).toEqual(["QJ"]);
  });

  it("the page only sees test hooks when main passed the launch argument", () => {
    expect(testHooksFromArgv(["/Electron", "--type=renderer", TEST_HOOKS_ARG])).toBe(true);
    expect(testHooksFromArgv(["/Electron", "--type=renderer"])).toBe(false);
  });
});
