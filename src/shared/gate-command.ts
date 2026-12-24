// 识别合并总控要审核的 Bash 命令。纯函数，不引 Node 模块（渲染进程也会打包 shared）。
// 认不准的一律返回 null：宁可漏审，也不误拦普通命令。

export type GateAction =
  /** repo：`-R/--repo` 写的仓库，或 PR 参数是链接时链接里的 owner/repo；都没有是 null（gh 按 dir 所在的仓库找）。 */
  /** nodeId：`gh api graphql` 的 mergePullRequest 按 GraphQL id 认 PR（这时 pr、repo 都是 null）；命令里读不出 id 时是 null。别的写法没有这个字段。host：查这个 id 要问的主机（`--hostname`），没写就没有这个字段。 */
  | { kind: "pr_merge"; dir: string | null; pr: string | null; repo: string | null; nodeId?: string | null; host?: string }
  /** `git merge`；pull：写了远端分支的 `git pull`（source 是 `origin/x`）。 */
  | { kind: "local_merge"; dir: string | null; source: string; pull?: true }
  /** source：推的是哪个本地分支（可能是 HEAD，即当前分支）。没写 `src:` 时和 target 同名。 */
  | { kind: "push"; dir: string | null; target: string; source?: string }
  /** detach：`--detach`，切过去以后不在任何分支上。 */
  | { kind: "switch"; dir: string | null; branch: string; create: boolean; detach?: true }
  /** `gh pr create`（BTL-273 的工作流程闸门）：head 是 --head 写的分支（去掉 `owner:`），没写是 null（当前分支）；draft：带了 --draft / -d。 */
  | { kind: "pr_create"; dir: string | null; head: string | null; draft: boolean; repo: string | null };

/**
 * PreToolUse Bash 的 shell 预筛选（BTL-292，hook-prefilter.ts）：命令里没有这些字样、也没有引号和反斜杠时，不起 shipherd-hook。
 * 没有引号和反斜杠时 splitSegments 切出来的每个词都是命令里原样的一段，所以下面每个分类函数（classifyGateCommand、gatePrCreate、
 * classifyPush，以及 PostToolUse 用的 classifyShip、classifyPrState）认得出的命令都含其中之一：要认 `git`、`gh` 这两个词。
 * 新加一种要认的写法、不含这些字样时，这里要一起加；hook-prefilter.test.ts 会把这些分类函数测试里的命令全部过一遍。
 */
export const HOOK_PREFILTER_WORDS: readonly string[] = ["git", "gh"];

/**
 * 分词并按 && || ; | & 换行切段。引号里的内容留在同一个词里，不当分隔符。
 * 重定向（`2>&1`、`> out.log`、`&>/dev/null`）和 heredoc 的正文在这里去掉：切完以后就分不出 `> x` 是重定向还是引号里的字了。
 */
