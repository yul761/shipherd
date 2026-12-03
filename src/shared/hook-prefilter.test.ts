import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { tempDir } from "../main/test-utils";
import { classifyBypass, classifyGateCommand, classifyPrState, classifyPush, classifyShip, gatePrCreate, HOOK_PREFILTER_WORDS } from "./gate-command";
import { PREFILTER_MAX_CHARS, PREFILTER_READ_CHUNK, PREFILTER_READ_TIMEOUT_SEC, prefilterBashHook } from "./hook-prefilter";

const root = fileURLToPath(new URL("../../", import.meta.url));
/** 和 Claude Code 一样：macOS 用 /bin/sh，Windows 用 Git Bash（e2e 的假 claude 也是这么找的）。 */
const SHELL = process.platform === "win32" ? process.env.CLAUDE_CODE_GIT_BASH_PATH || "C:\\Program Files\\Git\\bin\\bash.exe" : "/bin/sh";
const hasShell = existsSync(SHELL);

/** 所有测试和 e2e 用例（新加的分类函数测试不管写在哪个文件里都会被扫到）。 */
function testFiles(): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(join(root, dir), { withFileTypes: true })) {
      const rel = `${dir}/${e.name}`;
      if (e.isDirectory()) walk(rel);
      else if (/\.(test|spec)\.ts$/.test(e.name)) out.push(rel);
    }
  };
  for (const d of ["src", "hook", "e2e"]) walk(d);
  return out;
}

/** 分类函数里有任何一个认得出这条命令（PreToolUse 的闸门和 push 前检查，加上 PostToolUse 用的两个）。 */
const recognised = (c: string): boolean =>
  classifyGateCommand(c) !== null || gatePrCreate(c) !== null || classifyPush(c) !== null || classifyBypass(c).length > 0 || classifyShip(c).length > 0 || classifyPrState(c).length > 0;

/** Claude Code 的 PreToolUse 输入（Windows 的路径带反斜杠）。 */
const payload = (command: string) =>
  JSON.stringify({ session_id: "s1", transcript_path: "C:\\Users\\me\\.claude\\t.jsonl", cwd: "C:\\work\\repo", permission_mode: "default", hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command, description: "Run git push" }, tool_use_id: "tu1" });

/**
 * 在真的 shell 里跑预筛选，一个 shell 进程跑完所有输入：hook 换成 printf，起了就打印 RAN。返回每份输入有没有起 hook。
 * 每份输入在自己的子 shell 里跑（预筛选会 exit 或 exec）。
 */
function runsHook(inputs: string[], env: NodeJS.ProcessEnv = {}): boolean[] {
  const dir = tempDir("prefilter-");
  mkdirSync(join(dir, "in"));
  inputs.forEach((s, i) => writeFileSync(join(dir, "in", `${String(i).padStart(5, "0")}.json`), s));
  const snippet = prefilterBashHook("printf 'RAN\\n'");
  const script = `for f in ./in/*.json; do printf '=%s\\n' "$f"; ( ${snippet}\n) < "$f"; done`;
  const r = spawnSync(SHELL, ["-c", script], { cwd: dir, env: { ...process.env, ...env }, encoding: "utf8", timeout: 120_000, windowsHide: true });
  expect(r.status, r.stderr).toBe(0);
  const blocks = r.stdout.split(/^=/m).slice(1);
  expect(blocks).toHaveLength(inputs.length);
  return blocks.map((b) => b.includes("RAN"));
}

