import { inboxDir, main, readStdin, writeEnvelope } from "./shipherd-hook";
import { parseCheckArgs, realCheckDeps, runCheck, runPushCheck } from "./check";
import { killLiveCommands } from "./check-run";
import { realGateDeps, runGate } from "./gate";
import { writeSync } from "node:fs";
import { runReadonly } from "./readonly";
import { mailboxEnvelope, runMailbox } from "./mailbox";
import { resetLessonDrip, runLessonDrip } from "./lessons";
import { mergeHookOutputs, outsOnCrash, parseCombo, runCombo } from "./combo";
import { GATE_WAIT_MS } from "../src/shared/gate";

const mode = process.argv[2];
const combo = parseCombo(mode);
/** 组合模式（BTL-292）里已经算出来的各步输出：进程中途出事时把它们写出去，前面那步的拒绝不能跟着丢。 */
const comboOuts: string[] = [];
/** 组合模式里每一步跑完的 Promise（和 comboOuts 同一个位置）：出了没接住的异常时用它等还没回答的闸门。 */
const comboPending: Promise<void>[] = [];
/** 整份输出已经开始写了：退出时别再写一遍（两份 JSON 连在一起 Claude Code 就读不懂了）。 */
let comboWritten = false;
const flushCombo = () => {
  if (!combo || comboWritten) return;
  comboWritten = true;
  try {
    const out = mergeHookOutputs(comboOuts);
    if (out) writeSync(1, out);
  } catch {
    // stdout 已不可写：无能为力。
  }
};

// 设计文档 4.3：任何异常都以退出码 0 静默结束，绝不阻塞 Claude Code。
// 例外：readonly 模式出错必须拒绝（见 readonlyAnswer），所以这里同步写出 deny 再退出。
// 组合模式里各步同时跑（BTL-292 后续）：别的步骤出了异常时闸门可能还在等结果，先等它（最多比它自己的等待多 1 秒），
// 再写出去，见 outsOnCrash。先写结果、再杀还在跑的检查命令（Windows 上 taskkill 可能要好几秒），别留下孤儿。
let bailing = false;
const bail = () => {
  if (bailing) return;
  bailing = true;
  const finish = () => {
    flushCombo();
    if (mode === "readonly") {
      try {
        writeSync(1, runReadonly("", process.argv[3]));
      } catch {
        // stdout 已不可写：无能为力。
      }
    }
    killLiveCommands();
    process.exit(0);
  };
  if (!combo || comboWritten || comboPending.length === 0) return finish();
  void outsOnCrash(combo, comboOuts, comboPending, GATE_WAIT_MS + 1000)
    .then((outs) => void comboOuts.splice(0, comboOuts.length, ...outs))
    .finally(finish);
};
process.on("uncaughtException", bail);
process.on("unhandledRejection", bail);
// Claude Code 到点会杀掉 hook：先把还在跑的检查命令（各自的进程组）一起杀掉，别留下孤儿。
for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const) {
  process.on(sig, () => {
    flushCombo();
    killLiveCommands();
    process.exit(0);
  });
}

/** 跑一个会回答 Claude Code 的模式：等写完再退出，管道上的输出才不会被截断。 */
async function answer(run: (stdin: string) => Promise<string>): Promise<void> {
  let out = "";
  try {
    out = await run(await readStdin());
  } catch {
    out = "";
  }
  if (out) await new Promise<void>((resolve) => process.stdout.write(out, () => resolve()));
}

/**
 * readonly：分叉讨论的只读保证。
 * 与其他模式「出错就放行」正好相反：分叉是用户要求的只读讨论，宁可错拒，也不能错放，所以读 stdin 失败也写 deny。
 */
async function readonlyAnswer(): Promise<void> {
  let out: string;
  try {
    out = runReadonly(await readStdin(), process.argv[3]);
  } catch {
    out = runReadonly("", process.argv[3]);
  }
  if (out) await new Promise<void>((resolve) => process.stdout.write(out, () => resolve()));
}

/**
 * mailbox：工具调用的间隙送信箱里的消息（BTL-245）。stdout 写完才把认领的文件记成送出；写不出去就放回去。
 * 最后写一个信封叫主进程马上记账（写不了也不要紧：.done 文件本身就是回执，主进程定时清扫）。
 */
async function mailboxAnswer(): Promise<void> {
  const run = runMailbox(await readStdin(), process.env, process.argv[3] ?? "");
  if (!run.out) return;
  const ok = await new Promise<boolean>((resolve) => process.stdout.write(run.out, (err) => resolve(!err)));
  if (!ok) {
    run.rollback();
    return;
  }
  run.commit();
  try {
    writeEnvelope(inboxDir(process.env), mailboxEnvelope(process.env, Date.now()));
  } catch {
    // 定时清扫会补上。
  }
}

/** lessons：编辑以后补送匹配的规矩全文（BTL-274）。stdout 写完才记成已送。 */
async function lessonsAnswer(): Promise<void> {
  const run = runLessonDrip(await readStdin(), process.env, process.argv[3] ?? "");
  if (!run.out) return;
  try {
    const ok = await new Promise<boolean>((resolve) => process.stdout.write(run.out, (err) => resolve(!err)));
    if (ok) run.commit();
  } finally {
    run.release();
  }
}

/** 组合模式：每一步和单独模式同一个函数；整份输出等写完再退出。 */
async function comboAnswer(steps: NonNullable<typeof combo>): Promise<void> {
  const out = await runCombo(steps, await readStdin(), process.env, { gate: realGateDeps, check: realCheckDeps, now: () => Date.now() }, opts, comboOuts, comboPending);
  comboWritten = true;
  if (out) await new Promise<void>((resolve) => process.stdout.write(out, () => resolve()));
}

const opts = parseCheckArgs(process.argv.slice(3));
// gate：合并闸门；check：编辑后的确定性检查；check-push：push 前的检查（契约 4.5）；a+b：组合模式，几步同时跑（BTL-292）；其余照旧写收件箱。
const job = combo
  ? comboAnswer(combo)
  : mode === "gate"
    ? answer((s) => runGate(s, process.env, realGateDeps))
    : mode === "readonly"
      ? readonlyAnswer()
      : mode === "mailbox"
      ? mailboxAnswer()
      : mode === "lessons"
      ? lessonsAnswer()
      : mode === "lessons-reset"
      ? Promise.resolve(resetLessonDrip(process.env, process.argv[3] ?? ""))
      : mode === "check"
      ? answer((s) => runCheck(s, process.env, realCheckDeps, opts))
      : mode === "check-push"
        ? answer((s) => runPushCheck(s, process.env, realCheckDeps, opts))
        : main();
void job.finally(() => process.exit(0));
