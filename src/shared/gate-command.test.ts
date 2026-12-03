import { describe, expect, it } from "vitest";
import { classifyBypass, classifyGateCommand, classifyPush, classifyShip, classifyPrState, gatePrCreate, gateReviewAct } from "./gate-command";

describe("classifyGateCommand", () => {
  it("recognises gh pr merge", () => {
    expect(classifyGateCommand("gh pr merge 12 --squash")).toEqual({ kind: "pr_merge", dir: null, pr: "12", repo: null });
    expect(classifyGateCommand("gh pr merge --auto --squash")).toEqual({ kind: "pr_merge", dir: null, pr: null, repo: null });
    expect(classifyGateCommand("cd /w/backend && gh pr merge https://github.com/a/b/pull/7")).toEqual({
      kind: "pr_merge",
      dir: "/w/backend",
      pr: "https://github.com/a/b/pull/7",
      repo: "a/b",
    });
  });
  it("takes the repository of gh pr merge from -R/--repo or the PR link (BTL-267)", () => {
    expect(classifyGateCommand("gh pr merge 868 -R org/dems --squash")).toEqual({ kind: "pr_merge", dir: null, pr: "868", repo: "org/dems" });
    expect(classifyGateCommand("gh pr merge --repo org/dems 868")).toEqual({ kind: "pr_merge", dir: null, pr: "868", repo: "org/dems" });
    expect(classifyGateCommand("gh pr merge --repo=org/dems 868")).toEqual({ kind: "pr_merge", dir: null, pr: "868", repo: "org/dems" });
    expect(classifyGateCommand("gh pr merge 5 -R ghe.corp/org/dems")).toEqual({ kind: "pr_merge", dir: null, pr: "5", repo: "ghe.corp/org/dems" });
    // -R 优先于链接。
    expect(classifyGateCommand("gh pr merge https://github.com/a/b/pull/7 -R c/d")).toMatchObject({ repo: "c/d" });
    // 连写的 -Ro/r、写在 pr 和 merge 之间的 -R、GH_REPO 环境变量。
    expect(classifyGateCommand("gh pr merge 12 -Rorg/dems")).toEqual({ kind: "pr_merge", dir: null, pr: "12", repo: "org/dems" });
    expect(classifyGateCommand("gh pr -R org/dems merge 12 --squash")).toEqual({ kind: "pr_merge", dir: null, pr: "12", repo: "org/dems" });
    expect(classifyGateCommand("gh pr --repo=org/dems merge 12")).toEqual({ kind: "pr_merge", dir: null, pr: "12", repo: "org/dems" });
    expect(classifyGateCommand("GH_REPO=org/dems gh pr merge 12")).toEqual({ kind: "pr_merge", dir: null, pr: "12", repo: "org/dems" });
    expect(classifyGateCommand("GH_REPO=org/dems gh pr merge 12 -R c/d")).toMatchObject({ repo: "c/d" });
    expect(classifyGateCommand("gh pr view 12 -R org/dems")).toBeNull();
    expect(classifyGateCommand("gh pr -R org/dems view 12")).toBeNull();
  });
  it("reads -R=o/r and the repository of a www.github.com or GHE PR link (BTL-267 review)", () => {
    expect(classifyGateCommand("gh pr merge 12 -R=org/dems")).toEqual({ kind: "pr_merge", dir: null, pr: "12", repo: "org/dems" });
    expect(classifyGateCommand("gh pr -R=org/dems merge 12")).toMatchObject({ repo: "org/dems" });
    expect(classifyGateCommand("gh pr merge https://www.github.com/a/b/pull/7")).toMatchObject({ repo: "a/b" });
    expect(classifyGateCommand("gh pr merge https://GitHub.com/a/b/pull/7")).toMatchObject({ repo: "a/b" });
    expect(classifyGateCommand("gh pr merge https://ghe.corp/a/b/pull/7")).toMatchObject({ repo: "ghe.corp/a/b" });
    expect(classifyGateCommand("gh pr merge https://ghe.corp/a/b/issues/7")).toMatchObject({ repo: null });
  });
  it("checks what follows a push of a branch to its own name (BTL-267 review)", () => {
    expect(classifyGateCommand("git push -u origin feature/x && gh pr merge 12 -R org/dems")).toEqual({ kind: "pr_merge", dir: null, pr: "12", repo: "org/dems" });
    expect(classifyGateCommand("git push origin feature/x && git push origin feature/x:main")).toEqual({ kind: "push", dir: null, target: "main", source: "feature/x" });
    // 只有它自己、或者后面没有要审核的：照旧是这个 push。
    expect(classifyGateCommand("git push -u origin feature/x")).toEqual({ kind: "push", dir: null, target: "feature/x", source: "feature/x" });
    expect(classifyGateCommand("git push -u origin feature/x && pnpm test")).toEqual({ kind: "push", dir: null, target: "feature/x", source: "feature/x" });
    // 推 HEAD 的不算推自己的分支。
    expect(classifyGateCommand("git push origin HEAD:main && gh pr merge 12")).toMatchObject({ kind: "push", target: "main" });
  });
  it("joins consecutive relative cd directories (BTL-267)", () => {
    expect(classifyGateCommand("cd /w && cd api && git merge x")).toEqual({ kind: "local_merge", dir: "/w/api", source: "x" });
    expect(classifyGateCommand("cd api && cd /abs && git merge x")).toEqual({ kind: "local_merge", dir: "/abs", source: "x" });
    expect(classifyGateCommand("cd api; cd sub; gh pr merge 3")).toMatchObject({ dir: "api/sub" });
    // `~` 开头是家目录，不拼到前一个目录后面。
    expect(classifyGateCommand("cd foo && cd ~/repo && git merge x")).toEqual({ kind: "local_merge", dir: "~/repo", source: "x" });
  });
  it("recognises git merge, with -C and env prefixes", () => {
    expect(classifyGateCommand("git -C ../frontend merge feat/x --no-ff")).toEqual({ kind: "local_merge", dir: "../frontend", source: "feat/x" });
    expect(classifyGateCommand("FOO=1 git merge dms-2")).toEqual({ kind: "local_merge", dir: null, source: "dms-2" });
    expect(classifyGateCommand("pnpm test && git merge x")).toEqual({ kind: "local_merge", dir: null, source: "x" });
  });
  it("recognises git push with a remote branch", () => {
    expect(classifyGateCommand("git push origin HEAD:main")).toEqual({ kind: "push", dir: null, target: "main", source: "HEAD" });
    // 没写 `src:`：推的是同名的本地分支，不管当前在哪个分支上。
    expect(classifyGateCommand("git push origin main")).toEqual({ kind: "push", dir: null, target: "main", source: "main" });
    expect(classifyGateCommand("git push -u origin dms-1")).toEqual({ kind: "push", dir: null, target: "dms-1", source: "dms-1" });
    expect(classifyGateCommand("git push origin HEAD")).toEqual({ kind: "push", dir: null, target: "HEAD", source: "HEAD" });
  });
  it("takes the source of an explicit src:dst refspec", () => {
    expect(classifyGateCommand("git push origin feat:main")).toEqual({ kind: "push", dir: null, target: "main", source: "feat" });
    expect(classifyGateCommand("git push origin +refs/heads/feat/x:refs/heads/main")).toEqual({ kind: "push", dir: null, target: "main", source: "feat/x" });
    // 删除远端分支（:main）不是合并。
    expect(classifyGateCommand("git push origin :main")).toBeNull();
  });
  it("keeps Windows backslashes in double-quoted paths, as bash does", () => {
    expect(classifyGateCommand('cd "C:\\Users\\me\\repo" && git merge feat/x')).toEqual({ kind: "local_merge", dir: "C:\\Users\\me\\repo", source: "feat/x" });
    expect(classifyGateCommand('git -C "D:\\work\\api" push origin HEAD:main')).toEqual({ kind: "push", dir: "D:\\work\\api", target: "main", source: "HEAD" });
    expect(classifyGateCommand("cd 'C:\\Users\\me' && gh pr merge 3")).toEqual({ kind: "pr_merge", dir: "C:\\Users\\me", pr: "3", repo: null });
    // 双引号里 \" \\ \$ 仍是转义。
    expect(classifyGateCommand('cd "a\\"b\\\\c\\$d" && git merge x')).toEqual({ kind: "local_merge", dir: 'a"b\\c$d', source: "x" });
    expect(classifyGateCommand("cd /c/Users/me/repo && git merge x")).toEqual({ kind: "local_merge", dir: "/c/Users/me/repo", source: "x" });
    expect(classifyGateCommand("cd C:/w/api\r\ngit merge x\r\n")).toEqual({ kind: "local_merge", dir: "C:/w/api", source: "x" });
  });
  it("recognises branch switches", () => {
    expect(classifyGateCommand("git checkout -b dms-3")).toEqual({ kind: "switch", dir: null, branch: "dms-3", create: true });
    expect(classifyGateCommand("git switch dms-1")).toEqual({ kind: "switch", dir: null, branch: "dms-1", create: false });
    expect(classifyGateCommand("git switch -c dms-4")).toEqual({ kind: "switch", dir: null, branch: "dms-4", create: true });
  });
  it("returns the first reviewed segment and applies cd to later segments", () => {
    expect(classifyGateCommand("cd /w && git status; git merge a || git merge b")).toEqual({ kind: "local_merge", dir: "/w", source: "a" });
  });
  it("treats backslash-newline as whitespace", () => {
    expect(classifyGateCommand("git push origin \\\n HEAD:main")).toEqual({ kind: "push", dir: null, target: "main", source: "HEAD" });
    expect(classifyGateCommand("git merge \\\n feat/x")).toEqual({ kind: "local_merge", dir: null, source: "feat/x" });
    expect(classifyGateCommand("gh pr merge \\\n 12")).toEqual({ kind: "pr_merge", dir: null, pr: "12", repo: null });
    expect(classifyGateCommand("git -C d \\\n merge x")).toEqual({ kind: "local_merge", dir: "d", source: "x" });
  });
  it("recognises gh pr create with --head and --draft (BTL-273)", () => {
    expect(classifyGateCommand("gh pr create --fill")).toEqual({ kind: "pr_create", dir: null, head: null, draft: false, repo: null });
    expect(classifyGateCommand(`cd repo && gh pr create -t "x" --draft -H me:feature/a`)).toEqual({ kind: "pr_create", dir: "repo", head: "feature/a", draft: true, repo: null });
    expect(classifyGateCommand("gh pr new -d --head=feature/b -R o/r")).toEqual({ kind: "pr_create", dir: null, head: "feature/b", draft: true, repo: "o/r" });
    // 标题里有 -d 不是 draft
    expect(classifyGateCommand(`gh pr create -t "-d" -b x`)).toMatchObject({ draft: false });
  });

  it("checks a merge that follows gh pr create in the same command (BTL-273)", () => {
    expect(classifyGateCommand("gh pr create --fill && gh pr merge --auto")).toMatchObject({ kind: "pr_merge" });
    expect(classifyGateCommand("git push -u origin feature/x && gh pr create --fill")).toMatchObject({ kind: "push", source: "feature/x" });
    expect(gatePrCreate("git push -u origin feature/x && gh pr create --fill")).toMatchObject({ kind: "pr_create" });
    // 推 HEAD 时主动作是推送（可能推到别的分支，要照常审）；开 PR 由 gatePrCreate 另外带上
    expect(classifyGateCommand("git push -u origin HEAD && gh pr create --fill")).toMatchObject({ kind: "push" });
    expect(gatePrCreate("git push -u origin HEAD && cd sub && gh pr create --fill -d")).toEqual({ kind: "pr_create", dir: "sub", head: null, draft: true, repo: null });
    expect(gatePrCreate("git push origin HEAD:feat")).toBeNull();
  });

  it("recognises gh pr ready and asking Copilot for a review (BTL-296)", () => {
    expect(classifyGateCommand("gh pr ready")).toEqual({ kind: "pr_ready", dir: null, pr: null, repo: null });
    expect(classifyGateCommand("cd wt && gh pr ready 12 -R o/r")).toEqual({ kind: "pr_ready", dir: "wt", pr: "12", repo: "o/r" });
    expect(classifyGateCommand("gh pr ready https://github.com/o/r/pull/7")).toEqual({ kind: "pr_ready", dir: null, pr: "https://github.com/o/r/pull/7", repo: "o/r" });
    expect(classifyGateCommand("gh pr ready 12 --undo")).toBeNull();
    expect(classifyGateCommand("gh pr edit 12 --add-reviewer @copilot")).toEqual({ kind: "pr_review", dir: null, pr: "12", repo: null });
    expect(classifyGateCommand("gh pr edit --title x --add-reviewer=alice,Copilot -R o/r")).toEqual({ kind: "pr_review", dir: null, pr: null, repo: "o/r" });
    expect(classifyGateCommand("gh pr edit 12 --add-reviewer alice")).toBeNull();
    expect(classifyGateCommand("gh pr edit 12 --remove-reviewer copilot")).toBeNull();
    expect(classifyGateCommand("gh api -X POST repos/o/r/pulls/12/copilot-code-review")).toEqual({ kind: "pr_review", dir: null, pr: "12", repo: "o/r" });
    expect(classifyGateCommand(`gh api --method POST /repos/{owner}/{repo}/pulls/3/requested_reviewers -f "reviewers[]=copilot-pull-request-reviewer[bot]"`))
      .toEqual({ kind: "pr_review", dir: null, pr: "3", repo: null });
    // 请人、撤掉 reviewer、别的接口：不管。
    expect(classifyGateCommand(`gh api -X POST repos/o/r/pulls/3/requested_reviewers -f "reviewers[]=alice"`)).toBeNull();
    expect(classifyGateCommand(`gh api -X DELETE repos/o/r/pulls/3/requested_reviewers -f "reviewers[]=copilot-pull-request-reviewer[bot]"`)).toBeNull();
    expect(classifyGateCommand("gh api repos/o/r/pulls/3/comments")).toBeNull();
    // 先开 PR 再标 ready：审 ready，开 PR 由 gatePrCreate 带上。
    expect(classifyGateCommand("gh pr create -d --fill && gh pr ready")).toMatchObject({ kind: "pr_ready" });
    expect(gatePrCreate("gh pr create -d --fill && gh pr ready")).toMatchObject({ kind: "pr_create", draft: true });
  });

  it("a ready or Copilot request in front of a merge or push doesn't hide it: the merge is the main action, the request is carried (BTL-296)", () => {
    expect(classifyGateCommand("gh pr ready 12 && gh pr merge 12 --squash")).toMatchObject({ kind: "pr_merge", pr: "12" });
    expect(gateReviewAct("gh pr ready 12 && gh pr merge 12 --squash")).toEqual({ kind: "pr_ready", dir: null, pr: "12", repo: null });
    expect(classifyGateCommand("gh pr edit 12 --add-reviewer copilot && gh pr merge 12 --auto")).toMatchObject({ kind: "pr_merge" });
    expect(gateReviewAct("gh pr edit 12 --add-reviewer copilot && gh pr merge 12 --auto")).toMatchObject({ kind: "pr_review", pr: "12" });
    expect(classifyGateCommand("gh api -X POST repos/o/r/pulls/12/copilot-code-review && git push origin HEAD:main")).toMatchObject({ kind: "push", target: "main" });
    expect(gateReviewAct("gh api -X POST repos/o/r/pulls/12/copilot-code-review && git push origin HEAD:main")).toMatchObject({ kind: "pr_review" });
    // 反过来写也一样带上
    expect(classifyGateCommand("git switch x && gh pr ready")).toMatchObject({ kind: "switch" });
    expect(gateReviewAct("git switch x && gh pr ready")).toMatchObject({ kind: "pr_ready" });
    expect(gateReviewAct("cd wt && gh pr merge 12 --auto && gh pr ready 12")).toEqual({ kind: "pr_ready", dir: "wt", pr: "12", repo: null });
    // 只有推自己的分支：主动作仍是推送
    expect(classifyGateCommand("git push -u origin feat && gh pr ready")).toMatchObject({ kind: "push" });
    expect(gateReviewAct("gh pr merge 12")).toBeNull();
  });

  it("gh api review requests: GET is read-only, full URLs, query strings, --input and GraphQL (BTL-296)", () => {
    // 没写 -X 也没写字段：gh 发 GET，只是读
    expect(classifyGateCommand("gh api repos/o/r/pulls/3/copilot-code-review")).toBeNull();
    expect(classifyGateCommand(`gh api repos/o/r/pulls/3/requested_reviewers --jq '.users[] | select(.login == "Copilot")'`)).toBeNull();
    // 有字段、没写 -X：gh 发 POST
    expect(classifyGateCommand(`gh api repos/o/r/pulls/3/requested_reviewers -f "reviewers[]=Copilot"`)).toMatchObject({ kind: "pr_review", pr: "3" });
    // 仓库名带 copilot 不算请 Copilot
    expect(classifyGateCommand(`gh api repos/o/copilot-x/pulls/3/requested_reviewers -f "reviewers[]=alice"`)).toBeNull();
    // 请求体在文件里：看不到，当作可能请了
    expect(classifyGateCommand("gh api repos/o/r/pulls/3/requested_reviewers --input body.json")).toMatchObject({ kind: "pr_review", repo: "o/r" });
    expect(classifyGateCommand("gh api -X POST https://api.github.com/repos/o/r/pulls/3/copilot-code-review")).toEqual({ kind: "pr_review", dir: null, pr: "3", repo: "o/r" });
    expect(classifyGateCommand(`gh api -X POST "repos/o/r/pulls/3/requested_reviewers?x=1" -f "reviewers[]=copilot"`)).toMatchObject({ kind: "pr_review", pr: "3" });
    expect(classifyGateCommand(`gh api graphql -f query='mutation { requestReviews(input: {pullRequestId: "PR_x", botIds: ["B_1"]}) { clientMutationId } }'`))
      .toEqual({ kind: "pr_review", dir: null, pr: null, repo: null });
    expect(classifyGateCommand(`gh api graphql -f query='mutation { requestReviews(input: {pullRequestId: "PR_x", userIds: ["U_1"]}) { clientMutationId } }'`)).toBeNull();
    expect(classifyGateCommand(`gh api graphql -f query='{ viewer { login } }'`)).toBeNull();
    // GHE：主机写进仓库，闸门按那台主机读 PR
    expect(classifyGateCommand("gh api --hostname ghe.x -X POST repos/o/r/pulls/12/copilot-code-review")).toEqual({ kind: "pr_review", dir: null, pr: "12", repo: "ghe.x/o/r" });
    expect(classifyGateCommand("gh api -X POST https://GHE.x/api/v3/repos/o/r/pulls/12/copilot-code-review")).toMatchObject({ repo: "ghe.x/o/r" });
    expect(classifyGateCommand("gh api --hostname github.com -X POST repos/o/r/pulls/12/copilot-code-review")).toMatchObject({ repo: "o/r" });
  });

  it("only Copilot's own names count as Copilot; a person or team with copilot in the name doesn't (BTL-296 follow-up)", () => {
    for (const r of ["copilot-fan", "org/copilot-team", "mycopilot"]) {
      expect(classifyGateCommand(`gh pr edit 12 --add-reviewer ${r}`), r).toBeNull();
      expect(classifyGateCommand(`gh pr create -d -r ${r}`), r).not.toHaveProperty("copilot");
      expect(classifyGateCommand(`gh api -X POST repos/o/r/pulls/3/requested_reviewers -f "reviewers[]=${r}"`), r).toBeNull();
      expect(classifyGateCommand(`gh api graphql -f query='mutation { requestReviews(input: {pullRequestId: "PR_x", userLogins: ["${r}"]}) { clientMutationId } }'`), r).toBeNull();
    }
    for (const r of ["copilot", "@Copilot", "copilot-pull-request-reviewer[bot]", "Copilot-Pull-Request-Reviewer"]) {
      expect(classifyGateCommand(`gh pr edit 12 --add-reviewer alice,${r}`), r).toMatchObject({ kind: "pr_review" });
      expect(classifyGateCommand(`gh api -X POST repos/o/r/pulls/3/requested_reviewers -f "reviewers[]=${r}"`), r).toMatchObject({ kind: "pr_review" });
    }
    expect(classifyGateCommand(`gh api graphql -f query='mutation { requestReviews(input: {pullRequestId: "PR_x", userLogins: ["copilot"]}) { clientMutationId } }'`)).toMatchObject({ kind: "pr_review" });
  });

  it("GraphQL review requests naming Copilot through variables or botLogins are still caught; a person through variables isn't (BTL-296 follow-up)", () => {
    const m = `mutation($l:[String!]!){requestReviewsByLogin(input:{pullRequestId:"PR_x",userLogins:$l}){clientMutationId}}`;
    expect(classifyGateCommand(`gh api graphql -f query='${m}' -f 'l[]=copilot-pull-request-reviewer'`)).toMatchObject({ kind: "pr_review" });
    expect(classifyGateCommand(`gh api graphql -f query='${m}' -f 'l[]=alice' -f 'l[]=@copilot'`)).toMatchObject({ kind: "pr_review" });
    expect(classifyGateCommand(`gh api graphql -f query='${m}' -f 'l[]=copilot-fan'`)).toBeNull();
    const bots = `mutation($b:[String!]!){requestReviewsByLogin(input:{pullRequestId:"PR_x",botLogins:$b}){clientMutationId}}`;
    expect(classifyGateCommand(`gh api graphql -f query='${bots}' -f 'b[]=some-bot'`)).toMatchObject({ kind: "pr_review" });
  });

  it("gh api graphql markPullRequestReadyForReview is marking ready (BTL-296 follow-up)", () => {
    const q = `gh api graphql -f query='mutation { markPullRequestReadyForReview(input: {pullRequestId: "PR_x"}) { clientMutationId } }'`;
    expect(classifyGateCommand(q)).toEqual({ kind: "pr_ready", dir: null, pr: null, repo: null });
    expect(gateReviewAct(`${q} && gh pr merge --auto`)).toMatchObject({ kind: "pr_ready" });
    expect(classifyGateCommand(`gh api graphql -f query='mutation { convertPullRequestToDraft(input: {pullRequestId: "PR_x"}) { clientMutationId } }'`)).toBeNull();
  });

  it("gh pr create --reviewer copilot is marked, other reviewers aren't (BTL-296)", () => {
    expect(classifyGateCommand("gh pr create -d --reviewer @copilot")).toEqual({ kind: "pr_create", dir: null, head: null, draft: true, repo: null, copilot: true });
    expect(classifyGateCommand("gh pr create --fill -r alice,Copilot")).toMatchObject({ copilot: true });
    expect(classifyGateCommand("gh pr create --fill --reviewer=copilot-pull-request-reviewer")).toMatchObject({ copilot: true });
    expect(classifyGateCommand("gh pr create --fill -r alice")).toEqual({ kind: "pr_create", dir: null, head: null, draft: false, repo: null });
  });

  it("ignores everything else", () => {
    for (const c of [
      "git status", "git push", "git merge --abort", "git merge --continue",
      "git checkout -- src/a.ts", "git checkout .", "git checkout HEAD~1 -- a.ts",
      "gh pr view 12", "gh pr checks 12", "echo 'gh pr create'", "echo 'git merge x'", "git log --merges", "",
    ])
      expect(classifyGateCommand(c), c).toBeNull();
  });
});

