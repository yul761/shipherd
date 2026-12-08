import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

// BTL-279 第四轮复核建议 1：index.ts 里巡检那一轮、补查回复、恢复全局总控、启动失败对话框的接线。
// 判断本身抽成了纯函数（PatrolTurns.messageDelivered、wakeStateFor、startupErrorText），各自有单测；这里守着 index.ts 真的把它们接上。
const root = fileURLToPath(new URL("../../", import.meta.url));
const indexSource = readFileSync(join(root, "src", "main", "core", "bootstrap.ts"), "utf8");
/** 主进程（BTL-310 之后只管窗口、托盘、菜单、生命周期，和终端宿主的守护）。 */
const mainSource = readFileSync(join(root, "src", "main", "index.ts"), "utf8");

/** index.ts 里从 start 开始到 close 为止的那一段。 */
function block(start: string, close: string): string {
  const from = indexSource.indexOf(start);
  expect(from, start).toBeGreaterThanOrEqual(0);
  expect(indexSource.indexOf(start, from + 1), `${start} appears once`).toBe(-1);
  const end = indexSource.indexOf(close, from + start.length);
  expect(end, start).toBeGreaterThan(from);
  return indexSource.slice(from, end);
}

describe("index.ts mailbox and patrol wiring (BTL-279 fourth review)", () => {
  it("one PatrolTurns, fed by the mailbox's delivered callback with the delivered message itself", () => {
    expect(indexSource.match(/new PatrolTurns\(/g)).toHaveLength(1);
    const mailbox = block("const mailbox = new Mailbox({", "\n  });");
    const delivered = mailbox.slice(mailbox.indexOf("    delivered: (m) => {"));
    expect(delivered).toMatch(/^ {4}delivered: \(m\) => \{\n {6}patrolTurns\.messageDelivered\(sessions\.head\(m\.toSession\)\?\.id \?\? m\.toSession, m\);\n {6}resumer\?\.delivered\(m\);\n {4}\},/);
    // 送到的消息只经这一处开巡检那一轮：不直接调 delivered(headId, at)，那样会绕过「只认直接输入」。
    expect(indexSource).not.toMatch(/patrolTurns\.delivered\(/);
  });

  it("the mailbox checks a closed turn through the activity monitor's transcript", () => {
    expect(block("const mailbox = new Mailbox({", "\n  });")).toContain("    turnClosed: (id) => activityMonitor.turnClosed(id),\n");
  });

  it("a Stop ends that head's patrol turn, at the top of sessionStopped", () => {
    const stopped = block("const sessionStopped = (stopped: string): void => {", "\n  };");
    expect(stopped).toMatch(/^const sessionStopped = \(stopped: string\): void => \{\n {4}holdWatcher\.sessionIdle\(stopped\);\n {4}patrolTurns\.stopped\(sessions\.head\(stopped\)\?\.id \?\? stopped\);\n/);
  });

  it("a terminal exiting, and a session being hidden, forget that head's patrol records", () => {
    const exit = block("    exit: (id, code, reason) => {", "\n    },");
    expect(exit).toContain("      patrolTurns.forget(sessions.head(id)?.id ?? id);\n");
    // 退出 Shipherd 时（closing）不管：那时这些内存都不要了。
    expect(exit.indexOf("patrolTurns.forget")).toBeGreaterThan(exit.indexOf("if (closing) return;"));
    const hidden = block("    hidden: (id) => {", "\n    },");
    expect(hidden).toMatch(/\n {6}patrolTurns\.forget\(sessions\.head\(id\)\?\.id \?\? id\);$/);
    expect(hidden).toContain("hibernator?.forget(id);");
  });

  it("list_sessions' wake goes through wakeStateFor with the delivery's controller check and the caller's patrol turn", () => {
    const wake = block("      wakeState: (id, caller) => {", "\n      },");
    expect(wake).toContain("return wakeStateFor(id, caller, {");
    expect(wake).toContain("hibernated: isHibernated,");
    expect(wake).toContain("controls: mailboxControls,");
    expect(wake).toContain("patrolling: (c) => patrolTurns.active(sessions.head(c)?.id ?? c),");
    expect(wake).toMatch(/const r = resumer;[\s\S]*status: r \? \(x, o\) => r\.status\(x, o\) : null,/);
    // 全局总控的只读数据（send_message 打巡检标记）也看同一个 PatrolTurns。
    expect(block("      shipherd: {", "\n      },")).toContain("        patrolling: (id) => patrolTurns.active(id),\n");
  });

  it("resuming knows which global controller is the one to keep", () => {
    expect(block("const resumableCtx = {", "\n  };")).toMatch(/\n {4}latestShipherd: \(\) => sessionService\.latestShipherd\(\)\?\.id \?\? null,$/);
  });

  // BTL-310：启动在核心进程里跑。失败时核心只报 fatal（备份失败单独一类，主进程问用户），别的错误带上 startupErrorText 的那句话；
  // 主进程弹框说这句话、退出。核心进程自己不弹框。
  it("the startup failure dialog shows startupErrorText, after the backup-failed branch", () => {
    const entry = readFileSync(join(root, "src", "main", "core", "entry.ts"), "utf8");
    expect(entry).toMatch(/if \(e instanceof DatabaseBackupError\) post\(\{ type: "fatal", fatal: \{ kind: "backup-failed", \.\.\.e\.failure \} \}\);\n\s+else post\(\{ type: "fatal", fatal: \{ kind: "startup-failed", text: startupErrorText\(e\) \} \}\);/);
    expect(indexSource).not.toMatch(/startupErrorText\(|showErrorBox/);
    const shell = readFileSync(join(root, "src", "main", "index.ts"), "utf8");
    expect(shell).toMatch(/if \(f\.kind === "backup-failed"\) \{[\s\S]*?return;\n {2}\}[\s\S]*?if \(f\.kind === "startup-failed"\) dialog\.showErrorBox\(M\(\)\.startupFailed, f\.text\);\n {2}app\.exit\(1\);/);
  });
});

describe("index.ts mail-wakes-a-session wiring (BTL-272 rebase review suggestion 1)", () => {
  it("the background restore asks wake.ts's hasSessionMail with the queued messages and the head mapping", () => {
    expect(indexSource).toContain('import { hasSessionMail as sessionMailWakes, headsWithWakingMail, wakesUrgently } from "../mailbox/wake";');
    expect(indexSource).toContain("  const headOf = (id: string): string => sessions.head(id)?.id ?? id;\n");
    // 只读这个 head 的（BTL-305：queuedForHead，和信箱 flush 同一个函数）。
    expect(indexSource).toContain("  const hasSessionMail = (headId: string): boolean => sessionMailWakes(queuedForHead(messagesRepo, headOf, headId), headOf, headId);\n");
    // 用户点「现在送」不为关着的多发一次恢复（预审：那个结果没人接）；关着的 deliverNow 回 closed。
    expect(indexSource).toMatch(/resumer && hasSessionMail\(id\)\) void resumer\.request\(id, "mail"\)/);
  });

  // 总控复核 2、3、4：用户点的按用户叫醒、急不急和信箱同一个判断、send_message 等叫醒的去向再回话。
  it("wakes hibernated sessions as the user when the user asked, as urgent for urgent mail, and replies with where the wake went", () => {
    expect(indexSource).toContain('if (hibernator && isHibernated(id)) void hibernator.wake(id, o.byUser ? "user" : "delivery", { urgent: o.urgent });');
    expect(indexSource).toContain('void hibernator.wake(id, o.byUser ? "user" : "delivery", { urgent: o.urgent === true });');
    expect(indexSource).toContain("wakesUrgently(m, (x) => mailboxFromController(x, head))");
    expect(indexSource).toContain("resumeStartOfWake(await hibernator.wakeStart(id, { urgent: urgentMailFor(id) }))");
    expect(indexSource).not.toContain('isHibernated(id) ? { state: "hibernated" }');
  });

  it("the restart order puts first the heads from wake.ts's headsWithWakingMail", () => {
    const restart = block('if (settings.get("autoResumeAfterRestart") === "1"', "\n  }\n");
    expect(restart).toContain("const mail = headsWithWakingMail(messagesRepo.queued(), (id) => sessions.head(id)?.id ?? id);");
    expect(restart).toContain("restartOrder(heads, (id) => mail.has(id),");
  });

  it("index.ts makes no wake decision of its own from a message's kind", () => {
    expect(indexSource).not.toMatch(/wakesTarget/);
    // 引号、等号、空格怎么写都算（复核 c067e822 建议 4：只认 m.kind !== "convention" 的话，换成单引号就绕过了）。
    expect(indexSource).not.toMatch(/kind\s*[!=]==?\s*["'`]convention["'`]/);
    expect(indexSource).not.toMatch(/["'`]convention["'`]\s*[!=]==?\s*\w*\.?kind/);
  });
});

describe("index.ts terminal-host crash wiring (BTL-300 pre-review S1)", () => {
  it("terminal exits go through LostTerminals, which keeps the term-open mark for ones the host took down", () => {
    const exit = block("    exit: (id, code, reason) => {", "\n    },");
    expect(exit).toContain("      lostToHostCrash.exited(id, code, { quitting: quitState.quitting });\n");
    // 不在这里自己清标记：那样宿主带走的终端也被清掉，放弃重启后退出 Shipherd 就找不回来了。
    expect(exit).not.toContain("clearTermOpen");
    expect(exit.indexOf("lostToHostCrash.exited")).toBeGreaterThan(exit.indexOf("if (closing) return;"));
  });

  it("the host restarting hands the lost terminals over once, through take()", () => {
    // BTL-310：宿主由主进程守护，重启好了把新的 port 标成 restarted 交给核心；核心接上后恢复崩时带走的终端。
    expect(mainSource).toContain("  onRestart: () => sendTermHostPort(true),\n");
    expect(mainSource).toContain("  onLost: () => supervisor.notice(\"termHost.lost\", null),\n");
    const connect = block("  termHostSlot.bind((port, restarted) => {", "\n  });");
    expect(connect).toContain("    pty.connect(port);\n    if (restarted) resumeAfterHostCrash?.(lostToHostCrash.take());");
    expect(indexSource).toContain('host.onNotice("termHost.lost", () => termHostLost?.());');
    expect(indexSource.match(/new LostTerminals\(sessions\)/g)).toHaveLength(1);
  });

  it("revive re-hands a port when the host is running (the core may have none), and otherwise goes through the crash guard", () => {
    const from = mainSource.indexOf("function reviveTermHost(): void {");
    const revive = mainSource.slice(from, mainSource.indexOf("\n}", from));
    expect(revive).toContain("  if (termHost.running) {\n    sendTermHostPort(false);\n    return;\n  }");
    expect(revive).toContain("if (!termHost.restartNow() && termHost.gaveUp) promptTermHostGaveUp();");
    expect(mainSource).toContain("  termHostRevive: reviveTermHost,\n");
  });
});

describe("index.ts terminal-host stall hook (BTL-309 typing stress)", () => {
  it("the host supervisor gets the shared stallTargets only when test hooks are on", () => {
    expect(mainSource).toContain("const TEST_HOOKS = testHooksEnabled(process.env, app.isPackaged);");
    expect(mainSource).toContain("  stallTargets: TEST_HOOKS ? stallTargets : undefined,\n");
  });
});