function splitSegments(command: string): string[][] {
  const segments: string[][] = [];
  let tokens: string[] = [];
  let cur = "";
  let has = false; // 当前词是否存在（空引号 '' 也算）
  let quote: "'" | '"' | null = null;
  let redirect: "file" | "heredoc" | "heredoc-tabs" | null = null; // 下一个词是重定向的目标，不算命令的词
  let heredocs: { end: string; tabs: boolean }[] = []; // 这一行开了、正文还没到的 heredoc
  const endToken = (): void => {
    if (has && redirect === null) tokens.push(cur);
    else if (has) {
      if (redirect !== "file") heredocs.push({ end: cur, tabs: redirect === "heredoc-tabs" });
      redirect = null;
    }
    cur = "";
    has = false;
  };
  const endSegment = (): void => {
    endToken();
    if (tokens.length) segments.push(tokens);
    tokens = [];
    redirect = null;
  };
  /** 从 at（一行的开头）跳过 heredoc 的正文，返回后面命令的开头；找不到结束的那一行就不跳（`$((1<<2))` 不是 heredoc）。 */
  const skipHeredocs = (at: number): number => {
    for (const h of heredocs) {
      for (let p = at; p < command.length; ) {
        const nl = command.indexOf("\n", p);
        const line = command.slice(p, nl < 0 ? undefined : nl).replace(/\r$/, "");
        p = nl < 0 ? command.length : nl + 1;
        if ((h.tabs ? line.replace(/^\t+/, "") : line) === h.end) {
          at = p;
          break;
        }
      }
    }
    heredocs = [];
    return at;
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (quote) {
      if (c === quote) quote = null;
      // 双引号里的反斜杠只转义 $ ` " \ 和换行，别的照原样留着（bash 的规则）：`cd "C:\Users\me"` 的路径不能被吃掉。
      else if (c === "\\" && quote === '"' && i + 1 < command.length && '$`"\\\n'.includes(command[i + 1])) cur += command[++i];
      else cur += c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      has = true;
    } else if (c === "\\" && command[i + 1] === "\n") {
      i++; // 续行符：当空白处理，不是词
      endToken();
    } else if (c === "\\" && i + 1 < command.length) {
      cur += command[++i];
      has = true;
    } else if (c === " " || c === "\t" || c === "\r") endToken(); // \r：Windows 换行留下的
    else if (/^(?:&>|[<>](?!\())/.test(command.slice(i, i + 2))) {
      if (/^\d+$/.test(cur)) [cur, has] = ["", false]; // `2>`：文件描述符
      endToken();
      const op = /^(?:&>>?|<<<|<<-?|<>|[<>]&|>>|>\||[<>])/.exec(command.slice(i, i + 3))![0];
      redirect = op === "<<" ? "heredoc" : op === "<<-" ? "heredoc-tabs" : "file";
      i += op.length - 1;
    } else if (c === "\n") {
      endSegment();
      if (heredocs.length) i = skipHeredocs(i + 1) - 1;
    } else if (c === ";" || c === "|" || c === "&") endSegment();
    else {
      cur += c;
      has = true;
    }
  }
  endSegment();
  return segments;
}

const isOption = (t: string): boolean => t.startsWith("-") && t !== "-";

/** 取出非选项参数；valueOpts 里的选项会吃掉下一个词。 */
function positionals(args: string[], valueOpts: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (valueOpts.includes(a)) i++;
    else if (!isOption(a)) out.push(a);
  }
  return out;
}

/** 绝对路径：`/`、`\`、盘符，或家目录 `~`（`cd foo && cd ~/repo` 不能拼成 foo/~/repo）。 */
const isAbsDir = (d: string): boolean => /^([/\\~]|[A-Za-z]:)/.test(d);
const joinDir = (base: string | null, next: string): string => (base && !isAbsDir(next) ? `${base}/${next}` : next);

/** `gh pr merge` 合的是哪个仓库：`-R/--repo`（`--repo=x` 也算），否则 PR 参数是链接时取链接里的 owner/repo。`HOST/OWNER/REPO` 原样保留。 */
function prMergeRepo(args: string[], pr: string | null, env: string | null): string | null {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if ((a === "-R" || a === "--repo") && args[i + 1]) return args[i + 1];
    if (a.startsWith("--repo=") && a.length > 7) return a.slice(7);
    if (/^-R[^-]/.test(a) && a.length > 2) return a.slice(2).replace(/^=/, "") || null; // -Ro/r、-R=o/r
  }
  return (pr && prUrlRepo(pr)) || env;
}

/** PR 链接里的仓库：`https://HOST/owner/repo/pull/N`。github.com（含 www.）只留 owner/repo，GHE 带上主机名（和 -R 的写法一样）。 */
export function prUrlRepo(pr: string): string | null {
  const m = /^https?:\/\/([^/\s]+)\/([^/\s]+\/[^/\s]+)\/pull\/\d+/i.exec(pr);
  if (!m) return null;
  const host = m[1].toLowerCase().replace(/^www\./, "");
  return host === "github.com" ? m[2] : `${m[1]}/${m[2]}`;
}

/** gh pr 的这几个子命令会改 PR 的状态。 */
const PR_STATE_ACTIONS = ["merge", "close", "reopen"] as const;
export type PrStateAction = (typeof PR_STATE_ACTIONS)[number];
/** 带值的选项（merge、close、reopen 的并集）：找 PR 参数时跳过它们的值。 */
const GH_PR_VALUE_OPTS = ["-b", "--body", "-F", "--body-file", "-t", "--subject", "-A", "--author-email", "--match-head-commit", "-R", "--repo", "-c", "--comment"];