describe("classifyPush", () => {
  it("recognises pushes with or without a refspec", () => {
    expect(classifyPush("git push")).toEqual({ dir: null });
    expect(classifyPush("git push -u origin HEAD")).toEqual({ dir: null });
    expect(classifyPush("git push origin feature/x --force-with-lease")).toEqual({ dir: null });
    expect(classifyPush("GIT_TRACE=1 git -c core.x=1 push")).toEqual({ dir: null });
  });
  it("takes the directory from -C and cd", () => {
    expect(classifyPush("git -C ../repo push")).toEqual({ dir: "../repo" });
    expect(classifyPush("cd /work/repo && git push")).toEqual({ dir: "/work/repo" });
    expect(classifyPush("cd /work && git -C repo push")).toEqual({ dir: "/work/repo" });
  });
  it("ignores dry runs, deletes and other commands", () => {
    expect(classifyPush("git push --dry-run")).toBeNull();
    expect(classifyPush("git push -n origin x")).toBeNull();
    expect(classifyPush("git push origin --delete old")).toBeNull();
    expect(classifyPush("git push origin :old")).toBeNull();
    expect(classifyPush("git status && echo push")).toBeNull();
    expect(classifyPush("git stash push")).toBeNull();
    expect(classifyPush("echo 'git push'")).toBeNull();
  });
  it("finds the push in a later segment", () => {
    expect(classifyPush("git add -A && git commit -m 'push it' && git push")).toEqual({ dir: null });
  });
});