/** 起预筛选（hook 换成给定的命令），stdin 写完 input 后不关（keepOpen）或关掉。返回进程和它退出时的退出码、耗时。 */
function startPrefilter(hook: string, input: string, keepOpen: boolean, dir: string) {
  const child = spawn(SHELL, ["-c", `${prefilterBashHook(hook)}\n`], { cwd: dir, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  const t0 = Date.now();
  let stderr = "";
  child.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
  const exited = new Promise<{ code: number | null; ms: number; stderr: string }>((resolve) => child.on("exit", (code) => resolve({ code, ms: Date.now() - t0, stderr })));
  child.stdin.write(input);
  if (!keepOpen) child.stdin.end();
  return { child, exited };
}

/** 测试文件里的字符串字面量（单行的 ' 和 "，不带 ${} 的 `），按 JS 的规则去掉转义。 */
function stringLiterals(text: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; i++) {
    const q = text[i];
    if (q !== '"' && q !== "'" && q !== "`") continue;
    let s = "";
    let j = i + 1;
    let ok = false;
    for (; j < text.length; j++) {
      const c = text[j];
      if (c === "\\") {
        const n = text[++j];
        const u = n === "u" ? /^[0-9a-fA-F]{4}/.exec(text.slice(j + 1)) : n === "x" ? /^[0-9a-fA-F]{2}/.exec(text.slice(j + 1)) : null;
        if (u) {
          s += String.fromCharCode(parseInt(u[0], 16));
          j += u[0].length;
        } else s += n === "n" ? "\n" : n === "t" ? "\t" : n === "r" ? "\r" : n;
        continue;
      }
      if (c === q) {
        ok = true;
        break;
      }
      if (c === "\n" && q !== "`") break;
      s += c;
    }
    if (ok && !(q === "`" && s.includes("${"))) out.push(s);
    i = ok ? j : i;
  }
  return out;
}

describe("prefilterBashHook (BTL-292)", () => {
  it("only uses words that are safe inside a case pattern", () => {
    for (const w of HOOK_PREFILTER_WORDS) expect(w).toMatch(/^[A-Za-z0-9._-]+$/);
  });

  it.runIf(hasShell)("starts the hook for every command the classifiers recognise in their own tests", () => {
    const files = testFiles();
    expect(files).toContain("src/shared/gate-command.test.ts");
    const corpus = [...new Set(files.flatMap((f) => stringLiterals(readFileSync(join(root, f), "utf8"))))].filter((c) => c.length <= PREFILTER_MAX_CHARS && recognised(c));
    // 抽取没坏：这些测试里分类函数认得出的命令有上百条。
    expect(corpus.length).toBeGreaterThan(100);
    // Windows 上每份输入要 fork 一次 Git Bash 的子 shell：抽一部分（e2e 走完整的路径）。
    const sample = process.platform === "win32" ? corpus.filter((_, i) => i % Math.ceil(corpus.length / 40) === 0) : corpus;
    const ran = runsHook(sample.map(payload));
    expect(sample.filter((_, i) => !ran[i])).toEqual([]);
  });

  it.runIf(hasShell)("needs every word: each one alone is what lets a recognised command through", () => {
    const only: Record<string, string> = {
      git: "git push origin main", gh: "gh pr merge 12", HUSKY: "export HUSKY=0", LEFTHOOK: "export LEFTHOOK=0", SKIP: "export SKIP=lint",
      SHIPHERD: "unset SHIPHERD_SESSION", ".shipherd": "rm ~/.shipherd/checks/snapshot.json", ".claude": "rm /w/.claude/settings.json",
    };
    expect(Object.keys(only).sort()).toEqual([...HOOK_PREFILTER_WORDS].sort());
    for (const [w, c] of Object.entries(only)) {
      expect(recognised(c), c).toBe(true);
      expect(HOOK_PREFILTER_WORDS.filter((x) => c.includes(x)), c).toEqual([w]);
    }
    expect(runsHook(Object.values(only).map(payload))).toEqual(Object.values(only).map(() => true));
  });

  it("never has two backslashes in a row (Windows hands the command to Git Bash through a command line that folds them)", () => {
    expect(prefilterBashHook('"C:/Program Files/Shipherd/shipherd-hook.exe" gate+check-push')).not.toContain("\\\\");
  });

  it.runIf(hasShell)("starts the hook for quoted, escaped and multi-line spellings it cannot read in the shell", () => {
    const tricky = [
      "g''it push origin main", 'g""it merge feat', "g\\it push", '"git" push', "'gh' pr merge 12", "git\\\npush",
      "cd /w &&\n git push", "echo ok; git push", "HUSKY=0 npm run commit", "SKIP=lint pre-commit run", "export LEFTHOOK=0",
      "rm ~/.shipherd/checks/snapshot.json", "echo {} > .claude/settings.json", "unset SHIPHERD_SESSION", "cat 'a b' && ls",
      "C:\\tools\\x.exe", "printf '%s' \"$X\"",
    ];
    const ran = runsHook(tricky.map(payload));
    expect(tricky.filter((_, i) => !ran[i])).toEqual([]);
  });

  it.runIf(hasShell)("starts the hook whenever it cannot find exactly one tool_input.command", () => {
    const inputs = [
      // 没有 command（或者写法不一样：带空格、换行的 JSON）。
      JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: {} }),
      JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" } }, null, 2),
      // 两个 command 键：第一个不一定是 tool_input 的。
      JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", extra: { command: "ls" }, tool_input: { command: "git push" } }),
      "",
      "not json",
    ];
    expect(runsHook(inputs)).toEqual([true, true, true, true, true]);
  });

  it.runIf(hasShell)("skips ordinary commands without starting the hook", () => {
    const plain = ["ls -la", "pnpm test", "npx vitest run src/shared/glob.test.ts", "cat package.json | head -5", "echo done && pwd", "node scripts/build-hook.mjs"];
    expect(runsHook(plain.map(payload))).toEqual(plain.map(() => false));
    // 键的顺序不同也一样。
    expect(runsHook([JSON.stringify({ tool_input: { command: "pnpm lint" }, hook_event_name: "PreToolUse", tool_name: "Bash", cwd: "C:\\w" })])).toEqual([false]);
  });

  it.runIf(hasShell)("hands the hook exactly the stdin it read", () => {
    const dir = tempDir("prefilter-");
    const input = payload("git commit -m \"a\\\\b $HOME `id` 'q'\" && git push\n# 中文 ünï\t");
    writeFileSync(join(dir, "in.json"), input);
    const r = spawnSync(SHELL, ["-c", `${prefilterBashHook("cat")}\n`], { cwd: dir, input, encoding: "utf8", timeout: 30_000, windowsHide: true });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.replace(/\n$/, "")).toBe(input);
    expect(JSON.parse(r.stdout)).toEqual(JSON.parse(input));
  });

  it("every corpus command it is allowed to skip has no word, quote or backslash in it", () => {
    // 说明为什么能跳过：没有引号和反斜杠时，分类函数切出来的词都是命令里原样的一段，认得出就一定含某个字样。
    for (const c of testFiles().flatMap((f) => stringLiterals(readFileSync(join(root, f), "utf8")))) {
      if (/[\\'"]/.test(c) || c.includes("\n")) continue;
      if (recognised(c)) expect(HOOK_PREFILTER_WORDS.some((w) => c.includes(w)), c).toBe(true);
    }
  });

  it.runIf(hasShell)("hands large inputs straight to the hook, quickly (bash 3.2's pattern removal is quadratic in UTF-8)", () => {
    const big = (n: number, tail: string) => payload(`echo ${"a".repeat(n)}${tail}`);
    const t0 = Date.now();
    const ran = runsHook([big(1_000_000, ""), big(1_000_000, " && gh pr merge 12"), big(PREFILTER_MAX_CHARS - 400, "")], { LC_ALL: "en_US.UTF-8" });
    // 上限以下照常筛：普通命令跳过。上限以上一律交给 hook。
    expect(ran).toEqual([true, true, false]);
    // 以前 1 MB 的命令在 macOS 的 /bin/sh 里要两分钟。
    expect(Date.now() - t0).toBeLessThan(10_000);
  });

  it.runIf(hasShell)("does not change variables the user exported before handing over", () => {
    const dir = tempDir("prefilter-");
    const script = prefilterBashHook(`/bin/sh -c 'printf "<%s|%s|%s>" "$x" "$l" "$c"'`);
    const r = spawnSync(SHELL, ["-c", `${script}\n`], { cwd: dir, input: payload("git push"), env: { ...process.env, x: "X", l: "L", c: "C" }, encoding: "utf8", timeout: 30_000, windowsHide: true });
    expect(r.stdout).toBe("<X|L|C>");
  });

  it.runIf(hasShell)("stops waiting for a stdin that never closes and hands the hook what it read", async () => {
    const dir = tempDir("prefilter-");
    // 假 hook 和 shipherd-hook 的 readStdin 一样，自己也只等一会儿：stdin 不关时它记下收到的就退出。
    // 后台命令的 stdin 默认是 /dev/null（非交互的 sh 都这样），先复制到 fd 3 再给 cat 读。
    writeFileSync(join(dir, "h.sh"), 'exec 3<&0\ncat <&3 >"$1" & p=$!\nsleep 4\nkill $p 2>/dev/null\nexit 0\n');
    const line = payload("git push origin main");
    const whole = startPrefilter("/bin/sh ./h.sh got-whole.json", `${line}\n`, true, dir);
    const half = startPrefilter("/bin/sh ./h.sh got-half.json", line.slice(0, 40), true, dir);
    try {
      for (const r of [await whole.exited, await half.exited]) {
        expect(r.code, r.stderr).toBe(0);
        // 不会卡到 hook 超时：读一块的超时加假 hook 自己的 4 秒。
        expect(r.ms).toBeLessThan((PREFILTER_READ_TIMEOUT_SEC + 4 + 4) * 1000);
      }
      // 起了 hook（没有当成读完了去筛）。bash 4 起超时把读到一半的那块留着，hook 拿到的一字不差；
      // macOS 的 bash 3.2 把它丢掉，hook 只能拿到 stdin 后面再来的（stdin 不关本来就不该发生，这里只保证不卡住）。
      const got = [readFileSync(join(dir, "got-whole.json"), "utf8"), readFileSync(join(dir, "got-half.json"), "utf8")];
      const sent = [`${line}\n`, line.slice(0, 40)];
      for (const [i, g] of got.entries()) expect(sent[i].startsWith(g), g).toBe(true);
      if (process.platform === "win32") expect(got).toEqual(sent);
    } finally {
      for (const r of [whole, half]) {
        r.child.stdin.destroy();
        r.child.kill();
      }
    }
  }, 30_000);

  it.runIf(hasShell)("hands a large input that comes through a pipe to the hook whole, quickly (the read timeout is per chunk)", () => {
    // 文件是可寻址的，bash 会整块读；管道只能一个字节一个字节读，以前整行 2 秒的超时在大输入上会到点，hook 只拿到半截。
    const input = payload(`cat > f <<'EOF'\n${"x".repeat(3_000_000)}\nEOF\ngit push origin main`);
    const t0 = Date.now();
    const r = spawnSync(SHELL, ["-c", `${prefilterBashHook("cat")}\n`], { input, encoding: "utf8", maxBuffer: 16_000_000, timeout: 60_000, windowsHide: true });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.length).toBe(input.length);
    expect(r.stdout === input).toBe(true);
    expect(Date.now() - t0).toBeLessThan(15_000);
  });

  it.runIf(hasShell)("keeps reading a slow but steady input, and hands what arrives after a timeout to the hook too", async () => {
    const dir = tempDir("prefilter-");
    const line = payload(`git push origin main # ${"y".repeat(4000)}`);
    // 慢但不停：每 600 毫秒来 500 个字符，整份超过 2 秒，但每一块都等不到 2 秒。读完照常筛、一字不差。
    const slow = startPrefilter("cat >got-slow.json", "", true, dir);
    for (let i = 0; i < line.length; i += 500) {
      slow.child.stdin.write(line.slice(i, i + 500));
      await new Promise((r) => setTimeout(r, 600));
    }
    slow.child.stdin.end();
    // 中途停了 3 秒（超过一块的超时）：不筛，读到的加上后面再来的都交给 hook。bash 3.2 丢掉的是等超时的那一块，
    // 前面读满的块和后面再来的都在。
    const head = line.slice(0, 2 * PREFILTER_READ_CHUNK);
    const gap = startPrefilter("cat >got-gap.json", head, true, dir);
    await new Promise((r) => setTimeout(r, (PREFILTER_READ_TIMEOUT_SEC + 1) * 1000));
    gap.child.stdin.end("TAIL");
    for (const r of [await slow.exited, await gap.exited]) expect(r.code, r.stderr).toBe(0);
    expect(readFileSync(join(dir, "got-slow.json"), "utf8")).toBe(line);
    const got = readFileSync(join(dir, "got-gap.json"), "utf8");
    expect(got.startsWith(line.slice(0, PREFILTER_READ_CHUNK))).toBe(true);
    expect(got.endsWith("TAIL")).toBe(true);
  }, 30_000);

  it.runIf(hasShell)("hands the hook everything when it cannot tell it read to the end (input a whole number of chunks long)", () => {
    const base = payload("pnpm lint");
    const input = base.replace('"Run git push"', `"${"z".repeat(2 * PREFILTER_READ_CHUNK - base.length + '"Run git push"'.length - 2)}"`);
    expect(input).toHaveLength(2 * PREFILTER_READ_CHUNK);
    expect(runsHook([input, `${input} `])).toEqual([true, false]);
  });

  // macOS 的 /bin/sh 可以换成 dash（/private/var/select/sh）：dash 不认 read 的 -t、-d、-n，读不了就把整份 stdin 交给 hook。
  it.runIf(existsSync("/bin/dash"))("falls back to handing the hook all of stdin when the shell's read does not take -t (dash)", () => {
    const input = payload("gh pr merge 12");
    const r = spawnSync("/bin/dash", ["-c", `${prefilterBashHook("cat")}\n`], { input, encoding: "utf8", timeout: 30_000 });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe(input);
  });

  it("feeds the hook through a pipe, not a here-doc (no temp file to fail on, the command never touches the disk)", () => {
    expect(prefilterBashHook('"C:/Program Files/Shipherd/shipherd-hook.exe" gate+check-push')).not.toContain("<<");
  });

  it.runIf(hasShell)("passes the hook's exit code through", () => {
    const r = spawnSync(SHELL, ["-c", `${prefilterBashHook("(cat >/dev/null; exit 3)")}\n`], { input: payload("git push"), encoding: "utf8", timeout: 30_000, windowsHide: true });
    expect(r.status, r.stderr).toBe(3);
  });

  // Claude Code 到点只杀它起的 shell：要转给 hook，hook 才会杀掉还在跑的检查命令。Windows 上没有 POSIX 信号，不测。
  it.runIf(hasShell && process.platform !== "win32")("forwards TERM to the hook when the shell is killed, and waits for it", async () => {
    const dir = tempDir("prefilter-");
    writeFileSync(join(dir, "slow.sh"), "cat >/dev/null\ntrap 'echo TERM >term.txt; exit 0' TERM\necho up >up.txt\nwhile :; do sleep 0.05; done\n");
    const run = startPrefilter("/bin/sh ./slow.sh", payload("git push"), false, dir);
    try {
      await vi.waitFor(() => expect(existsSync(join(dir, "up.txt"))).toBe(true), { timeout: 10_000 });
      run.child.kill("SIGTERM");
      const r = await run.exited;
      expect(readFileSync(join(dir, "term.txt"), "utf8")).toBe("TERM\n");
      expect(r.code, r.stderr).toBe(0);
    } finally {
      run.child.kill("SIGKILL");
    }
  }, 30_000);
});