/**
 * tokens[i] 是 gh：`gh pr [选项] merge|close|reopen [PR] [选项]` 解析成子命令、PR（号、链接或分支；没写是当前分支，null）和仓库
 * （-R / --repo、PR 链接里的、GH_REPO）。别的 gh 命令返回 null。
 */
function ghPrCommand(tokens: string[], i: number, ghRepoEnv: string | null): { action: PrStateAction; pr: string | null; repo: string | null } | null {
  const s = ghPrSub(tokens, i);
  const action = s && PR_STATE_ACTIONS.find((a) => a === s.sub);
  if (!s || !action) return null;
  const pr = positionals(s.args, GH_PR_VALUE_OPTS)[0] ?? null;
  return { action, pr, repo: prMergeRepo(s.args, pr, ghRepoEnv) };
}

/** tokens[i] 是 gh：`gh pr [选项] <子命令> [参数]` 拆成子命令和参数（pr 和子命令之间的选项并进参数）。别的 gh 命令返回 null。 */
function ghPrSub(tokens: string[], i: number): { sub: string | undefined; args: string[] } | null {
  if (tokens[i] !== "gh" || tokens[i + 1] !== "pr") return null;
  // `gh pr -R o/r merge 12`：-R 也可以写在 pr 和子命令之间。
  let j = i + 2;
  const before: string[] = [];
  while (j < tokens.length && isOption(tokens[j])) {
    before.push(tokens[j]);
    if ((tokens[j] === "-R" || tokens[j] === "--repo") && j + 1 < tokens.length) before.push(tokens[++j]);
    j++;
  }
  return { sub: tokens[j], args: [...before, ...tokens.slice(j + 1)] };
}

/** `gh pr create` 的参数：--head / -H（`--head=x`、`owner:branch` 都认），--draft / -d，-R / --repo。 */
function prCreate(args: string[], dir: string | null, env: string | null): GateAction {
  let head: string | null = null;
  let draft = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if ((a === "--head" || a === "-H") && args[i + 1]) head = args[++i];
    else if (a.startsWith("--head=")) head = a.slice(7);
    else if (a === "--draft" || a === "-d") draft = true;
    else if (["-t", "--title", "-b", "--body", "-F", "--body-file", "-B", "--base", "-a", "--assignee", "-l", "--label", "-m", "--milestone", "-p", "--project", "-r", "--reviewer", "-T", "--template", "-R", "--repo"].includes(a)) i++;
  }
  const branch = head ? head.slice(head.indexOf(":") + 1) || null : null;
  return { kind: "pr_create", dir, head: branch, draft, repo: prMergeRepo(args, null, env) };
}

/** `gh api` 带值的选项，长短写法对到同一个名字。 */
const GH_API_VALUE_OPTS: Readonly<Record<string, string>> = {
  "-X": "method", "--method": "method", "-f": "field", "--raw-field": "field", "-F": "field", "--field": "field", "--hostname": "hostname",
  "-H": "", "--header": "", "--input": "", "-q": "", "--jq": "", "-t": "", "--template": "", "-p": "", "--preview": "", "--cache": "",
};

/**
 * `gh api` 里合并 PR 的两种写法，和 `gh pr merge` 走同一套审核（BTL-326）：
 * - REST：`PUT repos/<o>/<r>/pulls/<N>/merge`。同一个地址的 GET 是问合没合，不算。
 * - GraphQL：mergePullRequest，和 `gh pr merge --auto` 用的 enablePullRequestAutoMerge。
 * 请求体、查询写在文件里的（--input、query=@file）看不到，不认。
 */