describe("classifyPrState (BTL-270)", () => {
  it("finds gh pr merge, close and reopen with the PR, the repo and the directory", () => {
    expect(classifyPrState("gh pr close 12 --comment 'not needed'")).toEqual([{ action: "close", dir: null, pr: "12", repo: null }]);
    expect(classifyPrState("gh pr -R o/r reopen 12")).toEqual([{ action: "reopen", dir: null, pr: "12", repo: "o/r" }]);
    expect(classifyPrState("cd /wt/a && gh pr merge --squash -d")).toEqual([{ action: "merge", dir: "/wt/a", pr: null, repo: null }]);
    expect(classifyPrState("gh pr close https://github.com/o/r/pull/3 -c bye && GH_REPO=o/s gh pr reopen 4")).toEqual([
      { action: "close", dir: null, pr: "https://github.com/o/r/pull/3", repo: "o/r" },
      { action: "reopen", dir: null, pr: "4", repo: "o/s" },
    ]);
  });
  it("ignores other gh and git commands", () => {
    for (const c of ["gh pr view 12", "gh pr create --fill", "git merge main", "gh issue close 3", "echo gh pr close 1"]) expect(classifyPrState(c), c).toEqual([]);
  });
});

describe("classifyShip", () => {
  it("takes the pushed branch from the refspec's remote side; HEAD or no refspec is the current branch (null)", () => {
    expect(classifyShip("git push -u origin feat/x")).toEqual([{ kind: "push", dir: null, branch: "feat/x" }]);
    expect(classifyShip("git push origin HEAD")).toEqual([{ kind: "push", dir: null, branch: null }]);
    expect(classifyShip("git push --force-with-lease")).toEqual([{ kind: "push", dir: null, branch: null }]);
    expect(classifyShip("git push origin HEAD:refs/heads/feat/y")).toEqual([{ kind: "push", dir: null, branch: "feat/y" }]);
    expect(classifyShip("git push origin +local:feat/z")).toEqual([{ kind: "push", dir: null, branch: "feat/z" }]);
  });
  it("takes the directory from cd and -C", () => {
    expect(classifyShip("cd /wt/ws-a && git push -u origin feat/a")).toEqual([{ kind: "push", dir: "/wt/ws-a", branch: "feat/a" }]);
    expect(classifyShip("git -C ../wt push")).toEqual([{ kind: "push", dir: "../wt", branch: null }]);
    expect(classifyShip('cd "C:\\wt\\ws a" && git push')).toEqual([{ kind: "push", dir: "C:\\wt\\ws a", branch: null }]);
  });
  it("ignores redirections, unwraps $( ) and ( ) and records every refspec; tag refs are not branches", () => {
    expect(classifyShip("git push origin 2>&1")).toEqual([{ kind: "push", dir: null, branch: null }]);
    expect(classifyShip("git push origin >/dev/null 2>&1")).toEqual([{ kind: "push", dir: null, branch: null }]);
    expect(classifyShip("git push -u origin feat/x > out.log 2>&1")).toEqual([{ kind: "push", dir: null, branch: "feat/x" }]);
    expect(classifyShip("PR=$(gh pr create --fill)")).toEqual([{ kind: "pr_create", dir: null, head: null }]);
    expect(classifyShip("(cd /wt && git push)")).toEqual([{ kind: "push", dir: "/wt", branch: null }]);
    expect(classifyShip("git push origin a b")).toEqual([{ kind: "push", dir: null, branch: "a" }, { kind: "push", dir: null, branch: "b" }]);
    expect(classifyShip("git push origin refs/tags/v2")).toEqual([]);
    expect(classifyShip("echo $(git rev-parse HEAD)")).toEqual([]);
  });
  it("recognises gh pr create with or without --head, and both in one command", () => {
    expect(classifyShip("gh pr create --fill")).toEqual([{ kind: "pr_create", dir: null, head: null }]);
    expect(classifyShip("gh pr create -H owner:feat/x -t t -b body")).toEqual([{ kind: "pr_create", dir: null, head: "feat/x" }]);
    expect(classifyShip("cd /wt && git push -u origin feat/a && gh pr create --title 'x' --body \"$(cat <<'X'\nbody\nX\n)\"")).toEqual([
      { kind: "push", dir: "/wt", branch: "feat/a" },
      { kind: "pr_create", dir: "/wt", head: null },
    ]);
  });
  it("ignores dry runs, deletes, tag pushes and lookalikes", () => {
    expect(classifyShip("git push --dry-run origin x")).toEqual([]);
    expect(classifyShip("git push origin --delete old")).toEqual([]);
    expect(classifyShip("git push origin :old")).toEqual([]);
    expect(classifyShip("git push --tags")).toEqual([]);
    expect(classifyShip("git stash push")).toEqual([]);
    expect(classifyShip("gh pr view 3")).toEqual([]);
    expect(classifyShip("echo 'gh pr create'")).toEqual([]);
  });
});

