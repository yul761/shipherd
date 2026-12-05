// 手机桥 worker 里跑的那一层（BTL-302）：把主线程的消息交给 MobileBridge，把它要说的话发回去。
// 只有 mobile-worker.ts（worker 入口）和测试 import 它；主线程不 import（关着开关时这些代码不加载）。
import { MobileBridge, realNet, type BridgeNet } from "./bridge-core";
import { realTimers, type Timers } from "./relay-link";
import type { BridgePortLike, FromWorker } from "./worker-messages";

export function serveMobileBridge(port: BridgePortLike, net: BridgeNet = realNet, timers: Timers = realTimers): MobileBridge {
  const post = (m: FromWorker) => port.postMessage(m);
  const bridge = new MobileBridge(
    {
      status: (status) => post({ t: "status", status }),
      needState: (force) => post({ t: "needState", force }),
      paired: (pairing) => post({ t: "paired", pairing }),
      unpaired: () => post({ t: "unpaired" }),
      orphanCleared: (room) => post({ t: "orphanCleared", room }),
      pushLimits: (limits) => post({ t: "pushLimits", limits }),
      peerSeq: (seq) => post({ t: "peerSeq", seq }),
      answer: (reqId, questionId, text) => post({ t: "answer", reqId, questionId, text }),
      send: (reqId, sessionId, text) => post({ t: "send", reqId, sessionId, text }),
      audit: (audit) => post({ t: "audit", audit }),
      log: (msg) => post({ t: "log", msg }),
    },
    net,
    timers,
  );
  port.on("message", (m) => {
    switch (m.t) {
      case "start":
        return bridge.start(m.cfg);
      case "relay":
        return bridge.setRelay(m.relay);
      case "state":
        return void bridge.state(m.state);
      case "push":
        return void bridge.push(m.event);
      case "pair":
        return void bridge.beginPairing().then(
          (result) => post({ t: "pairResult", id: m.id, result }),
          () => post({ t: "pairResult", id: m.id, result: { ok: false, problem: "failed" } }),
        );
      case "cancelPair":
        return bridge.cancelPairing(true);
      case "unpair":
        return void bridge.unpair().then(
          (deleted) => post({ t: "unpairDone", id: m.id, deleted }),
          () => post({ t: "unpairDone", id: m.id, deleted: false }),
        );
      case "answerResult":
        return bridge.answerResult(m.reqId, m.ok, m.reason);
      case "sendResult":
        return bridge.sendResult(m.reqId, m.ok, m.reason, m.delivery);
      case "stop":
        return bridge.stop();
    }
  });
  return bridge;
}