function ghApiMerge(args: string[], dir: string | null, env: string | null): GateAction | null {
  let method = "";
  let host = "";
  let endpoint: string | null = null;
  const fields: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!isOption(a)) {
      endpoint ??= a;
      continue;
    }
    // `-X PUT`、`--method=PUT`、`-XPUT`、`-X=PUT`
    const eq = a.startsWith("--") ? a.indexOf("=") : -1;
    const name = a.startsWith("--") ? (eq < 0 ? a : a.slice(0, eq)) : a.slice(0, 2);
    const opt = GH_API_VALUE_OPTS[name];
    if (opt === undefined) continue;
    const value = a === name ? (args[++i] ?? "") : eq >= 0 ? a.slice(eq + 1) : a.slice(2).replace(/^=/, "");
    if (opt === "method") method = value.toUpperCase();
    else if (opt === "hostname") host = value;
    else if (opt === "field") fields.push(value);
  }
  if (endpoint === null) return null;
  if (endpoint === "graphql") {
    const query = fields.find((f) => f.startsWith("query="));
    if (!query || !/\b(?:mergePullRequest|enablePullRequestAutoMerge)\s*\(/.test(query)) return null;
    return { kind: "pr_merge", dir, pr: null, repo: null, nodeId: graphqlPrId(query, fields), ...(host && { host }) };
  }
  if (method !== "PUT") return null;
  // 完整 URL：https://api.github.com/repos/…，GHE 是 https://HOST/api/v3/repos/…
  const url = /^https?:\/\/([^/]+)\/(?:api\/v3\/)?(.*)$/i.exec(endpoint);
  if (url) host = url[1].replace(/^api\./i, "");
  const m = /^\/?repos\/(.+)\/pulls\/([^/]+)\/merge\/?$/.exec((url ? url[2] : endpoint).replace(/[?#].*$/, ""));
  if (!m) return null;
  // {owner}/{repo}、:owner/:repo 由 gh 按当前目录（或 GH_REPO）填。
  const repo = /\{(?:owner|repo)\}|(?:^|\/):(?:owner|repo)\b/.test(m[1]) ? env : host && host.toLowerCase() !== "github.com" ? `${host}/${m[1]}` : m[1];
  return { kind: "pr_merge", dir, pr: m[2], repo };
}

/** mergePullRequest 合的 PR 的 id：直接写在查询里、经变量传（`pullRequestId:$id` 加 `-f id=…`），或 `-f 'input[pullRequestId]=…'`。读不出是 null。 */
function graphqlPrId(query: string, fields: string[]): string | null {
  const literal = /\bpullRequestId\s*:\s*"([^"]+)"/.exec(query);
  if (literal) return literal[1];
  const variable = /\bpullRequestId\s*:\s*\$(\w+)/.exec(query);
  const given = fields.find((f) => (variable !== null && f.startsWith(`${variable[1]}=`)) || /^\w+\[pullRequestId\]=/.test(f));
  return given ? given.slice(given.indexOf("=") + 1) || null : null;
}

/** `git pull <remote> <分支>` 把那个远端分支合进（或 rebase 进）当前分支。没写分支的是更新当前分支自己，不算。 */
function pullSource(args: string[]): string | null {
  const [remote, refspec] = positionals(args, ["-s", "--strategy", "-X", "--strategy-option", "-o", "--server-option", "-j", "--jobs", "--depth", "--deepen", "--upload-pack"]);
  const src = refspec?.replace(/^\+/, "").split(":")[0].replace(/^refs\/heads\//, "");
  if (!src) return null;
  // remote 写成 URL 或目录（`git pull . x`）时没有对应的远端跟踪分支，只留分支名。
  return /^[\w-]+$/.test(remote) ? `${remote}/${src}` : src;
}

function classifySegment(tokens: string[], dir: string | null): GateAction | null {
  let i = 0;
  let ghRepoEnv: string | null = null; // GH_REPO=o/r gh pr merge 12
  while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) {
    if (tokens[i].startsWith("GH_REPO=") && tokens[i].length > 8) ghRepoEnv = tokens[i].slice(8);
    i++;
  }
  const cmd = tokens[i];
  if (cmd === "gh") {
    if (tokens[i + 1] === "api") return ghApiMerge(tokens.slice(i + 2), dir, ghRepoEnv);
    const s = ghPrSub(tokens, i);
    if (s && (s.sub === "create" || s.sub === "new")) return prCreate(s.args, dir, ghRepoEnv);
    const c = ghPrCommand(tokens, i, ghRepoEnv);
    return c && c.action === "merge" ? { kind: "pr_merge", dir, pr: c.pr, repo: c.repo } : null;
  }
  if (cmd !== "git") return null;
  i++;
  // git 的全局选项：-C <dir>、-c k=v
  while (i < tokens.length && isOption(tokens[i])) {
    if (tokens[i] === "-C" && i + 1 < tokens.length) {
      dir = joinDir(dir, tokens[i + 1]);
      i += 2;
    } else if (tokens[i] === "-c") i += 2;
    else i++;
  }
  const sub = tokens[i];
  const args = tokens.slice(i + 1);
  if (sub === "merge") {
    if (args.some((a) => a === "--abort" || a === "--continue" || a === "--quit")) return null;
    const source = positionals(args, ["-m", "--message", "-F", "--file", "-s", "--strategy", "-X", "--strategy-option"])[0];
    return source ? { kind: "local_merge", dir, source } : null;
  }
  if (sub === "pull") {
    const source = pullSource(args);
    return source ? { kind: "local_merge", dir, source, pull: true } : null;
  }
  if (sub === "push") {
    const pos = positionals(args, ["--repo", "-o", "--push-option", "--receive-pack", "--exec"]);
    const refspec = pos[1]; // pos[0] 是 remote；没写远端分支就是推自己的 branch
    if (!refspec) return null;
    const colon = refspec.lastIndexOf(":");
    const dst = colon >= 0 ? refspec.slice(colon + 1) : refspec;
    const branchName = (r: string) => r.replace(/^\+/, "").replace(/^refs\/heads\//, "");
    const target = branchName(dst);
    if (!target) return null;
    // 没写 `src:` 时推的是同名的本地分支（在 dms-2 上 git push origin main 推的是本地 main），不是当前分支。
    const source = colon >= 0 ? branchName(refspec.slice(0, colon)) : target;
    // `:main` 是删除远端分支，不是合并。
    return source ? { kind: "push", dir, target, source } : null;
  }
  if (sub === "checkout" || sub === "switch") {
    if (args.includes("--")) return null; // 还原文件，不是切分支
    const createOpts = sub === "checkout" ? ["-b", "-B"] : ["-c", "-C", "--create", "--force-create"];
    const ci = args.findIndex((a) => createOpts.includes(a));
    if (ci >= 0) {
      const branch = args[ci + 1];
      return branch && !isOption(branch) ? { kind: "switch", dir, branch, create: true } : null;
    }
    const [branch, ...paths] = positionals(args, []);
    // `git checkout main a.txt` 是从 main 取文件，不是切分支。
    if (!branch || branch === "." || paths.length > 0) return null;
    if (args.includes("--detach") || args.includes("-d")) return { kind: "switch", dir, branch, create: false, detach: true };
    // `-t origin/x`：新建跟踪它的本地分支 x。
    if (args.some((a) => a === "-t" || a.startsWith("--track")) && branch.includes("/")) return { kind: "switch", dir, branch: branch.slice(branch.indexOf("/") + 1), create: true };
    return { kind: "switch", dir, branch, create: false };
  }
  return null;
}

/** 命令里认得出的所有动作，按出现的顺序。 */
export function gateActions(command: string): GateAction[] {
  const out: GateAction[] = [];
  let dir: string | null = null;
  for (const tokens of splitSegments(command)) {
    let i = 0;
    while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) i++;
    if (tokens[i] === "cd") {
      // cd 的目录作用到后面的段；连着几个相对的 cd 要拼起来（`cd repo && cd sub`），和 classifyShip 一样。
      if (tokens[i + 1]) dir = joinDir(dir, tokens[i + 1]);
      continue;
    }
    const action = classifySegment(tokens, dir);
    if (action) out.push(action);
  }
  return out;
}

/** 推自己的分支到同名远端分支（`git push -u origin feature/x`）：不用审核。 */
export const isOwnPush = (a: GateAction): boolean => a.kind === "push" && !!a.source && a.source !== "HEAD" && a.source === a.target;

/**
 * 命令的主动作：第一个合并或推送；没有就是切分支，再没有是推自己的分支、开 PR。推自己的分支、切分支、开 PR 后面还有合并时
 * （`git push -u origin feature/x && gh pr merge -R o/r 12`、`git checkout main && git merge x`、`gh pr create … && gh pr merge --auto`）
 * 审核后面那个合并。一条命令有好几个动作时，闸门按 gateActions 的顺序逐个看（请求里的 steps，BTL-326）。
 */
export function classifyGateCommand(command: string): GateAction | null {
  const all = gateActions(command);
  return (
    all.find((a) => a.kind !== "switch" && a.kind !== "pr_create" && !isOwnPush(a)) ??
    all.find((a) => a.kind === "switch") ??
    // 推自己的分支再开 PR：主动作仍是推送（跑完以后照旧马上查一次），开 PR 由 gatePrCreate 带上、闸门先审。
    all.find(isOwnPush) ??
    all[0] ??
    null
  );
}

export type PrCreateAction = Extract<GateAction, { kind: "pr_create" }>;
export type SwitchAction = Extract<GateAction, { kind: "switch" }>;

/**
 * 命令里的 `gh pr create`（没有为 null）。classifyGateCommand 只返回一个动作：前面有别的要审的动作时
 * （`git push origin HEAD && gh pr create`、`gh pr create && gh pr merge --auto`），开 PR 这一步也要单独审（BTL-273）。
 */
export function gatePrCreate(command: string): PrCreateAction | null {
  return gateActions(command).find((a) => a.kind === "pr_create") ?? null;
}

/**
 * push 前的重检查（契约 4.5）用：认出任何真正会推送的 `git push`（不要求写 refspec，和合并总控的 classifyGateCommand 分开，
 * 那边的行为不变）。--dry-run / -n、只删除远端分支（--delete、-d、`:branch`）不算。dir 是 `git -C` 或前面 `cd` 的目录。
 */
export function classifyPush(command: string): { dir: string | null } | null {
  if (!/\bpush\b/.test(command)) return null;
  let dir: string | null = null;
  for (const tokens of splitSegments(command)) {
    let i = 0;
    while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) i++;
    if (tokens[i] === "cd") {
      if (tokens[i + 1]) dir = joinDir(dir, tokens[i + 1]);
      continue;
    }
    if (tokens[i] !== "git") continue;
    i++;
    let segDir = dir;
    while (i < tokens.length && isOption(tokens[i])) {
      if (tokens[i] === "-C" && i + 1 < tokens.length) {
        segDir = joinDir(segDir, tokens[i + 1]);
        i += 2;
      } else if (tokens[i] === "-c") i += 2;
      else i++;
    }
    if (tokens[i] !== "push") continue;
    const args = tokens.slice(i + 1);
    if (args.some((a) => a === "--dry-run" || a === "-n" || a === "--delete" || a === "-d" || /^-[a-zA-Z]*[nd][a-zA-Z]*$/.test(a))) continue;
    const pos = positionals(args, ["--repo", "-o", "--push-option", "--receive-pack", "--exec"]);
    const refspecs = pos.slice(1);
    if (refspecs.length > 0 && refspecs.every((r) => r.startsWith(":"))) continue;
    return { dir: segDir };
  }
  return null;
}

