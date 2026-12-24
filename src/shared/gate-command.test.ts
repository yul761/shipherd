import { describe, expect, it } from "vitest";
import { classifyGateCommand, gateActions, classifyPush, classifyShip, classifyPrState, gatePrCreate } from "./gate-command";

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

  it("recognises gh api calls to the PR merge endpoint (BTL-326)", () => {
    const merge = { kind: "pr_merge", dir: null, pr: "12", repo: "o/r" };
    for (const c of [
      "gh api -X PUT repos/o/r/pulls/12/merge",
      "gh api repos/o/r/pulls/12/merge -X PUT -f merge_method=squash",
      "gh api --method PUT /repos/o/r/pulls/12/merge",
      "gh api --method=put repos/o/r/pulls/12/merge --silent",
      "gh api -XPUT -H 'Accept: application/vnd.github+json' repos/o/r/pulls/12/merge",
      "gh api -X PUT https://api.github.com/repos/o/r/pulls/12/merge",
      "gh api -X PUT 'repos/o/r/pulls/12/merge?x=1' 2>&1 | tail -3",
    ]) expect(classifyGateCommand(c), c).toEqual(merge);
    expect(classifyGateCommand("cd /w && gh api -X PUT repos/{owner}/{repo}/pulls/12/merge")).toEqual({ ...merge, dir: "/w", repo: null });
    expect(classifyGateCommand("GH_REPO=a/b gh api -X PUT repos/:owner/:repo/pulls/12/merge")).toEqual({ ...merge, repo: "a/b" });
    expect(classifyGateCommand("gh api -X PUT https://ghe.corp/api/v3/repos/o/r/pulls/12/merge")).toEqual({ ...merge, repo: "ghe.corp/o/r" });
    expect(classifyGateCommand("gh api --hostname ghe.corp -X PUT repos/o/r/pulls/12/merge")).toEqual({ ...merge, repo: "ghe.corp/o/r" });
    expect(classifyGateCommand('gh api -X PUT "repos/$REPO/pulls/$N/merge"')).toEqual({ ...merge, pr: "$N", repo: "$REPO" });
  });

  it("recognises the GraphQL merge mutations and reads the PR id (BTL-326)", () => {
    const by = (nodeId: string | null) => ({ kind: "pr_merge", dir: null, pr: null, repo: null, nodeId });
    expect(classifyGateCommand(`gh api graphql -f query='mutation{mergePullRequest(input:{pullRequestId:"PR_1",mergeMethod:SQUASH}){clientMutationId}}'`)).toEqual(by("PR_1"));
    expect(classifyGateCommand(`gh api graphql -F id=PR_2 -f query='mutation($id:ID!){ mergePullRequest(input: {pullRequestId: $id}) { clientMutationId } }'`)).toEqual(by("PR_2"));
    expect(classifyGateCommand(`gh api graphql -f 'input[pullRequestId]=PR_3' --raw-field query='mutation($input:MergePullRequestInput!){mergePullRequest(input:$input){clientMutationId}}'`)).toEqual(by("PR_3"));
    expect(classifyGateCommand(`gh api graphql -f query='mutation{enablePullRequestAutoMerge(input:{pullRequestId:"PR_4"}){clientMutationId}}'`)).toEqual(by("PR_4"));
    expect(classifyGateCommand(`gh api graphql -f id="$ID" -f query='mutation($id:ID!){mergePullRequest(input:{pullRequestId:$id}){clientMutationId}}'`)).toEqual(by("$ID"));
    expect(classifyGateCommand("gh api graphql -f query='mutation{mergePullRequest(input:$input){clientMutationId}}'")).toEqual(by(null));
    expect(classifyGateCommand(`gh api --hostname ghe.corp graphql -f query='mutation{mergePullRequest(input:{pullRequestId:"PR_5"}){clientMutationId}}'`)).toEqual({ ...by("PR_5"), host: "ghe.corp" });
  });

  it("leaves gh api reads alone (BTL-326)", () => {
    for (const c of [
      "gh api repos/o/r/pulls/12", "gh api repos/o/r/pulls/12/merge", "gh api -X GET repos/o/r/pulls/12/merge -i", "gh api repos/o/r/pulls/12/commits --paginate",
      "gh api repos/o/r/pulls/12 --jq .mergeable_state", "gh api -X PUT repos/o/r/pulls/12/update-branch", "gh api -X POST repos/o/r/pulls/12/comments -f body='PUT repos/o/r/pulls/12/merge'",
      `gh api graphql -f query='{repository(owner:"o",name:"r"){pullRequest(number:12){mergeable mergeStateStatus}}}'`,
      `gh api graphql -f query='mutation{resolveReviewThread(input:{threadId:"T"}){clientMutationId}}'`, "gh api user", "gh api",
    ]) expect(classifyGateCommand(c), c).toBeNull();
  });

  it("looks past a branch switch for the merge after it and keeps every step in order (BTL-326)", () => {
    const main = { kind: "switch", dir: null, branch: "main", create: false };
    const x = { kind: "local_merge", dir: null, source: "x" };
    expect(classifyGateCommand("git checkout main && git merge x")).toEqual(x);
    expect(gateActions("git checkout main && git merge x")).toEqual([main, x]);
    expect(gateActions("git switch main 2>&1 | tail -1; git merge x > /dev/null")).toEqual([main, x]);
    expect(gateActions("git -C /r checkout main && git -C /r merge x")).toEqual([{ ...main, dir: "/r" }, { ...x, dir: "/r" }]);
    expect(gateActions("cd /w && git -C repo merge x")).toEqual([{ ...x, dir: "/w/repo" }]);
    expect(gateActions("git checkout main && git pull origin main && git merge x")).toEqual([main, { ...x, source: "origin/main", pull: true }, x]);
    expect(classifyGateCommand("git switch main && gh pr merge 12")).toMatchObject({ kind: "pr_merge", pr: "12" });
    // 后面没有合并：照旧是切分支。
    expect(classifyGateCommand("git push -u origin x && git checkout main && git status")).toEqual(main);
    expect(gateActions("git checkout --detach main")).toEqual([{ ...main, detach: true }]);
    expect(gateActions("git checkout -t origin/feat/x")).toEqual([{ ...main, branch: "feat/x", create: true }]);
    // 从 main 取文件，不是切分支。
    expect(gateActions("git checkout main package.json && git merge x")).toEqual([x]);
  });

  it("reads git pull with a branch as a merge of that branch (BTL-326)", () => {
    expect(classifyGateCommand("git pull origin feat/x")).toEqual({ kind: "local_merge", dir: null, source: "origin/feat/x", pull: true });
    expect(classifyGateCommand("git -C /r pull --no-rebase -X theirs origin +refs/heads/feat/x:foo")).toEqual({ kind: "local_merge", dir: "/r", source: "origin/feat/x", pull: true });
    expect(classifyGateCommand("git pull . feat/x")).toEqual({ kind: "local_merge", dir: null, source: "feat/x", pull: true });
    for (const c of ["git pull", "git pull --ff-only", "git pull origin"]) expect(classifyGateCommand(c), c).toBeNull();
  });

  it("tells redirects from quoted text, and skips heredoc bodies (BTL-326)", () => {
    expect(classifyGateCommand('gh pr create --title x --body "<!-- s --> hi" --draft --head feat')).toMatchObject({ kind: "pr_create", draft: true, head: "feat" });
    expect(classifyGateCommand('gh pr merge --squash --body "<b>" 12')).toMatchObject({ pr: "12" });
    const merge = { kind: "local_merge", dir: null, source: "feat" };
    for (const c of ['git merge -m "> x" feat', "git merge feat 2>&1 | tail", "git merge 2>/dev/null feat", "git merge feat &>out.log", "git merge feat>out.log", "echo $((1<<2))\ngit merge feat"])
      expect(classifyGateCommand(c), c).toEqual(merge);
    expect(gateActions("cat > n.md <<'EOF'\ngit checkout main\ngit merge feat\nEOF\ngit status")).toEqual([]);
    expect(gateActions("cat <<-EOF > n.md && git merge feat\n\tgit merge other\n\tEOF\ngit push origin feat:main")).toEqual([merge, { kind: "push", dir: null, source: "feat", target: "main" }]);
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