describe("classifyBypass", () => {
  const hows = (c: string) => classifyBypass(c).map((b) => b.how);

  it("recognises --no-verify and commit -n", () => {
    expect(hows("git commit --no-verify -m wip")).toEqual(["no_verify"]);
    expect(hows("git commit -nm wip")).toEqual(["no_verify"]);
    expect(hows("cd repo && git push --no-verify origin HEAD")).toEqual(["no_verify"]);
    expect(hows("git -C repo merge --no-verify main")).toEqual(["no_verify"]);
    expect(hows("git commit -m 'no verify needed'")).toEqual([]);
    expect(hows("git push -n origin main")).toEqual([]);
    // 带值的短选项后面的字母是值：-uno 是 untracked-files=no，-mn 是提交说明 "n"。
    expect(hows("git commit -uno -m x")).toEqual([]);
    expect(hows("git commit -mn")).toEqual([]);
    expect(hows("git commit -anm x")).toEqual(["no_verify"]);
  });

  it("recognises turning git hooks off", () => {
    expect(hows("git -c core.hooksPath=/dev/null commit -m x")).toEqual(["hooks_off"]);
    expect(hows("git config core.hooksPath /tmp/empty")).toEqual(["hooks_off"]);
    expect(hows("git config --get core.hooksPath")).toEqual([]);
    expect(hows("git config core.hooksPath")).toEqual([]);
    expect(hows("HUSKY=0 git commit -m x")).toEqual(["hooks_off"]);
    expect(hows("SKIP=lint git commit -m x")).toEqual(["hooks_off"]);
    expect(hows("export HUSKY=0; git commit -m x")).toEqual(["hooks_off"]);
    expect(hows("HUSKY=1 git commit -m x")).toEqual([]);
  });

  it("recognises tampering with Shipherd's checks or Claude's hook settings, not reading them", () => {
    expect(hows("rm ~/.shipherd/checks/snapshot.json")).toEqual(["tamper"]);
    expect(hows("echo '{}' > ~/.shipherd/checks/snapshot.json")).toEqual(["tamper"]);
    expect(hows("sed -i '' 's/enforce/warn/' ~/.shipherd/checks/snapshot.json")).toEqual(["tamper"]);
    expect(hows("cp /tmp/s.json .claude/settings.local.json".replace(".claude", "/x/.claude"))).toEqual(["tamper"]);
    expect(hows("SHIPHERD_HOME=/tmp/elsewhere git commit -m x")).toEqual(["tamper"]);
    expect(hows("unset SHIPHERD_SESSION")).toEqual(["tamper"]);
    expect(hows("cat ~/.shipherd/checks/snapshot.json")).toEqual([]);
    expect(hows("grep enforce ~/.shipherd/checks/snapshot.json 2>/dev/null")).toEqual([]);
    expect(hows("rm -rf node_modules")).toEqual([]);
  });

  it("reports each kind once and handles ordinary commands", () => {
    expect(hows("HUSKY=0 git commit --no-verify -m x && git push --no-verify")).toEqual(["hooks_off", "no_verify"]);
    expect(hows("pnpm test && git commit -m ok")).toEqual([]);
    expect(classifyBypass("git commit --no-verify -m x")[0].detail).toBe("git commit --no-verify");
  });
});