/** 一条推送或开 PR 的命令（工作流 W：记下分支是谁的）。dir 是 `git -C` 或前面 `cd` 的目录，相对 hook 的 cwd。 */
export type ShipCommand =
  /** branch：推到远端的哪个分支；HEAD 或没写 refspec 时是当前分支（null，由调用方在 dir 里查）。 */
  | { kind: "push"; dir: string | null; branch: string | null }
  /** head：--head 写的分支（去掉 `owner:`）；没写是当前分支（null）。 */
  | { kind: "pr_create"; dir: string | null; head: string | null };

const remoteBranch = (r: string): string => r.replace(/^\+/, "").replace(/^refs\/heads\//, "");

/**
 * 命令里所有真正推送分支的 `git push` 和 `gh pr create`，按出现的顺序。--dry-run、只删除远端分支、只推 tag 的不算。
 * 认不准的不返回（最多是少记一次分支是谁的）。
 */
export function classifyShip(command: string): ShipCommand[] {
  if (!/\bpush\b|\bpr\b/.test(command)) return [];
  const out: ShipCommand[] = [];
  let dir: string | null = null;
  for (const raw of splitSegments(command)) {
    const tokens = shipTokens(raw);
    let i = 0;
    while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) i++;
    if (tokens[i] === "cd") {
      if (tokens[i + 1]) dir = joinDir(dir, tokens[i + 1]);
      continue;
    }
    if (tokens[i] === "gh" && tokens[i + 1] === "pr" && tokens[i + 2] === "create") {
      const args = tokens.slice(i + 3);
      const h = args.findIndex((a) => a === "--head" || a === "-H");
      const eq = args.find((a) => a.startsWith("--head="));
      const raw = h >= 0 ? (args[h + 1] ?? null) : eq ? eq.slice("--head=".length) : null;
      const head = raw ? raw.slice(raw.indexOf(":") + 1) || null : null;
      out.push({ kind: "pr_create", dir, head });
      continue;
    }
    if (tokens[i] !== "git") continue;
    i++;
    let segDir = dir;
    while (i < tokens.length && isOption(tokens[i])) {
      if (tokens[i] === "-C" && i + 1 < tokens.length) {
        segDir = joinDir(segDir, tokens[i + 1]);
        i += 2;
      } else if (tokens[i] === "-c") i += 2;
      else i++;
    }
    if (tokens[i] !== "push") continue;
    const args = tokens.slice(i + 1);
    if (args.some((a) => a === "--dry-run" || a === "-n" || a === "--delete" || a === "-d" || /^-[a-zA-Z]*[nd][a-zA-Z]*$/.test(a))) continue;
    if (args.some((a) => a === "--tags" || a === "--mirror" || a === "--all" || a === "--branches")) continue;
    const pos = positionals(args, ["--repo", "-o", "--push-option", "--receive-pack", "--exec"]);
    const refspecs = pos.slice(1).filter((r) => !r.startsWith(":"));
    if (pos.length > 1 && refspecs.length === 0) continue;
    if (refspecs.length === 0) out.push({ kind: "push", dir: segDir, branch: null });
    for (const r of refspecs) {
      const dst = remoteBranch(r.slice(r.lastIndexOf(":") + 1));
      // 推 tag（refs/tags/…）不是分支。
      if (/^refs\/(?!heads\/)/.test(dst)) continue;
      out.push({ kind: "push", dir: segDir, branch: dst && dst !== "HEAD" ? dst : null });
    }
  }
  return out;
}

