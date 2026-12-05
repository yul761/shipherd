// 主线程和手机桥 worker 之间的消息（BTL-302）。只有类型：主线程这一侧（mobile-host.ts）只 import 这个文件，不碰协议层和网络。
import type { AnswerFailure, MobileState, SendFailure } from "../../shared/mobile-protocol";
import type { BridgeStatus, PairStartResult, PushLimits, StoredPairing } from "../../shared/mobile-bridge";
import type { AuditNote, BridgeConfig, PushEvent } from "./bridge-core";

export type { PairStartResult };

/**
 * 手机桥 worker 的内存上限（审查 7）：桥出了毛病（中转塞来异常的东西、自己漏内存）最多吃掉这么多，
 * 超了只是 worker 退出（ERR_WORKER_OUT_OF_MEMORY），主线程按崩溃处理、退避重起，Shipherd 本身不受影响。
 */
/** 发出去的 state 帧在主线程最多攒这么久合成一行审计（审查 3）。 */
export const STATE_AUDIT_EVERY_MS = 60_000;

export const WORKER_RESOURCE_LIMITS = { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 } as const;

export type ToWorker =
  | { t: "start"; cfg: BridgeConfig }
  | { t: "relay"; relay: string }
  | { t: "state"; state: MobileState }
  | { t: "push"; event: PushEvent }
  | { t: "pair"; id: number }
  | { t: "cancelPair" }
  | { t: "unpair"; id: number }
  | { t: "answerResult"; reqId: string; ok: boolean; reason?: AnswerFailure }
  | { t: "sendResult"; reqId: string; ok: boolean; reason?: SendFailure; delivery?: "sent" | "queued" }
  | { t: "stop" };

export type FromWorker =
  | { t: "status"; status: BridgeStatus }
  | { t: "needState"; force: boolean }
  | { t: "paired"; pairing: StoredPairing }
  | { t: "unpaired" }
  | { t: "orphanCleared"; room: string }
  | { t: "pushLimits"; limits: PushLimits }
  | { t: "peerSeq"; seq: number }
  | { t: "answer"; reqId: string; questionId: number; text: string }
  | { t: "send"; reqId: string; sessionId: string; text: string }
  | { t: "audit"; audit: AuditNote }
  | { t: "log"; msg: string }
  | { t: "pairResult"; id: number; result: PairStartResult }
  /** deleted：中转上的房间删掉了（或者本来就没有）；false 时主线程把它记到待删单子上（审查 4）。 */
  | { t: "unpairDone"; id: number; deleted: boolean };

/** worker 线程（或测试里的 MessageChannel 一端）。 */
export interface BridgeWorkerLike {
  postMessage(m: ToWorker): void;
  on(event: "message", fn: (m: FromWorker) => void): unknown;
  on(event: "error", fn: (e: Error) => void): unknown;
  on(event: "exit", fn: (code: number) => void): unknown;
  terminate(): Promise<number>;
}

/** worker 里 parentPort 用到的那一块。 */
export interface BridgePortLike {
  postMessage(m: FromWorker): void;
  on(event: "message", fn: (m: ToWorker) => void): unknown;
}
