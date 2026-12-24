# Configuring Shipherd

**English** | [简体中文](configuration.zh-CN.md)

Shipherd has no config files. Everything is set on the **Settings** page and stored in `~/.shipherd/app.db`. This page lists every setting, what it does and which values it accepts. It also explains how to adapt Shipherd to another company's tracker and conventions.

The UI comes in English and Chinese (see `language` below). This page quotes the labels of the English UI; the [Chinese version](configuration.zh-CN.md) quotes the Chinese ones. The names in `code` are the internal keys, which help when you read logs or the database.

The Settings page has three tabs:

1. **Basics**: [General](#general), [Memory (StateCore)](#memory-statecore) (which includes the switches for picking decisions out of conversations), the [permission profile](#permission-profile), the button that runs the first-run wizard again, and the version, update check and feedback.
2. **Workflow**: the ticket [workflow](#workflow), and the switches for what Shipherd may do [on GitHub](#outward-actions) and to your [local branches](#stacks).
3. **Health check**: see [Health check](#health-check); you also install or uninstall the hooks there.

Everything else runs on a fixed default. Where this page describes such a behaviour, it says so; there is no setting for it, and a value an older version saved is ignored.

The merge coordinator and the `end_session` tool for epic coordinators are described under [Merge coordinator](#merge-coordinator) and in [How Shipherd works](how-it-works.md#merge-coordinator); neither has a setting.

Outward actions are still recorded in the local database (`external_action_audit`); no page in the app lists them.

## Workflow

The **Workflow** tab sets the steps a ticket goes through; [How Shipherd works](how-it-works.md#workflows) describes what Shipherd does with them. Workflows are stored on their own, not as settings in this list. With no layer set, the tab says "No layer is set, so tickets follow the default workflow." The default is **Write the code**, **Self-review**, **Independent review**, **Open the PR**, **CI passes**, **Bot review**, **Address comments** and **Human review**; then you merge, or tell a coordinator to. In a repository with no GitHub remote the default is only **Write the code** and **Self-review**. Tickets that already existed when the default arrived are not reminded until they move to another step.

- **Layers.** **Add a layer** for **Global**, a **Repo**, an **Epic** or a **Ticket**. The lowest layer that applies to a ticket wins and replaces the ones above it as a whole. **Edit** and **Clear** change or remove a layer.
- **Steps.** Start from a preset (**Fast** or **Strict**); once you change the steps it shows **Custom**. Then **Add a step**, **Move up**, **Move down** or **Remove**. **Open the PR** has **Open as draft**. **Bot review** and **Review again** have a **Reviewer** (Copilot or Codex), and **Review again** has **Max rounds** (1 to 5, 2 by default). **Merge** has **Coordinator merges** or **I merge**; it must be the last step. Without a **Merge** step no session may merge, and you merge yourself.
- **Notes.** Each step can have **What this step needs** (up to 2,000 characters), and the workflow can have **Notes for the whole workflow** (up to 4,000). They are sent to the session as they are, so a workflow that is too long can't be saved.
- **Set it up with Claude** opens the **Global control** with "Help me set up the ticket workflow: " already typed in; finish the sentence and it sets the workflow up with `set_workflow`.

When a workflow reaches **Bot review** and **Ask a bot to review** (`externalPrReviewRequest`, off by default, under **Settings → Workflow**, see [Outward actions](#outward-actions)) is on, Shipherd asks the step's **Reviewer** itself: it requests a Copilot review or comments `@codex review` on the PR. Otherwise the session is told to ask. If the bot can't be asked, the step is [skipped with a reason](how-it-works.md#workflows), unless the coordinator merges. Review comments always go to the session; whether replies go to GitHub follows the **Reply to review comments** switch.

## Health check

This section shows:

- the `claude` Shipherd found, its version, and any required flags its `--help` is missing
- the hook status and the `/handoff` command status
- the Shipherd data folder and the Claude Code `settings.json` that Shipherd would edit

The section has three buttons:

- **Check again**
- **Install / repair.** Copies `shipherd-hook` to `~/.shipherd/bin`, merges the four hooks into `settings.json` and writes `commands/handoff.md`. The first time, it saves a backup copy as `settings.json.shipherd-backup`. If `settings.json` is not valid JSON, Shipherd refuses to touch it. It never overwrites a `handoff.md` that it didn't write.
- **Uninstall.** Removes only Shipherd's own hook entries and its own `handoff.md`.

These buttons, and the same step in the first-run wizard, are the only way Shipherd ever writes to your Claude Code configuration.

### Export diagnostics

**Export diagnostics** at the bottom of the section saves a JSON file you can attach to a bug report about Shipherd being slow. It holds:

- the Shipherd, Electron and OS versions, the CPU and memory, and each Shipherd process's CPU and memory
- the last hour of one-minute performance windows: the main process's event-loop delay (p50 / p99), how many events of each kind went to the window, the IPC calls, the heavy jobs that took longer than 50 ms, the window's long tasks, and whether the terminals draw with WebGL or fell back to the DOM
- every time the main process was blocked for more than 200 ms: for how long, and what it was doing (the longest ones listed on their own)
- each process's event-loop delay per minute (p50 / p99 / max), side by side: the main process, the window, and later the terminal and background processes
- the last 1000 lines of `main.log`

It never contains transcript content, prompts or memory. The counters are always on and cost almost nothing; a minute with nothing notable writes nothing to the log. Set the environment variable `SHIPHERD_PERF_DIAG=off` to turn them off, or `SHIPHERD_PERF_DIAG=verbose` to log every minute.

### Send feedback

**Help → Send Feedback…** in the menu bar, and the same button at the bottom of **Settings → Basics**, open a short form: what kind of feedback it is (bug, idea, or a problem during first-run setup), an optional title and a description. **Open on GitHub** opens a new issue on github.com/yul761/shipherd in your browser with the matching template, your text, and the Shipherd version, OS and version, architecture and Claude Code version filled in (`unknown` when Shipherd can't tell). Nothing is sent by Shipherd: you read the issue and click **Submit** yourself. When the text doesn't fit in a link, the description is cut and the full text is copied to your clipboard so you can paste it.

In the first-run wizard, when a step can't get through (no working `claude`, the hooks won't install, or the check itself fails), a **Stuck? Tell us** link opens the same form with *first-run setup* chosen and the step filled in.

**Attach diagnostics** is off by default. Turn it on and Shipherd builds the same file as **Export diagnostics**, with the home folder, every absolute path, repository names, ticket keys and titles, epic names, branch names, web addresses, emails and company host names replaced by placeholders such as `<path>` and `<repo>`; quoted or non-English text in the log becomes `<text>`. You see the whole file first; only when you click **Save to Downloads and open GitHub** is it saved to your Downloads folder as `shipherd-diagnostics-redacted-<time>.json` and selected in Finder or Explorer. Drag it into the issue's **Diagnostics** box. Questions and open-ended discussion go to [Discussions](https://github.com/yul761/shipherd/discussions) instead.

## General

| Setting | Key | Default | Accepted values and notes |
|---------|-----|---------|---------------------------|
| claude path | `claudePath` | empty | Empty means Shipherd searches your login shell's `PATH`. Otherwise, the absolute path to your company's `claude`, as printed by `which claude` (or `where claude` on Windows). Saving it runs the health check again. |
| Default model | `defaultModel` | empty | A model alias (`opus`, `sonnet`, `haiku`, `fable`) or a full model name. Sessions Shipherd opens (coordinators, child sessions, fix sessions) and its background `claude -p` calls go no higher than this; `start_session` asking for more is lowered to it. New, reopened, restart-resumed and refreshed sessions follow a change. What you pick with `/model` in a terminal is kept and not limited. Empty follows Claude Code's own default. |
| Branch template | `branchTemplate` | `feature/{key}` | Used when Shipherd creates a ticket's branch and you leave the branch name empty. `{key}` is replaced with the ticket id, `{key_lower}` with the ticket id in lower case, and `{title}` with the ticket's title turned into lower-case letters, digits and `-` (at most 50 characters). When the title has no such characters, `{title}` and the `-` or `/` next to it are left out. The template must contain `{key}` or `{key_lower}`, be at most 100 characters, and use only letters, digits and `. _ / -`. It can't start with `-` or `/`, can't contain `..`, `//` or `/.`, and can't end with `/`, `.` or `.lock`. Examples: `users/alice/{key}`, `{key}`, `{key_lower}-{title}` (gives `dms-1234-add-payment-api`). A new branch starts from the remote's default branch: Shipherd first fetches it from `origin` (the branch `origin/HEAD` points to, or else `main` / `master`) and branches off `origin/<default>`, whatever branch your own checkout is on; your checkout is not touched. If the fetch fails or you're offline, it uses the last fetched `origin/<default>` and says so in `main.log`. A repo without `origin` uses its local `main` (or `master`). The new branch has no upstream. A ticket made with `stack_on` starts from the ticket below it instead. |
| Ticket id pattern | `ticketPattern` | `[A-Z][A-Z0-9]+-\d+` | A JavaScript regular expression for ticket ids. See [Ticket pattern](#ticket-pattern) below. |
| 语言 / Language | `language` | `auto` | `auto`, `zh` or `en`. `auto` follows the system's preferred language: Chinese for any `zh` locale, English for everything else. The interface, Shipherd's messages and the default prompts sent to `claude` (handoffs, refreshes, memory notes) all switch; prompts you edited yourself are kept as they are. Content generated earlier is not translated. Installs upgraded from 1.2.0 or earlier start on `zh`. After a switch, **Health check** shows the `/handoff` command as needing an update; click **Install / repair** so `/handoff` in your sessions uses the new language too. The environment variable `SHIPHERD_LANG=zh` or `SHIPHERD_LANG=en` overrides the setting. |
| Start Shipherd at login | — | off | Only available in an installed Shipherd, not in development mode. |
| Check for updates | `updateCheckEnabled` | `1` (on) | `1` or `0`. Once a day, Shipherd uses your own `gh` to ask GitHub for Shipherd's latest release (the same as `gh api repos/<Shipherd's repo>/releases/latest`); Shipherd itself sends no HTTP requests. When a newer version is out, a bar at the top shows "X.Y.Z is available" with the release notes (collapsed), **Download** (opens the release page in your browser), **Skip this version** and a close button. Shipherd only tells you; it never downloads or installs anything. Drafts and pre-releases are never offered. The first check runs shortly after startup, then at most once every 24 hours, including after a failed check. Without `gh`, or when `gh` is not logged in, offline or rate-limited, Shipherd skips quietly; nothing pops up. Every check that ran is recorded in the local audit table as an update check. **Skip this version** hides that version until a newer one comes out; the close button hides it until Shipherd restarts. When off, Shipherd doesn't check on its own and hides the bar. **Help → Check for Updates…** in the menu bar and the button at the bottom of **Settings → Basics** always check right away, whether this is on or off, and say what came out: up to date, a new version, or why the check didn't work. This is the one switch that is on by default: it only reads, and leaves nothing on GitHub. |
| Show sessions started outside Shipherd | `showOutsideSessions` | `0` | `1` or `0`. When on, Shipherd looks through `~/.claude/projects` at startup and every 5 minutes, and lists the Claude Code sessions you started outside Shipherd in the last 7 days under **Your turn → Unclaimed sessions**, where you can claim one for a ticket. When off (the default), Shipherd doesn't scan `~/.claude/projects` to find them and the entry is hidden. Sessions Shipherd opens itself are not affected. Turning it on scans once right away. |
| Resume the sessions that were working after a restart | `autoResumeAfterRestart` | `0` | `1` or `0`. When on, Shipherd resumes, at startup, the coordinator-managed sessions whose terminals were still open when it last quit or crashed (working or waiting for a reply), each on its own conversation in the background: ones with unread mailbox messages first, then ones whose ticket has a PR waiting, then the most recently active. Each goes through the same memory check as `start_session`; at the first refusal Shipherd stops and leaves the rest closed. Sessions you ended with × are never resumed. Whatever this says, when a coordinator sends a message to a closed session it started, Shipherd resumes that session in the background (unless you ended it) and delivers the message; the coordinator is told whether it was resumed, is waiting for memory, or was ended by you. |
| Run the first-run wizard again | `onboardingDone` | `0` for new installs | A button, not a field. The wizard sets this to `1` when you finish or skip it, and the button sets it back to `0`. Existing installs that already have tickets were migrated to `1`. |

Pull requests asking for your review are listed from every repository your `gh` account can see. Shipherd runs one `gh search prs --review-requested=@me --state=open` every 5 minutes (every 15 minutes while the computer is idle or locked, and again when you bring the window forward or open **Your turn** if the last query is over a minute old). The search only covers `gh`'s default host, so review requests on a GitHub Enterprise host are not found.

### Ticket pattern

Shipherd uses the pattern in two places:

- to check the id when you create a ticket
- to suggest a ticket for unclaimed sessions

Ticket ids are upper-cased before they are checked, so write the pattern for upper case. When Shipherd looks for ids inside text, it matches case-insensitively, and the id must not directly follow a letter or digit, or be directly followed by a digit.

The default pattern covers Jira and Linear style ids such as `PROJ-123` or `ENG-42`.

GitHub issue numbers such as `#123` **cannot** be used as ticket ids. `#` is not allowed in branch names, so Shipherd rejects a pattern like `#\d+` together with any branch template. Use a prefixed id such as `GH-123` instead, which the default pattern already accepts.

Before saving, Shipherd rejects a pattern that:

- is empty or longer than 100 characters
- does not compile
- uses back-references (`\1`, `\k<name>`)
- matches the empty string
- **backtracks badly.** The pattern is run in an isolated `vm` context against a set of adversarial inputs of about 5,000 characters, with a hard timeout of about 250 ms per input. If any run times out, the pattern is rejected. Nested or repeated quantifiers such as `(a+)+` are the usual cause.

Shipherd also checks the pattern and the branch template together. Changing either one is refused if a sample id that the pattern accepts (for example `-1`, `#1` or `..-1`) would produce an invalid branch name.

## Parallel sessions

How many sessions can run at once depends on this computer's memory, not on a fixed number. Before Shipherd opens a new terminal for `start_session` or for a message from the global control to a closed epic coordinator, it takes the memory available now, subtracts what a new session is expected to use, and opens it only if at least the reserve is left. Sessions it opened in the last two minutes have not grown yet, so each of them is subtracted at the expected size too. While macOS reports memory pressure as critical, nothing new opens. When a session is refused, the coordinator is told how much is available, how much another one needs and how much stays free; the result of `start_session` and `list_sessions` adds a line saying how many more can start now. If memory cannot be read, Shipherd opens the session anyway and logs it.

The numbers are fixed. A new session is expected to use 1024 MB (Claude plus its MCP servers and child processes). The reserve is 10% of physical memory, at least 512 MB and at most 2048 MB (819 MB on an 8 GB machine, 1638 MB on 16 GB, 2048 MB from 20 GB up). There is no cap on the number of terminals.

Available memory on macOS is worked out from `vm_stat` the way Activity Monitor does: total minus wired, compressed and anonymous (minus purgeable) memory, so file cache counts as available. `os.freemem()` is not used there, because it counts only free pages and is often a few GB on a machine with tens of GB to spare. If `vm_stat` fails, Shipherd uses the free percentage from `memory_pressure -Q`, then `os.freemem()`. On Windows `os.freemem()` is the available physical memory (free plus standby), and on Linux it is `MemAvailable`, so it is used as is.

The log (`logs/main.log` in Shipherd's data folder) records the reading at startup, next to macOS's own free percentage and `os.freemem()`, and records every decision with the numbers it used. If sessions are refused when the machine seems to have room, those lines show why.

## Memory (StateCore)

| Setting | Key | Default | Accepted values and notes |
|---------|-----|---------|---------------------------|
| Write the progress, decisions and learnings to StateCore, and give the sessions Shipherd opens their memory | `memoryEnabled` | `1` (on) | `1` or `0`. When off, Shipherd writes nothing to StateCore and starts sessions without the memory MCP servers. Existing memory is kept. When you turn it back on, Shipherd catches up on the tickets it missed. |
| Pick out the key points of every conversation turn | `flowExtract` | `1` (on) | `1` or `0`. After each turn of any session (the global control, an epic coordinator, a ticket or fix session), Shipherd skips turns too short to hold a decision, then has a model pick out decisions, conventions, constraints, state changes and things others should know. Each point is written to the narrowest memory that covers who it concerns (a ticket, an epic or the workspace), unless memory already has it (a point that says the opposite of one memory has, such as "not" against no "not", or "on" against "off", counts as new). It is also recorded in the decision ledger: coordinators get it in their digest, other sessions look it up with `brain_search`. Off: nothing is picked out. |
| Sync state changes said in conversation | `flowAutoApply` | `1` (on) | `1` or `0`. When you clearly say in a conversation that a ticket is dropped, a ticket moves to another feature, or a feature goes first, and the model is confident, Shipherd makes that change and shows "Synced for you: …" with **Undo** under **Your turn**; the coordinators concerned see it in their digest. Closing PRs, anything an agent said and anything less certain waits for you to confirm instead. Nothing is redone if it is already that way. If the ticket closes but some PRs don't, it doesn't count as synced: **Your turn** lists each reason and offers to retry the rest, leave it or undo, and the point is only remembered once you decide. Off: every change waits for you. Needs `flowExtract`. |
| Model asks per day, at most | `flowDailyAsks` | `300` | A whole number from 1 to 10000. Picking out points asks the model once per round. Once it has asked this many times in the last 24 hours it stops asking: **Your turn** says so and when it goes on (when enough of those asks are more than 24 hours old to get back under the limit). Rounds that come in meanwhile wait; ones that wait longer than 2 hours are dropped, and **Your turn** says how many. A timed-out or aborted ask counts too. Changing it takes effect right away. Needs `flowExtract`. |
| Refresh automatically when the context passes this many tokens (0 = off) | `refreshThresholdTokens` | `150000` | `0` turns automatic refresh off, otherwise a whole number of tokens (at most 7 digits). When a Shipherd session has stopped, is not waiting on you and its last turn's context is at least this long, Shipherd types `/handoff`, waits until memory has stored the handoff, saves the last few turns of the conversation to `~/.shipherd/refresh/<session>.md` (no model is called), types `/clear`, then has the session recall the handoff, read that file and carry on with what it was doing (if it was waiting for you, CI or a child session, it says what for and keeps waiting). Needs memory on. The ↻ button next to a running session and a coordinator's `refresh_session` do the same on demand and do not depend on this setting. |

Idle sessions are closed automatically. When a Shipherd session's terminal is open but it has stopped for more than 180 minutes (time the computer was asleep doesn't count), with nothing waiting on you, no background task, no merge queue or CI run it is waiting on, not in the middle of a refresh and (for a coordinator) no child session at work, Shipherd has it write a handoff (`/handoff`), waits for memory to be written, then ends the terminal like `end_session`. You can resume it later. With memory off, ticket sessions and epic coordinators still write `/handoff` (Shipherd keeps it for the daily brief). Sessions you have hidden are deleted from Shipherd after 14 days; their transcripts stay on disk. **Clean up idle** in a session bar does the same at once for sessions there that have stopped for at least 5 minutes.

This section also shows:

- the StateCore data folder (`~/.shipherd/statecore`)
- whether the memory MCP bundle was found
- a warning if StateCore's own Claude Code capture plugin is installed. Don't run that plugin alongside Shipherd: memory would be recorded twice.

### How memory works

- **Scopes.** Each ticket has its own StateCore scope (`ticket:<KEY>`). Learnings shared across tickets go to a `workspace` scope.
- **Mounting.** Each time you open a session for a ticket, Shipherd rewrites `~/.shipherd/mcp/tickets/<ticket>.json` and starts `claude` with `--mcp-config` pointing at it. The file mounts two servers: `shipherd-memory` (the ticket scope) and `shipherd-workspace`. Both run with Shipherd's own Electron in Node mode, with no model key in their environment. Nothing is registered in Claude Code's own MCP configuration.
- **What Shipherd writes.** After every complete handoff (incomplete handoffs don't count), Shipherd writes:
  - a new handoff version: status, what was done, next steps and open questions
  - the ticket's latest decisions, as notes. Shipherd keeps at most 24 of its own notes per ticket, which leaves room for Claude's own `remember` calls.
  - the handoff's learnings, to the `workspace` scope

  Shipherd also syncs a ticket at startup and when you open a session for it.
- **The 30-note cap.** StateCore keeps at most 30 live notes per scope. Since statecore-mcp 1.1, a forgotten note (a replaced decision) frees its slot, and nothing else pushes out notes written by Shipherd or by Claude's `remember`. Before each write, Shipherd counts the free slots. If none is left, it skips the write rather than let StateCore evict the oldest entry, so Shipherd never evicts its own notes. Newer decisions go first. The skipped entries are still in Shipherd's own database, and are written as soon as a slot frees up. In the `workspace` scope, StateCore evicts the oldest learnings once it holds 30 notes.
- **Memory** under **Log** on a ticket's **Overview** tab shows the latest handoff, decisions and other notes. Click **History** on an entry to see its version chain. It refreshes after each Shipherd sync. It does not update live while Claude writes to memory inside a session.
- **Long entries.** When Claude calls `remember` with `consolidate: true`, StateCore keeps the text (up to 2,000 characters) word for word as an event, not a note, so it doesn't count toward the 30 notes. Shipherd calls no model, so nothing distils events into notes: `recall` returns the most recent events (or, with a query, the most relevant ones) in full next to the notes, within its character budget. The memory tools' descriptions say so, and `remember` answers `{"ok": true, "mode": "event"}`. Events left waiting for distillation by an older version stay events and keep showing up in `recall`.

## Memory and performance

Two things run on their own and have no setting:

- **Memory per session.** Once a minute Shipherd reads the process table (`ps` on macOS; on Windows it reads the process list directly, and only if that fails falls back to PowerShell's `Get-CimInstance Win32_Process`, then every two minutes; no model is called). It adds up each open session's whole process tree (claude, its MCP servers, shells, watchers, dev servers) and Shipherd's own processes, and reads how much memory the system has free. The **Your turn** page shows a **Memory** card under **More**: Shipherd, sessions, free memory, Shipherd's MCP servers, and a 24-hour curve when you open it. Every five minutes a point is stored in Shipherd's database. Points are kept for 14 days. Reading only; it never changes a process.
- **Orphan cleanup.** Shipherd remembers which processes it has seen under each session (`~/.shipherd/procs/owned.json`, with each one's start time and command line). Five seconds after a session's terminal ends, any of them still running, and no longer under a live session, is ended: first politely, then by force five seconds later (on Windows `taskkill`, then `taskkill /F`; each process is checked and ended on its own, never with `/T`). At startup it does the same for processes left over when Shipherd last quit unexpectedly. A process whose start time or command line no longer matches, such as a reused pid, is never touched. Every process ended is written to the log.

### Tips Shipherd can't apply for you

- **Windows:** in Windows Security, add Defender exclusions for the folder that holds your worktrees, `node_modules`, `.git` and `%USERPROFILE%\.shipherd`. Real-time scanning costs a lot when many node and git processes run at once. Make sure the page file is large enough: leave it **System managed**, or at least 1.5 times your RAM.
- **macOS:** add the folder that holds your worktrees to Spotlight's privacy list (System Settings → Siri & Spotlight → Spotlight Privacy) so every `pnpm install` isn't indexed again. If you run third-party antivirus, exclude the same folders. macOS manages swap itself: keep at least 15–20% of the disk free so it has room.
- **Both:** every MCP server in your own Claude configuration starts once per session. The **Memory** card under **More** on the **Your turn** page names the ones of yours that use the most. Remove the ones you rarely use from your Claude configuration; Shipherd never changes it for you.

## Schedule and status

Shipherd calls the status it writes for a ticket a handoff internally; the `/handoff` command keeps that name. The schedule and the prompt are fixed:

- **Nightly status update** at 16:00 local time, Monday to Friday. If Shipherd was closed, asleep or locked at that time, the run catches up at the next launch, wake or unlock.
- **Daily brief** at 08:00, and also the first time Shipherd runs each day. It is built by code (it starts no claude and uses no quota) and shows at the top of the global control page: what needs you, what got done since the last brief, what is in progress and what nobody is looking after. The last 14 days are kept. It sends no system notification.
- **The prompt** is the built-in handoff template in the current language.

After the tickets, the nightly run also writes a summary for every epic whose coordinator session or tickets had new activity since its last summary. It forks the coordinator session when there is one and uses the same read-only flags as a handoff. If the ticket run was rate limited, no epic summaries are written that night and the catch-up does them. The **Status** section of an epic's **Overview** also has **Update now**, which first runs handoffs for the epic's tickets that had activity and then writes the summary. A change in a PR's state, CI, review or mergeability since the last summary also counts as new activity, so the summary is marked out of date even when nobody typed anything. Each summary shows "PR status as of" the time it read the PRs. `/handoff` in a coordinator writes the summary from the conversation itself.

Handoffs, epic summaries and the other background runs that read your code start `claude` with these flags:

- `--permission-mode dontAsk`: any tool that is not allowed is refused, so there is never a prompt.
- `--disallowedTools Edit Write NotebookEdit`: these are always denied.
- `--setting-sources user`: your user-level Claude Code settings apply, and so do managed (policy) settings, which Claude Code always loads. Allow rules and hooks in the repository's own settings do not.
- `--settings '{"disableAllHooks":true}'`: your user-level and plugin hooks don't run. Shipherd ignores what they report from these runs anyway, and on Windows each hook starts Git Bash. Managed (policy) hooks still run. This also means a user-level PreToolUse hook you use as a guard (say, one that blocks `npm publish`) does not protect these runs: only your allow rules and managed settings decide what they can do.
- `--strict-mcp-config`: only the MCP servers Shipherd passes with `--mcp-config` start, not the ones you configured. Background runs therefore can't read your tracker; `/handoff` typed in a session can, with whatever that session has.

The allowed tools are `Read`, `Grep`, `Glob`, `gh pr view`, `gh pr checks`, `git log` and `git status`, plus the allow rules in your user-level `settings.json` and in any managed settings. These runs are not strictly read-only. If those settings allow, say, `Bash(npm:*)`, unattended runs can use it too. Only `Edit`, `Write` and `NotebookEdit` are always blocked.

If a handoff's output fails validation against its JSON schema, Shipherd retries once with the errors, and if it still fails it stores an incomplete handoff, marked **Incomplete**.

## Merge coordinator

When several tickets change the same repo, the merge coordinator keeps their merges from colliding. It is part of Shipherd and has no setting. It does not ask a model: git itself decides whether two branches conflict.

**What it reviews.** Only two kinds of command, run by a session that Shipherd opened (an epic coordinator or any ticket session, whichever epic it belongs to):

- A merge into a target branch: `gh pr merge` (including `--auto`; the target is the PR's base branch), the same merge through `gh api` (`PUT repos/…/pulls/N/merge`, or the GraphQL mutations `mergePullRequest` and `enablePullRequestAutoMerge`), `git merge` on the target branch, `git pull <remote> <branch>` there when `<branch>` is a ticket's branch, and `git push` to the target branch. What counts is the branch the folder is on when the merge runs, so switching to the target branch first is covered, in the same command (`git checkout main && git merge x`) or in an earlier one. For a push with an explicit `src:dst` refspec, the branch checked is `src` (`HEAD` means the current branch). A bare `git push origin main` pushes the local `main`, whichever branch you are on, so it counts as pushing the target branch itself and is not reviewed. Pushing your own branch is not reviewed either. Directories in `cd` and `git -C` may be written as Windows paths (`"C:\Users\me\repo"`), Git Bash paths (`/c/Users/me/repo`) or with `~`.
- A branch switch (`git checkout`, `git switch`) in a shared folder, that is, a repo folder in "branch" work mode that another ticket with an open session is using. Switching inside your own worktree is not reviewed.

Writing code, committing, testing, pushing your own branch, reading a PR with `gh api`, and merging the target branch into your own branch are not held up. A command it can't recognize is let through.

**Only in sessions Shipherd opens.** The review is a `PreToolUse` hook for the Bash tool in the `--settings` file Shipherd writes for each session, with `PostToolUse` and `PostToolUseFailure` hooks that tell Shipherd when the command has ended. Your global `settings.json` is not changed, so a `claude` you start yourself is not affected. The hooks run the `shipherd-hook` program that **Install / repair** copies to `~/.shipherd/bin`. When that copy differs from the one in the app (after an upgrade), Shipherd replaces it at startup; if it can't, merges are not checked and the log says why.

**How it decides.**

- First come, first served. A merge that conflicts with another ticket's branch that is still being written is allowed, and Shipherd remembers that the other ticket will have to rebase.
- If the branch no longer merges into the latest target branch, the session is told to rebase first, with which ticket's changes it conflicts with and in which files. It is reminded to keep both sides' intent.
- If it conflicts with a branch whose merge was already allowed and has not finished, it is told to wait. A session whose own merge was already allowed can try again without waiting. The merge hold follows the real merge:
  - A local `git merge` or push holds until the command ends, whether it succeeds or fails. If Shipherd never hears that it ended, for example because you rejected the permission prompt, the hold expires after 10 minutes.
  - `gh pr merge` holds until Shipherd sees the PR merged (checked with `gh pr view`, only for held PRs) or closed. If the PR is still open 30 seconds after the merge was allowed and auto-merge is off, Shipherd takes it that the merge failed or `--auto` was cancelled, and releases the hold. If `gh` can't check, the hold expires after 2 hours. A `gh pr merge` of a branch that still holds a local merge (say, after a rejected push) turns that hold into a PR hold.
- When the held merge lands, the waiting session gets the message that it **can merge now** (after rebasing). If it doesn't land (the merge failed, the PR was closed or the hold expired), the session is told it can try the merge again. The message goes into the session's mailbox: a working session reads it at its next tool call, a stopped one has it typed in once you haven't typed in its terminal for 30 seconds, and a closed one gets it when you open the session again.
- A branch switch in a shared folder is refused while the folder is in use, naming the ticket and branch. When you click to switch a branch yourself, Shipherd only warns you; you can still confirm.

**Fail-open.** If Shipherd isn't running, doesn't answer within 5 seconds, or the hook itself fails, the command goes ahead. The coordinator is a safety net and is never a reason a session can't merge.

**What you see.** Each conflict it finds (a refusal, or an allowance with a later rebase) adds an entry to **Recent merges** under **How it is running** on the **Your turn** page (the repo, which tickets, the order it chose). There are no system notifications. A merge with no conflict adds no entry; Shipherd only holds it until it lands. The entries, holds and pending rebases survive a restart.

**Requirements.** git 2.38 or newer (for `git merge-tree --write-tree`). `gh` is optional and used only for PR merges.

**What it doesn't do.** It only judges conflicts that git can see. Whether the merged code compiles or behaves correctly, such as one side renaming a field the other still uses, is left to CI. It doesn't rebase or resolve conflicts for you, and it ignores git you run in your own terminal.

**Known limits.** The check reads the command a session is about to run. It is there to catch mistakes, not to be a security boundary, and these ways to merge get past it:

- Commands inside something else: a script, a shell or git alias, `sh -c "…"`, `( … )`, `{ …; }`, `if … then …`, or behind `env`, `command`, `sudo`, `time`, `xargs` or a full path such as `/usr/bin/git`.
- The GitHub API without `gh api` (`curl`, an SDK), a request whose method is a shell variable, a GraphQL query read from a file (`--input`, `query=@file`), and other endpoints that move a branch (`repos/…/merges`, `repos/…/git/refs/…`).
- A local merge whose source isn't written as the ticket's branch name: a commit id, `HEAD`, `-`, `FETCH_HEAD`, a shell variable, or a remote other than `origin` and `upstream` in `git merge`. Shipherd can't tell which ticket it belongs to, so the workflow isn't checked. With several branches in one `git merge` or `git pull`, only the first is checked.
- Other ways to move the target branch: `git rebase`, `git reset`, `git cherry-pick`, `git branch -f`, `git update-ref`, `git fetch . x:main`.
- A `git pull` in a folder written as a shell variable (`cd "$DIR"`), a folder set with `pushd`, `--git-dir`, `--work-tree` or `GIT_DIR`, and a switch back with `git checkout -` in the same command as the merge.

To make sure nobody merges without you, protect the branch on GitHub.

## Models and limits

**Which model.** Background work that runs `claude -p` uses a fixed model per kind: haiku for the needs-you and stuck checks, sonnet for the handoff refresh, the session's own model for handoffs and epic summaries, and your default model for the rest. The **Default model** setting caps all of them.

**`start_session`.** A coordinator can pass `model`: `opus`, `sonnet`, `haiku`, `fable` or a full model name. The **Default model** cap applies, and the reply names the model actually used. Anything else (including the old `high`, `mid` and `low`) is refused before any terminal opens. If your `claude` doesn't support `--model`, sessions open without it.

**At a limit.** When a session hits a limit on one model (Fable, Opus, Sonnet or Haiku named in the message, or a spend or credit limit), Shipherd ends the terminal, resumes the same conversation on the next model (fable → opus → sonnet → haiku) with `--resume` and `--model`, and tells it to carry on. The session keeps the new model when reopened. A limit that names no model steps down once. An account-wide limit (5-hour, weekly) is not switched: you get one system notification and one card on **Your turn**, and the epic coordinator gets a message about its ticket sessions. Which models are limited is kept in memory, so restarting Shipherd forgets it.

Switching is on; there is no setting to turn it off.

## Readiness and risk

Each PR's readiness and risk show on the ticket page and on the epic pages. Dev sessions hand in completion evidence with `submit_evidence` (the checks they ran with commands and output, how each acceptance criterion is met, screenshots for UI changes, checks not run and why); it shows under **CI · review · risk · readiness** on the ticket's **Overview** tab. A ticket with [acceptance criteria](how-it-works.md#acceptance-criteria-and-evidence) also needs evidence item by item, and readiness gets one more condition for how many are proven.

Each PR gets a **readiness** (four conditions: CI and blocking checks, no open review comments, mergeable, a description that says what, why and how it was verified) and a **risk level** (low, medium, high, with the reasons: migrations, auth, public API, config, CI config, large diffs, several repos, failing CI, ticket type). Both are computed without a model and never act on GitHub: they only explain and sort the "Needs review" list.

The conditions and rules are built in and can't be edited.

## Outward actions

Some features let Shipherd leave something outside your machine on your behalf, such as a reply under a PR comment. Each kind of action has its own switch under **Settings → Workflow → Act on GitHub**, and all of them are off by default. While a switch is off Shipherd doesn't take that action; it only records a skipped entry. Every action taken, failed or skipped is recorded in the local audit table (along with the read-only [update checks](#general)), with the repo, ticket, target and what was sent, and kept for 90 days.

| Setting | Key | Default | What it allows |
|---------|-----|---------|----------------|
| Reply to review comments | `externalCommentReply` | `0` (off) | Replying under PR comments as you. |
| Resolve comments | `externalCommentResolve` | `0` (off) | Marking review threads on a PR as resolved. |
| Ask Copilot / Codex to review | `externalPrReviewRequest` | `0` (off) | When a workflow reaches bot review, Shipherd asks Copilot to review or comments `@codex review` on the PR. When off, the session is reminded to ask itself. |
| Rerun failed CI | `externalCiRerun` | `0` (off) | Starting failed CI runs again. |
| Push branches | `externalBranchPush` | `0` (off) | Pushing a branch Shipherd made, such as a stack layer, to the remote. |
| Force push (rewrites remote branches) | `externalForcePush` | `0` (off) | Rewriting a remote branch's history. |
| Open PRs | `externalPrOpen` | `0` (off) | Opening a new PR with `gh`. In a stack it also covers moving a PR's base to the trunk, marking a PR ready for review and closing a draft that goes back to a plain branch. |
| Edit PR titles | `externalPrTitleEdit` | `0` (off) | Changing a PR's title. |
| Edit PR descriptions | `externalPrDescriptionEdit` | `0` (off) | Rewriting a PR's body. |
| Add or remove PR labels | `externalPrLabel` | `0` (off) | Adding labels to a PR or removing them. |
| Post the stack overview as an issue | `externalIssuePost` | `0` (off) | Keeping an overview of an epic's [stacks](#stacks) in a GitHub issue. |

Each switch is `1` or `0`.

## Comments and CI

Two loops keep a PR moving without you relaying messages. Both are always on and run on built-in rules; anything they do on GitHub still needs its switch under [Outward actions](#outward-actions).

### Comment loop

Each time the PR watcher reads an open PR, Shipherd reads its review threads, review bodies and PR comments and puts each new comment in one of four categories:

- **fix**: a change is asked for;
- **question**: the reviewer asks something;
- **ignore**: thanks, agreement, an outdated position, a comment you already answered or Copilot's overview;
- **needs a decision**: a design or product choice, a disagreement, or a comment that couldn't be placed.

Rules run first: resolved threads, your own comments and other bots are skipped, a ```` ```suggestion ```` block means fix, and the cases above mean ignore. Whatever the rules can't place goes to a model; a comment the model can't place counts as needing a decision.

Comments from people who belong to the repository are sent by themselves, whether they ask for a change, ask a question or need a decision, and so are Copilot's fixes and questions. They go to the session that owns the PR's branch, the same session CI results go to. They wait in that session's mailbox and never interrupt it: a working session reads them at its next tool call, a stopped one has them typed in. Each delivery carries at most 10 comments, with file, line and text. The session answers what the code can answer, by changing it or by writing the answer in its terminal, and asks you when a decision is yours. It is told not to post on GitHub, so replying to the person is up to you. If the ticket has no open session, the comments are kept and sent once there is one; after 30 minutes the **Your turn** page shows a card.

Belonging to the repository means GitHub lists the author as its owner, a member of its organization or a collaborator (`authorAssociation` is `OWNER`, `MEMBER` or `COLLABORATOR`). Anyone can comment on a PR in a public repository, and sending every comment would let a stranger type instructions into your session. A comment from anyone else, past contributors included, or from someone GitHub doesn't identify, therefore waits for you, marked as coming from outside the repository. It is sent only when you click **Send to session** on that comment; the **Send to agent** button on **Your turn** leaves it out.

Unless you change a category yourself, only three kinds wait for you under **Unresolved comments** on the ticket's **Overview** tab, with a card on **Your turn**: comments from outside the repository, Copilot comments that need a decision, and comments that two pushes didn't touch.

A sent comment that needed no push is done once its thread is resolved, once you (the PR's author) reply in the thread of a question or a comment needing a decision, or when you click **Dismiss** on it. Only the first comment of a thread is sent; later replies in it are not. Comments that were already waiting for you when you upgraded stay there until you send them.

After a push Shipherd checks each sent comment at the new head: an inline comment counts as addressed when its thread was resolved elsewhere, its position is outdated or gone, or the pushed diff touches its lines (within three lines); a review body or PR comment counts as addressed after any new commit. A comment that is still unchanged after two pushes goes back to you. For an addressed comment, Shipherd replies "Addressed in <commit>." in English (marked as an automated reply from Shipherd) and resolves the thread, except when a person's question or a comment needing a decision was only followed by a new commit, which doesn't mean it was answered. Each of these needs its switch under [Outward actions](#outward-actions) (`externalCommentReply`, `externalCommentResolve`), and every attempt is recorded.

Under **Unresolved comments** you can send a comment to the session, change its category, dismiss it, or reply again.

### CI triage

Shipherd classifies a failed CI result before telling the session. Failed checks are grouped by workflow run; checks that don't come from a GitHub Actions run are delivered as before. Rules run first:

- **env**: the run never got a runner or failed while setting up the job; the log matches a built-in environment keyword (network timeouts, DNS errors, registry or rate-limit errors, a runner shutdown, a full disk); or the failed step installs, checks out or downloads something and the log looks like a network problem;
- **code**: the log matches a built-in code keyword (type errors, assertions, failed tests, lint or compile errors). Code keywords win over environment keywords;
- **flaky**: a failed check or test is on the flaky list Shipherd keeps itself.

A failure the rules can't place goes to a model.

Code failures are delivered as before. Environment and flaky failures are rerun with `gh run rerun <run> --failed`, at most twice, without telling the session; this needs the `externalCiRerun` switch under [Outward actions](#outward-actions), and while it is off the failure is delivered with a note saying so. If the rerun passes, the session gets the usual "CI passed" message. If it fails the same way again, it is delivered as a code failure; if it keeps failing past the limit, it is delivered marked "possibly flaky". A rerun with no result after six hours is delivered too.

A check or test name that passes after a rerun 3 times within 30 days is put on the flaky list automatically.

## Interruptions

### Permission profile

The permission profile is under **Settings → Basics**. Shipherd reads the Claude Code transcripts of the last 30 days on this machine (they never leave it). It counts, per repository, the commands and MCP tools that ran successfully, and offers those that ran at least 3 times in at least 2 sessions as candidates. A rule you confirm goes into the `--settings` file of every Shipherd session in that repository, next to Shipherd's own tools, so the session doesn't stop to ask. Your own Claude Code settings are not changed.

Only read-only commands qualify. The check is fixed and runs again before every session starts:

- Allowed: `gh pr view` and similar read-only subcommands, `git log` without `--output`, and `gh api` without a method or fields.
- Never: anything that writes, deletes, pushes or runs other programs, chains with `&&`, `|` or `;`, or uses redirects, `$`, backticks or globs, or runs the repository's own scripts.

A command you rejected once in a repository is never offered there. **Explain** asks a model for a one-line note per candidate. It can't add rules; candidates it marks as risky start unticked, and so do MCP tools, since only their names can be checked. This lives only here: the first-run wizard no longer has a permission step. Rules can be removed at any time. Imported rules wait for you to confirm them.

Confirmed rules are always written into sessions; with no confirmed rule, nothing changes.

### Choices made for you

When a session picks one of several options on its own and records it with `report(kind: "choice")`, the choice is listed under **Choices made for you** on the **Your turn** page, newest first, until you mark it as reviewed.

## Stacks

A stack is a chain of Shipherd branches in one repository where each builds on the one below: the bottom branch is based on trunk, the next on the bottom, and so on. Only the bottom has a PR for people to review. The layers above stay plain branches until they reach the bottom, so reviewers see one small PR at a time.

Stacks are made by epic coordinators. An epic coordinator passes `stack_on` to `create_ticket` to start the new ticket's branch from another ticket's branch and put it on top of that ticket's stack (a new stack if it has none). It can also call `stack_define` to turn existing branches into a stack. `list_stacks` shows the stacks, `stack_rebase` rebases one now, and `stack_layer_mode` opens a layer above the bottom as a draft PR when it needs CI, or closes that draft again. An epic coordinator sees a stack when one of its layers is the epic's ticket, but can only change stacks that belong to its epic or whose open layers are all its tickets. The global control has the same tools and can only change stacks from its own open terminal.

When the bottom PR merges, or trunk moves, Shipherd rebases the whole stack onto the new base. It uses `git rebase --update-refs` (git 2.38 or later), or one layer at a time on an older git. The work happens in a separate worktree under `~/.shipherd/stack-work`, so open sessions are never disturbed. Shipherd only moves a branch when it is not checked out with uncommitted changes (or untracked files the new tip would overwrite), its session is not busy, and nobody pushed to it in the meantime; otherwise it tries again later. Before moving any branch it saves the old tips under `refs/shipherd/stack-backup/…`, and **Restore from backup** puts them back. On a conflict Shipherd stops, leaves everything as it was, and puts the conflicting files and the `git rebase --onto` command to run in the mailbox of the session of that layer's ticket (a newer conflict on the same layer replaces one not delivered yet); the session is told to push its result only when **Force push** is on. The next rebase carries on from the session's resolution. A conflict nobody received for 30 minutes, or a rebase stuck or rolled back for a day, shows on the **Your turn** page.

After the bottom merges, the next layer becomes the bottom: Shipherd retargets it to trunk and, when `autoOpenBottomPr` is on, opens it as a ready PR. Draft layers carry the `draftLabel` label and a title that says not to review them.

**More** on the **Your turn** page shows the managed stacks: every layer from top to bottom with its state, PR, commits behind trunk and whether it was rewritten but not pushed, plus the latest rebase and buttons to rebase now, restore, open or close drafts, and stop managing the stack (branches and PRs stay as they are, and automatic detection does not bring it back).

There are two switches. **Rebase stacks automatically** (`autoRebase`, under **Settings → Workflow → Change local branches**) is the master switch and is off by default; with it off Shipherd only watches. **Post the stack overview as an issue** (under **Act on GitHub**) keeps an overview of an epic's stacks in one GitHub issue. Pushing rebased branches (with `--force-with-lease`) needs `externalForcePush`, pushing a layer for the first time needs `externalBranchPush`, opening PRs and drafts needs `externalPrOpen`, writing the stack position into PR titles and the depends line into descriptions needs `externalPrTitleEdit` and `externalPrDescriptionEdit`, and the draft label needs `externalPrLabel`, all under [Outward actions](#outward-actions). With those off Shipherd changes only the local branches and marks the layers it did not push.

The rest of the behaviour is fixed. Shipherd detects how the bottom PR was merged, rebases when trunk moves and once a day, folds `fixup!` commits once a layer's review comments are handled, opens the new bottom as a ready PR, and sends conflicts to the layer's session. Draft layers are labelled `stacked`; **Other notes from Shipherd** suggests closing a draft after 14 days, and reminds you when the bottom is 20 commits or 3 days behind trunk.

## Several companies or profiles

Start Shipherd with a different `SHIPHERD_HOME`. If each company has its own Claude Code login, also set a different `CLAUDE_CONFIG_DIR`. Each `SHIPHERD_HOME` is a separate Shipherd with its own database, memory, hook binary, logs and settings, and its own Electron profile (`$SHIPHERD_HOME/electron`). Shipherd passes both variables on to the `claude` sessions it starts, so their hooks report to the right inbox.

A profile started with `BUTLER_HOME` (the variable's name before the rename to Shipherd) keeps working: when `SHIPHERD_HOME` isn't set, Shipherd reads `BUTLER_HOME` and uses that folder as it is, without moving it. Switch to `SHIPHERD_HOME`; the old name will be dropped in a later major version.

Two Shipherd profiles that share one Claude Code configuration folder would install their hooks over each other. Give each profile its own `CLAUDE_CONFIG_DIR`.