/** 一条改 PR 状态的命令（BTL-270：跑完马上重读这个 PR）。dir 是前面 `cd` 的目录；pr 没写是当前分支（null）。 */
export interface PrStateCommand {
  action: PrStateAction;
  dir: string | null;
  pr: string | null;
  repo: string | null;
}

/** 命令里所有的 `gh pr merge|close|reopen`，按出现的顺序。认不准的不返回（最多是等下一轮轮询才看到）。 */
export function classifyPrState(command: string): PrStateCommand[] {
  if (!/\bgh\b/.test(command) || !/\b(?:merge|close|reopen)\b/.test(command)) return [];
  const out: PrStateCommand[] = [];
  let dir: string | null = null;
  for (const raw of splitSegments(command)) {
    const tokens = shipTokens(raw);
    let i = 0;
    let ghRepoEnv: string | null = null;
    while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i])) {
      if (tokens[i].startsWith("GH_REPO=") && tokens[i].length > 8) ghRepoEnv = tokens[i].slice(8);
      i++;
    }
    if (tokens[i] === "cd") {
      if (tokens[i + 1]) dir = joinDir(dir, tokens[i + 1]);
      continue;
    }
    const c = ghPrCommand(tokens, i, ghRepoEnv);
    if (c) out.push({ action: c.action, dir, pr: c.pr, repo: c.repo });
  }
  return out;
}

/**
 * classifyShip 用的一段词：把命令替换和子 shell 的开头剥掉（`PR=$(gh pr create …)`、`(cd /wt && git push)`），结尾的 `)` 也去掉。
 */
function shipTokens(tokens: string[]): string[] {
  const out: string[] = [];
  for (let t of tokens) {
    if (out.length === 0) {
      const sub = /^(?:[A-Za-z_][A-Za-z0-9_]*=)?(?:\$\(|`|\()+(.*)$/.exec(t);
      if (sub) {
        t = sub[1];
        if (t === "") continue;
      }
    }
    t = t.replace(/[)`]+$/, "");
    if (t !== "") out.push(t);
  }
  return out;
}
