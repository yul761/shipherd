# How Shipherd works

**English** | [简体中文](how-it-works.zh-CN.md)

Tickets can be grouped into epics. An epic is one body of work, such as one Jira epic: it has one workspace, one coordinator session and one shared memory, and inside it the tickets can be sorted into features that are worked on in order. Talk the work through with the epic coordinator and it creates the tickets, sorts them into features, opens a session in each ticket and hands it its task. Sessions don't talk to each other directly. They share layered memory in a local StateCore store, so the progress and decisions one session saves can be read by the others in the same ticket or epic. The **Your turn** page puts what needs you first and lists every epic and ticket below that. When a session needs a decision from you it says so with `ask_user`, and it reports progress with `report`; both show up on the epic page and the **Global control** page. You can give tickets a [workflow](#workflows), an ordered list of steps that Shipherd walks each session through. Everything sessions learn also goes into one [shared brain](#shared-brain) they can search. Each working day Shipherd writes a handoff for every ticket that moved.

## Tickets and sessions

![A ticket's Overview tab: the PR that waits for you, what the agent said last, and the branch](media/ticket.png)

Each ticket has its worktree or branch, its Claude Code sessions (embedded terminals) and its PR state. Turn on **Settings → Basics → Show sessions started outside Shipherd** (`showOutsideSessions`, off by default) and the sessions you started outside Shipherd in the last 7 days show up under **Your turn → Unclaimed sessions**, so you can attach them to a ticket. While it is off, Shipherd doesn't scan `~/.claude/projects` to find them. A ticket can span several repos (say, a frontend and a backend): create it with or without a repo, then add more on the ticket page. Each repo has its own work mode and branch, and **Edit** changes them later. A new session asks which repo to work in. A running session, including one a coordinator started, has an × next to its button: click it twice to end that session. Its conversation is kept, and clicking the button opens it again. A session that is not running can be hidden with the same ×. It only leaves the list (its conversation is kept), and **Hidden** brings it back. Sessions that Shipherd opens do not stop at Claude Code's question about which servers from a repo's `.mcp.json` to enable: Shipherd enables them, except the ones you turned off in that repo before. All sessions of a ticket share its memory. A ticket has no coordinator of its own: its sessions work side by side, and in an epic the epic coordinator (see [Epics](#epics)) opens and manages them. Every ticket session gets a `shipherd-sessions` MCP server with `ask_user` and `report` (see [Questions and reports](#questions-and-reports)), `submit_evidence` to hand in [completion evidence](configuration.md#readiness-and-risk), `workflow_step_done` for a [workflow](#workflows), and the [shared brain](#shared-brain) tools.

New ticket branches start from the remote's default branch: Shipherd fetches origin first and branches off `origin/<default>` (`origin/HEAD`, or `main` / `master`), whatever your checkout is on, without touching it. Offline it uses what it fetched last, and a repo without a remote branches off its local `main`. A ticket stacked on another with `stack_on` still branches off the ticket below it.

Before Shipherd hands a new session its first task, it looks at the real terminal screen, so it never presses Enter on a trust dialog or a permission prompt. It then checks that the task was submitted.

There are deliberate limits:
- **Communication:** a coordinator never types into other sessions directly. It talks to them through their mailboxes (see [Mailbox](#mailbox)), and sessions also share the ticket and epic memory.
- **How many sessions run at once:** as many as memory allows. Before opening a session Shipherd checks that available memory minus what a new session needs stays above a reserve that scales with your machine (see [Parallel sessions](configuration.md#parallel-sessions)); there is no fixed number per ticket or epic. Archived tickets are listed under **Archived**, where you can restore them. In the terminal on Windows, Ctrl+V and right-click paste, and Ctrl+C copies when text is selected.

### Closing a ticket

A ticket you drop can be closed instead of left open. On the ticket page, **Close ticket** opens a dialog: a **Reason** (required, up to 500 characters), **Close the ticked PRs too** (the reason is posted as a public comment on each PR you tick, and only PRs on the ticket's own branches are offered) and **Also end its sessions**. The ticket then shows **Closed** with the reason and who closed it (you, a coordinator, or routing). Queued workflow notices are withdrawn. Its worktrees stay where they are: only a merge cleans them up. **Reopen** brings it back; closed PRs and ended sessions don't come back by themselves. While it is closed, **Close remaining PRs** closes PRs that are still open. When all of a ticket's PRs were closed without merging and none is open, it shows **Needs a decision**: Shipherd sets that by itself, and you can't pick it. Coordinators do the same with `close_ticket`, `reopen_ticket` and `set_ticket_status`; a coordinator must name the PRs to close, and it never ends its own session or one that is working or waiting at a prompt.

## Mailbox

Every session Shipherd opens has a mailbox. Whatever Shipherd or another session sends it goes there: a coordinator's message, a report or `ask_user` answer, a PR comment, a CI result, a merge notice, the next [workflow](#workflows) step, a "ready to merge" notice, a [brain](#shared-brain) digest, a stack conflict, the "carry on" after a refresh, what you send from the conversation tab, a reply. Messages are queued in Shipherd's database, so a restart doesn't lose them, and nothing is ever refused because the target is busy. A session that is working gets its messages at its next tool call, through a `PostToolUse` hook in its own per-session settings, with several merged into one. A session that is open but stopped gets them typed in, without you nudging it, the same safe way as a first task: Shipherd looks at the screen first, waits while you are typing, and checks afterwards that they were submitted. A closed session a coordinator started is resumed in the background, after a memory check, when another session sends it something; Shipherd's own notices (CI, merge notices, brain digests) wait until it is open again (see [Session lifecycle](#session-lifecycle)). The sender is told whether the message got in. If not, it hears why and roughly when, and a coordinator whose message is still queued after 2 minutes (10 if the target is still in the middle of a turn, and not while you are typing) gets a receipt saying so. **Deliver now** in the message list types a queued one in right away. A coordinator's message can ask to interrupt: Shipherd presses Esc first, then types it in. While a session's mailbox is empty, the hook is a single shell test that doesn't start Shipherd's hook program (about 2 ms instead of about 28 ms on an Apple-silicon Mac). A convention a session saves to memory isn't pushed to other sessions: they look it up with [`brain_search`](#shared-brain), and a coordinator tells a session what it needs with `send_message`. Each message is **Queued**, **Delivered** (between tool calls, or typed in) or **Replied**. The **Messages (N)** list on the **Global control** page and on an epic's **Control** tab shows the latest ones.

## Decisions from conversations

After each round in any session, Shipherd has a cheap model pick out the decisions, conventions, constraints and state changes in it. Short rounds, and rounds with no decisions in them, don't go to the model. Each point is saved to the memory that fits (the ticket, the epic or the workspace) and to the [shared brain](#shared-brain), with secrets masked first. Information only goes up: other sessions aren't sent anything and look things up when they need them, while coordinators get a [digest](#shared-brain). When you clearly say in a conversation that a ticket is dropped, that a ticket moves to another feature, or that a feature goes first, Shipherd makes that change and **Your turn** shows "Synced for you: …" with **Undo**. Closing a PR always asks you first. The switches are under **Settings → Basics → Memory (StateCore)**, with a cap of 300 model asks a day by default; see [Configuring Shipherd](configuration.md#memory-statecore).

## Epics

An epic has a name and groups tickets, say two frontend and two backend tickets, each with its own Jira id and branch. Create it with **+ New epic**. When asked for a repo you can pick the folder that holds your repos, such as `~/Code/shop` with `frontend/` and `backend/` inside. Shipherd lists the repos one level down and you tick the ones you want. Picking a parent folder works the same way when you create a ticket or add a repo. Every ticket in an epic gets its worktrees inside the epic's workspace, `<parent>-features/<epic name>` next to the parent folder by default, for example `~/Code/shop-features/checkout/frontend-dms-1234`. That way several tickets in one repo can be worked on at the same time. An epic has one **epic coordinator** session. It runs in the workspace and sees every ticket's worktree. Its `shipherd-sessions` server offers:

- `list_tickets`, which lists the epic's tickets, their repos and the feature each one is in;
- `list_repos`, which lists the epic's repos;
- `create_ticket`, which creates a ticket in the epic (its id, an optional title, the repos it uses, an optional branch, and optionally the feature to put it in or another ticket to stack it on with `stack_on`), with its worktrees in the workspace. The ticket shows up in Shipherd right away. So you can talk the epic through with the coordinator, let it create the tickets, and then let it start a session in each one;
- `start_session`, which opens a session in a ticket (naming the repo only when the ticket has several) and sends it a task as its first message. The new session appears under its ticket, where you can watch it, take over and answer its permission prompts;
- `list_sessions`, which shows the sessions of the coordinator and of every ticket, with what each is doing and the end of its last reply;
- `send_message`, which puts a message in the mailbox of one of the epic's ticket sessions or fix sessions, even while it is working. With `interrupt` Shipherd presses Esc first. Its last reply of that turn comes back to the coordinator;
- `session_activity`, which shows one session's activity plus its last command output (up to 4 KB);
- `end_session`, which closes a finished session of a ticket in the epic, or one of the epic's fix sessions, the same as clicking its ×. It refuses a session that is still working, one showing a prompt that waits for you, one that isn't running, and the coordinator itself;
- `refresh_session`, which gives one of those sessions a fresh context once it has stopped (see **Refresh keeps the conversation** under [Session lifecycle](#session-lifecycle));
- `close_ticket`, `reopen_ticket` and `set_ticket_status` (see [Closing a ticket](#closing-a-ticket));
- `get_workflow`, `set_workflow` and `list_workflow_presets` (see [Workflows](#workflows));
- `list_prs` and `pr_assessment`;
- the [feature tools](#features-inside-an-epic), the [stack](configuration.md#stacks) tools, the [shared brain](#shared-brain) tools, and `ask_user` and `report`.

All its sessions also share the epic's memory, `shipherd-feature`, for things like the API contract between frontend and backend. A `claude` you open yourself in the workspace folder counts as the epic's coordinator. Archiving an epic archives its tickets too; Shipherd refuses while a terminal of the epic or its tickets is running. Restoring it brings back the tickets archived with it.

### Features inside an epic

A feature is a light block: a name, an optional description, a place in the epic's order and a set of tickets. It has no coordinator, no workspace and no memory of its own. The epic coordinator manages them:

- `list_features` lists them in order, each with its tickets, their status and how many are merged, plus the tickets that are in no feature yet;
- `create_feature` creates one (a name unique in the epic, an optional description of up to 2,000 characters, and optionally `before`, the feature to put it in front of; otherwise it goes last);
- `reorder_features` sets a new order, which must name every feature exactly once;
- `set_ticket_feature` moves an existing ticket into a feature, or out of all of them with `null`.

The coordinator is told to push the features forward in order, one at a time, running features that don't depend on each other at the same time. A ticket is in at most one feature. There is no button for creating, renaming or reordering features: ask the coordinator, and the epic page shows the result. `reorder_features` and `set_ticket_feature` only change how Shipherd groups the tickets, so they don't ask for permission; `create_feature` does.

### The epic page

![An epic page, with its tickets grouped by feature](media/epic.png)

The epic page has two tabs, **Overview** and **Control**, and remembers which one it was last on; **+ New ticket** sits next to them. **Overview**, from top to bottom: a line of progress (how many tickets are merged and how many things wait on you) and the slowest ticket; the cards under **Waiting on you here**; once the epic has features, the **Features** section, with one collapsible row per feature, in order, saying how many of its tickets are merged and, when expanded, listing them (the first feature not fully merged starts expanded, and tickets in no feature are in a last row, **Not in a feature**); the epic's workflow and the step each of its tickets is on; **In progress**, what is moving without you right now (an agent at work, or a wait on CI, a reviewer, the merge queue or the PR below in a stack, with who and how long); the table of all tickets, only while the epic has no features; and **Status**, the summary across the epic's tickets, with what is in the way and what comes next, and the epic's **Plan** when it has one. The **Overview** label turns red while a card is waiting there. The summary is written by the nightly run for epics with new activity, by `/handoff` in the coordinator, or when you click **Update now**. It never shows a completion percentage. **Control** has the repos, the coordinator sessions and the terminal on the left and the conversation on the right: your exchange with the coordinator, with its sessions' reports mixed in by time.

A ticket row shows who's up (you, the agent, or someone outside such as CI or a reviewer by name), the status sentence for that turn (such as "The agent is fixing CI" or "Waiting for review from …") and its PRs. Each row shows the ticket's turn (see [PR progress](#pr-progress)), followed by "· N more PRs" when the ticket has other open PRs. Click a row to open the ticket.

In the sidebar, each epic is a row that collapses, with its tickets under it, above the tickets that are in no epic. Each ticket and epic there has a dot coloured by whose turn it is and the number of things waiting on you; they add up from ticket to epic and stay visible when the epic is collapsed.

### Stuck sessions

There is no fixed time limit, so a slow pre-push hook that is still working is left alone. Every 3 minutes Shipherd looks at each running session it opened, coordinators and standalone tickets included. If the transcript, the command output and the CPU use of the session's child processes have not changed for two checks in a row, Shipherd asks your own `claude` once, with no tools, whether the session is really stuck. It sends the current activity, the last command output and the end of the terminal. If the answer is yes, a **Stuck** card shows up on the **Your turn** page and under **Waiting on you here** on its epic, and the ticket or epic gets the stuck dot in the sidebar. There is no system notification. The card says what looks wrong and, when there is one, a suggested next step, with these buttons:

- **Take a look** opens the ticket page on the stuck session's terminal.
- **Open a fix session** opens a new session in the epic's workspace and hands it the details. The stuck session is left running, and the two share its worktree, so the new session's task says to tell the stuck session before changing a branch or stopping a process, to ask you before killing anything, and to tell the coordinator when the problem is solved.
- **It's fine, ignore** removes the card. It comes back only if the session moves again and then gets stuck again. It is only offered when the session was judged stuck for being silent, since that is the case that can be wrong (a very long test run, say).

The card also goes away by itself when the session has new activity. Nothing is fixed without your click, and stuck marks live in memory, so Shipherd checks afresh after a restart. Fix sessions and sessions of archived tickets or epics are not checked.

### Tickets from Jira or another tracker

Shipherd doesn't pull tickets on its own. To bring one in, create it yourself in **New ticket**, using the tracker's id as the ticket id, or ask the epic coordinator to create tickets from your tracker: it reads them through your company's tracker MCP and creates them with `create_ticket`.

### Upgrading from the old epic layer

Earlier versions had a separate epic layer above features, with a planning session of its own, and each ticket could have its own coordinator. Both are gone. On the first start after the upgrade:

- each old feature becomes an epic of its own, with its workspace, worktrees, coordinator and memory where they were;
- an old epic's plan is added to the **Plan** of each of its former features, and the notes its planning session saved in memory are copied into each one's epic memory, under **Earlier conventions** (see [StateCore memory](#statecore-memory));
- the old epics are archived and their workspaces are left on disk;
- the old epics' planning sessions and the coordinators that tickets had of their own are hidden; they stay under **Hidden**, and such a coordinator reopened from there resumes as an ordinary ticket session;
- pending reports from those sessions, and from these epics' coordinators (formerly feature coordinators) to an old epic's planning session, are dismissed; reports from ticket sessions still go to their epic coordinator. Pending questions from a planning session are dismissed too, since no terminal can take the answer; a ticket coordinator's questions stay for you to answer.

## Acceptance criteria and evidence

A ticket can carry a few acceptance criteria (definition of done). They come from three places: the **Acceptance criteria** box in **New ticket** (one per line); the `dod` argument of the epic coordinator's `create_ticket` (the coordinator reads Jira acceptance criteria and passes them on; a list is split into items, otherwise the text is one item; at most 50 items of 2000 characters); and later edits under **Acceptance criteria** on the ticket's **Overview**, or through the coordinator's `edit_dod`. Sessions cannot change criteria. A removed item is only hidden; its record stays in the database.

The session proves them item by item with `submit_evidence` (putting `dod` ids on `checks` and `ui`). Only two things count: a screenshot with `dod` (png, jpg, gif or webp up to 8 MB, copied into Shipherd's data directory), and a check that passed and has output. Prose doesn't count. After a check that did not pass, the item is not proven until a later submission proves it (on any of the ticket's PRs or repositories); a later check without output does not clear the failure. Evidence is tied to the commit: when the PR's head changes, or the item's text is edited, it has to be handed in again.

With several PRs or repositories, each repository is judged on its own:

- It has an open PR: only the current commit of an open PR counts; evidence on merged PRs no longer does. With several open PRs, evidence on each counts against that PR's own current commit, and proving an item on one of them is enough. A PR that was just linked and not read yet proves nothing.
- No open PR, but a merged one: evidence for the merged commit still counts. Evidence from a new branch after the merge counts once that branch has a PR.
- The PR was closed without merging: evidence on that branch does not count. If a new PR is opened, the new one is used.
- No PR yet: the last commit evidence was handed in for on that branch counts, and the Overview and the acceptance card say that this evidence has no PR yet. A draft that Shipherd closed itself (a stack layer turned back into a plain branch) is treated the same way.

On the Overview each item says whether it has evidence; screenshots open full size and outputs expand. While a ticket has criteria and any of them lacks evidence, its PR is not ready: readiness gets one more failing condition, the card does not say it can be merged, the coordinator is not told to merge, and the session is told which items are missing. The merge rules themselves are unchanged. Tickets without criteria behave as before. Once all are proven, **Your turn** shows a **Ready for your sign-off** card with the table; click it to open the ticket's Overview. The daily brief reports such tickets as how many of their criteria have evidence.

## Questions and reports

Every session Shipherd opens has two tools, `ask_user` and `report`, so you no longer have to scroll a terminal for the question that is waiting for you.

- `ask_user` records one thing you have to decide, with optional options and background, and ends the session's turn.
- `report` hands progress to the coordinator above the session and to you. Its kind is `progress`, `done`, `blocked` or `choice` (a choice the session made for you because one option was clearly the one to recommend). A `done` or `blocked` report from a ticket session or fix session in an epic goes into the mailbox of the epic coordinator (see [Mailbox](#mailbox)). Reports from a standalone ticket, from an epic coordinator and from the global control are only stored, and the session is told that no coordinator manages it; the global control sees them with `list_inbox`. `progress` and `choice` reports are only stored.
- On the right side of an epic's **Control** tab, the reports from its sessions show up in the conversation with the coordinator, in time order, with who and when (with no coordinator session yet, only the reports are listed); the **Global control** page does the same with the latest 30 reports from everywhere. A pending `ask_user` question is a card on the **Your turn** page and under **Waiting on you here** on its epic. The card shows the question, up to two of its options as buttons and **Take a look**, which opens the session's terminal. On the ticket's **Overview** tab, a question from a running session is the ticket's turn and takes the top line, with one button, **Go answer**, that switches to the **Terminal** tab. Any other question (a later one from the same session, or one from a session that has since ended) gets its own row below, with up to two options as buttons and **Take a look**, which switches to the **Terminal** tab but doesn't pick the session that asked. There is no answer box: a third option onward, or an answer in your own words, goes in the terminal.
- An answer from a button goes into the session's mailbox as "you asked …, the user's answer: …": a working session gets it at its next tool call, a stopped one has it typed in. Right after you click, the card or row says it is on its way. On a question row of the ticket's **Overview** this stays while you switch tabs; if you leave the ticket and come back before it is delivered, the question shows again, and answering it again replaces your earlier answer. If you answer in the terminal first, the card goes away by itself.
- From a session, only what is really yours to decide gets a card: a permission, question or plan confirmation on the screen, a pending `ask_user`, a session that is really stuck, and a reply that asks for a decision. A reply such as "Shall I continue?" or "Anything else?" doesn't count, and a coordinator isn't listed again for what its child sessions already asked. PRs get cards too (**Ready to merge**, **Review requested**, and **Nobody on it**, say when CI failed and no session is fixing it), and so do the Shipherd notices that need you (**Shipherd needs a click**, see [Your turn page](#your-turn-page)). The number next to **Your turn** in the sidebar counts all of these cards.
- These two tools are allowed in the settings file Shipherd writes for the session, so they don't ask for permission on first use. So are the server's read-only tools, `submit_evidence`, `workflow_step_done` and `brain_remember`; tools that close tickets or change a workflow still ask.

## Your turn page

![The Your turn page, with a card for each thing that waits for you](media/your-turn.png)

The **Your turn** page is the first entry in the sidebar, and the entry shows how many things wait for you. Each thing that needs you gets a card at the top: a session waiting on a confirmation, a pending question, a reply that asks for your decision or really stuck, a PR ready to merge, a review requested from you, a PR nobody is on, and Shipherd notices that need you (a Claude limit, CI results with no session to take them for 30 minutes, review comments waiting for you, a stack conflict). Below the cards are **+ New ticket** and **+ New epic**, the **Archived** and **Unclaimed sessions** entries, and the table of all your work, one row per epic and ticket. Then come two collapsed lists: **In progress** shows every session that is running, with what each one is doing, its PR and CI, and how long it has been at it (click a row to open its terminal); **Choices made for you** appears when sessions have recorded choices they made on their own, and opens by itself while some are unreviewed. At the bottom, the collapsed **More** section holds **Other notes from Shipherd** (notices that only tell you something), the memory card, **Live**, recent merges, the usage line, the managed stacks and the PRs waiting for your review. **Live** shows the sessions that are working as small terminal cards around a Shipherd card: each card has its ticket, repo, a status pill and the last 3 tool calls, and a dot runs along a dashed line when a session writes to memory (blue, toward Shipherd) or reads from it (green, back to the session). A card waiting for you turns yellow and says **Needs you**. At most 8 cards are drawn. When nobody is working it says so. The working count on the page and in the groups counts only sessions that are really working (thinking, running a tool or a background command); a stopped session with a PR open is counted as idle. The animation respects your system's reduced-motion setting, and pauses while the window is in the background or **Live** is scrolled out of view. The usage line shows the last 7 days of token usage: the total, the share of cache reads, and the share of turns with 200k or more tokens of context. It counts the sessions Shipherd opened, their subagents, and the `claude` runs Shipherd starts in the background (handoffs, epic summaries, stuck checks), read from Claude Code's transcripts on your machine. Click the line for the split by kind (**ticket sessions**, **coordinators**, **subagents**, **background jobs**) and by model. The shares are weighted by relative price, for comparing only; Shipherd doesn't convert them to money.

## PR progress

Each ticket has one turn: the most urgent of its open PRs' turns and its session's turn, which is yours, an agent's or someone else's, by name. While a PR is open, a session that has stopped or is idle doesn't count, so the ticket follows the PR, but a question from the session still comes first. The turn shows on the **Your turn** page and on an epic's **Overview**. Where the ticket is a row (those lists, the table on **Your turn** and the top line of the ticket's own **Overview**), "· N more PRs" follows when the ticket has other open PRs; the cards don't show it. A ticket page has three tabs, **Overview**, **Terminal** and **Conversation**, and the rest is further down its **Overview**, PR by PR: the stages (see [PR stages](#pr-stages)), CI, review, risk and readiness, and unresolved comments. Stacked PRs per repo and the PRs waiting for your review are under **More** at the bottom of the **Your turn** page.

### PR stages

The stages are in the **Stages** section of a ticket's **Overview** tab, collapsed until you open it (remembered per ticket on this computer); the collapsed **Details** higher up only says how many stages of its newest PR are done, together with the context size. For every repo of the ticket it shows six steps: design, development, self-review, CI, peer review and merge. Done steps are green, the current one is blue, failed or sent-back ones are red, and steps not reached yet are grey. Shipherd works each step out by itself: design starts when a session of the ticket calls a design skill (such as brainstorming or writing-plans) and ends with the first commit on the branch, and shows **Skipped** if no skill was called (a design done earlier in the epic's coordinator counts as done); development starts with that first commit; self-review starts when a session calls a review skill (such as code-review or simplify) and ends at the next push or when the PR opens, and shows **Skipped** if none was called; CI starts once the PR is open, and a failed run sends the PR back to development; peer review starts when CI passes and ends when a person (not the PR author, not a bot, and not Copilot) approves, and a person asking for changes sends it back to development and counts the next round as round 2, while merging without any approval shows **Skipped**; merge ends when the PR is merged, and a PR closed without merging is marked **Closed**. Shipherd reads the PR's review list rather than `reviewDecision`, so repos that do not require reviews work too. If the hook program is out of date, design and self-review show **Unknown**, not **Skipped**. Sessions started before this version, and older tickets, may show design and self-review as **Skipped** even if a design or review was done, because those sessions were not recorded: skill tracking only starts with sessions launched after the upgrade (the Skill hook is added to a session's settings when it starts). A person's approval that is later dismissed no longer counts as peer review. Under the steps is a timeline: skill calls, the first commit, CI results, Copilot and peer review comments, and the `report`s the ticket's sessions send, such as the one-line summary after self-review. A **Hide timeline** toggle collapses it, remembered per row on this computer.

## Workflows

A workflow is an ordered list of steps for getting a ticket done. Set it under **Settings → Workflow**, or click **Set it up with Claude** there and say how you want to work. The steps are **Write the code**, **Self-review**, **Open the PR**, **CI passes**, **Bot review**, **Address comments**, **Review again**, **Human review** and **Merge**. **Open the PR** can open a draft first, **Bot review** and **Review again** ask Copilot or Codex, **Review again** runs up to 5 rounds (2 by default), and **Merge** says who merges: **Coordinator merges** or **I merge**. Two presets come with it: **Fast** (write it, open a PR, merge once CI passes) and **Strict** (self-review, Copilot review, address comments, review again, then you merge).

A workflow can be set globally, per repo, per epic or per ticket. The lowest layer that has one wins and replaces the ones above it as a whole; with none set, tickets follow the default workflow: write the code, self-review, open the PR, CI passes, bot review, address comments, human review. The last step waits for you: merge the PR yourself, or tell the epic coordinator or the global coordinator that it can be merged. Shipherd doesn't start the merge or remind anyone to. The ticket page shows a **Workflow** strip; the epic page shows **This epic's workflow** with where each ticket is.

- **Shipherd tells the session the next step.** After each step it puts a message such as "step 3/6 is …" in the ticket session's mailbox. Most steps are judged from what actually happened (the PR, CI, reviews). The session marks the rest itself with `workflow_step_done`: writing the code, self-review, addressing comments and reviewing again. It can't mark a step while an earlier step that Shipherd judges itself (such as CI or a bot review) isn't done; CI running again after the fixes are pushed doesn't stop it from marking **Address comments**.
- **A bot that can't be asked doesn't hold the ticket up.** When you are the one who merges (the default workflow and **Strict** included), **Bot review** is skipped if Shipherd's request fails, if the session was told to ask and reports with a reason that it can't, or if no review comes within 60 minutes. The strip marks the step as skipped and says why. A review that comes later still counts: its comments go to the session and the ticket goes back to **Address comments**. When the coordinator merges, the step is never skipped, so nothing is merged without the review you asked for.
- **Steps out of order are stopped.** When a session runs `gh pr create` before the steps that come first are done, the hook stops it and says what is left. It also stops it when a workflow may be set but can't be read right now, for example when git doesn't say in time which GitHub repo a folder is. A merge (`gh pr merge`, the same through `gh api`, or a merge or push into the target branch; see the [known limits](configuration.md#merge-coordinator)) is stopped while earlier steps are pending, when the workflow leaves the merge to you, or when someone other than the coordinator tries to merge in a workflow where the coordinator merges. Under the default workflow, only the global coordinator and the epic's current coordinator can merge, and they are told to do it only when you say a PR can be merged; a ticket session is stopped and told to wait. The check is on who merges: Shipherd doesn't check what you said, or whether the earlier steps are done.
- **Coordinators can read and set workflows** with `get_workflow`, `set_workflow` and `list_workflow_presets`. An epic coordinator can change only its own epic and its tickets, and is told to confirm the steps with you first.

### Telling the coordinator a PR can merge

When the coordinator is the one who merges (the workflow reaches **Merge** with **Coordinator merges**) and CI passes on the current commit of each open PR of a ticket in an epic (in a repo with no CI, 10 minutes with no checks also counts), Shipherd puts "PR #N CI is green (head …). Ready to merge." in the epic coordinator's mailbox. Draft PRs count and are marked (draft). It is sent once per commit and pulled back while still queued if a new commit is pushed, CI goes red or the PR closes. Under the default workflow, no such message is sent. A failed CI still goes only to the ticket's session.

## Global control

One global session above all the epics, opened from **Global control** in the sidebar. Its working directory is `~/.shipherd/workspaces/_shipherd`, and it uses the workspace memory. Only one runs at a time: if one is open, the button switches to it, and to use another conversation you first quit it in the terminal. Its page, **Global control**, has no tabs: the session and its terminal are on the left, and the conversation is on the right, with the reports from every epic and ticket mixed in by time and the folded **Messages (N)** below.

- **It can see** all epics, the features inside them and every ticket, every PR with its review and CI state, every open session with what it is doing and whether it needs you, and the pending questions and recent reports (`list_epics`, `list_features`, `list_tickets`, `list_prs`, `list_sessions`, `session_activity`, `list_inbox`). `list_epics` gives each epic's status, coordinator session, summary and blockers, its features in order with how many of their tickets are merged, and whether the summary is stale. `list_prs` includes each PR's base and head branch, draft flag, reviewers asked and reviews given, mergeability and labels. `progress_overview` returns the whole progress overview in one call: the counts, whose turn each open PR is and for how long, PR stacks, the PR table and a one-line progress per epic.
- **It acts** mostly by talking: `send_message` passes a message to an epic coordinator, named by epic or by session id. Ticket sessions and fix sessions can't be messaged. If the coordinator's terminal is closed (closed for being idle, or since Shipherd restarted), Shipherd reopens its latest conversation, or a new coordinator if the epic never had one, and hands it the message. An open one gets it through its mailbox: at its next tool call if it is working, typed in once it has stopped and you aren't typing. With `interrupt` Shipherd presses Esc first. Each message gets a `requestId`; when the target finishes that turn, its last reply is typed back into the global control as a **[Reply]** block naming the `requestId`, and **Messages (N)** on its page lists the latest 30 messages, newest first, each **Queued**, **Delivered** or **Replied**. `refresh_epic_summary` writes a new epic summary in the background, the same as **Update now**. `refresh_session` clears a session's context. `ask_user` and `report` work as for any session; its own reports are only stored. Like an epic coordinator, it can also close and reopen tickets (see [Closing a ticket](#closing-a-ticket)), read and set [workflows](#workflows), and use the [shared brain](#shared-brain), where it sees everything.
- **It can't** create tickets or open a session for any other reason, and apart from those tools and [stacks](configuration.md#stacks) it creates, deletes and ends nothing. That stays with the epic coordinators.
- The read-only tools, and `brain_remember`, are allowed in the settings Shipherd writes for the session, so reading doesn't stop at a prompt each time. `send_message`, `refresh_session`, `refresh_epic_summary` and the ticket, workflow and stack tools that change something still ask.
- **Daily brief.** The top of the global control page shows today's brief without asking: what needs you, what got done, what is in progress by epic, and what nobody is looking after; each row opens the ticket, PR or question. Code builds it (no claude, no quota) at 08:00 and on first launch each day; the last 14 days can be browsed. Ask the global control "where did we get yesterday" and it calls `daily_brief`, which returns the same data; an epic coordinator has the same tool for its own epic.
- While the global control is open it has its own live card under **More** on the **Your turn** page. When it stops to wait for your answer it gets a card on that page.
- The global control is never refreshed or closed for being idle automatically.

## Merge coordinator

When two tickets in the same repo are about to collide, Shipherd steps in before the merge. It watches the sessions it opens, whichever epic or ticket they belong to, and checks only merges into a target branch and branch switches in a shared folder. It uses git to tell whether the branches conflict. First come, first served: the first merge goes ahead and the other ticket is told it will have to rebase; a merge that conflicts with one already under way waits until that one lands. Details are in [Configuring Shipherd](configuration.md#merge-coordinator).

## Session lifecycle

- **Ending finished sessions.** An epic coordinator can close a session that has stopped and waits for input, using `end_session`. It refuses a session that is working, one waiting for your answer, and itself.
- **Cleaning up sessions.** A terminal left open and idle takes hundreds of MB. After a session has been idle for 180 minutes, Shipherd has it write a handoff and then ends its terminal. The session stays in the list and can be resumed. It is skipped while anything waits on you, a background task runs, it waits for a merge or CI result, or (for a coordinator) a child session is working. Time the computer was asleep doesn't count. A hidden session is deleted from Shipherd after 14 days; its conversation file stays. In the session bar, **Clean up idle** closes the sessions that have been idle for 5 minutes or more at once, and the **Hidden** list has **Delete all**. See [Configuring Shipherd](configuration.md#memory-statecore).
- **Closed sessions are resumed for messages.** When a coordinator messages a closed session it started (say, after a restart), Shipherd resumes it in the background after a memory check and delivers. Sessions you end with × stay ended. **Settings → Basics → Resume the sessions that were working after a restart** (off by default) resumes the sessions that were working when Shipherd last quit; see [Configuring Shipherd](configuration.md).
- **Refresh keeps the conversation.** When a session is refreshed (the ↻ button, a coordinator's `refresh_session`, or automatically when its context grows too long), Shipherd first has it write a handoff and waits until memory has stored it. It also saves the last few turns of the conversation to `~/.shipherd/refresh/<session>.md`, without calling a model. After `/clear` the session recalls the handoff, reads that file and carries on with what it was doing, or says what it is waiting for and keeps waiting. It no longer stops and waits for your next instruction.
- **Worktree cleanup after merge.** Once a handoff reports that a ticket's PR is merged, Shipherd removes that ticket's worktrees with `git worktree remove`. The branch is kept, and opening a session there again rebuilds the worktree. Shipherd does not remove a worktree that has uncommitted changes or untracked files, or one whose own session is still running in a terminal. In that case the ticket page shows why, with a **Check again** button, and Shipherd tries again when that terminal exits. Files ignored by `.gitignore` (`node_modules`, a local `.env`) are removed with the worktree.
- **Keep awake.** When sessions should keep running while you're away with the lid open, tick **Keep awake** at the bottom of the sidebar (the tray menu has the same switch). While it's on, the computer doesn't sleep when idle and the screen stays on. It turns off when you untick it, when the computer goes to sleep (closing the lid), and when Shipherd quits, and Shipherd always starts with it off. Closing the lid still puts a Mac to sleep; on Windows that depends on your lid setting.

## Status and nightly handoffs

At 16:00, Monday to Friday, Shipherd asks your own logged-in `claude` to write a structured handoff for every ticket that had activity. The latest one is the ticket's **Status**, on its **Overview** tab: what got done, next steps, blockers and open questions, with an **Update status** button that writes a new one now. Earlier ones are under **Log** at the bottom of the same tab.

- `Edit`, `Write` and `NotebookEdit` are always denied.
- Shipherd allows file reads, `gh pr view`, `gh pr checks`, `git log`, `git status`.
- Any other permission comes from your own Claude Code settings: the user-level allow rules (the runs use `--setting-sources user`) and any managed policy settings.
- Your user-level and plugin hooks don't run in them, guard hooks included, and your MCP servers don't start in them, so they can't read your tracker.
- These runs are not strictly read-only. If your settings allow, say, `Bash(npm:*)`, the runs can use it too.

Inside a session you can also type `/handoff`. In an epic's coordinator, `/handoff` writes the epic's summary instead of a ticket handoff, and Shipherd then runs handoffs in the background for the epic's tickets that had activity since their last one.

## StateCore memory

Progress, decisions and cross-ticket learnings go into a local [StateCore](https://github.com/yul761/StateCore) store. Every session Shipherd starts can `recall` them. **Memory**, under **Log** on the ticket's **Overview** tab, shows each entry's history.

Shipherd embeds StateCore. Each session Shipherd starts gets two keyless MCP servers. `shipherd-memory` holds this ticket's memory and `shipherd-workspace` holds learnings shared across tickets. Sessions of a ticket in an epic also get `shipherd-feature`, the epic's memory (scope `feature:<id>`), which the epic's coordinator gets together with `shipherd-workspace`. Features inside an epic have no memory of their own.

The epic's memory is where conventions shared across its tickets live, such as an API contract or a naming rule, and it holds about 60 of them. A session saves one with `remember`. Notes in the scope count toward StateCore's 30; when the scope reaches 26, Shipherd moves the oldest notes Claude wrote into the epic's archive, until 20 are left (it checks each time a session of the epic stops, and at start-up). StateCore keeps the moved notes on its audit trail, and the archive keeps the newest 40. The handoff Shipherd writes to the scope carries the epic's summary, then **Plan** (the epic's plan, when it has one), **Conventions** (the decisions in the epic's summary) and **Earlier conventions** (the archive), then the next steps and open questions. To change an earlier convention, remember the new version. A burst of more than 4 new notes between two stops can still push out the oldest ones. Ticket scopes are unchanged.

**Do not also install StateCore's own Claude Code capture plugin.** Shipherd already provides StateCore memory in the sessions it starts, and with both installed memory is recorded twice. Settings warns you if it finds the plugin.

- **No model, no network.** StateCore runs only on your machine and calls no model. The memory servers that Claude Code starts get no model API key: Shipherd strips model variables from their environment and turns StateCore's background digest off. Shipherd's own writes (handoffs, decisions, learnings) are deterministic and need no model.
- **Long entries stay word for word.** What Claude saves with `remember(consolidate: true)` (up to 2,000 characters) is kept as an event, exactly as written. Nothing distils it into facts; `recall` returns it among the recent events, next to the notes.
- **Memory holds 30 live notes per ticket.** StateCore keeps at most 30 notes per scope (one scope per ticket). Since statecore-mcp 1.1, replaced decisions free their slots. A ticket can still fill up if it has more than 30 decisions at once (Shipherd keeps at most 24 of its own), or if Claude writes many notes itself. See [docs/configuration.md](configuration.md#how-memory-works).

## Shared brain

Everything sessions learn also goes into one ledger, the shared brain: the points [picked out of conversations](#decisions-from-conversations), the notes saved to any of the three memory servers, handoffs and reports. Each entry knows which ticket, epic or product it belongs to, and secrets are masked before it is written. A note that drops out of memory (pushed past the 30-note cap, or moved to the epic's archive) still counts in the ledger until it is forgotten or undone. The ledger is a separate file, `~/.shipherd/statecore/brain.db`, and it has no page or setting of its own.

- **Search.** Every session Shipherd opens gets `brain_search`, `brain_why` (the history of one entry), `brain_remember` and `brain_changes` (what changed since a given point). Search works in English and in Chinese, where even a single character finds a match. A ticket session sees its own ticket, its epic, the decisions, conventions and constraints of the epic's other tickets, its products and the global level; it can write to its ticket, its epic and its products, but not to the global level. An epic coordinator sees and writes its epic, all its tickets, its products and the global level. The global control sees everything.
- **A digest for coordinators.** It only goes up: only coordinators get it. Each has one **Brain** message in its mailbox listing the decisions, conventions, constraints and state changes that concern it since it last read: an epic coordinator gets those of its epic and its tickets, the global control only, at epic, product and global level, state changes, important entries, and what a session recorded with `brain_remember`. The same thing is sent once (a rewording isn't new), and a coordinator's own notes aren't sent back to it. A digest lists at most 8 entries, and two are at least 10 minutes apart. Corrections, retractions and important entries wake it up; everything else waits for its next turn. Notes that were already in memory before Shipherd started are treated as history and left out.

## Language

The UI comes in English and Chinese. It follows your system language at first (Chinese for any Chinese locale, English otherwise); change it under **Settings → Basics → 语言 / Language** or on the first-run wizard. The language also switches the default prompts Shipherd sends to `claude`, so handoffs and memory notes are written in that language; prompts you edited yourself are kept. Installs upgraded from 1.2.0 or earlier stay in Chinese until you change it. After switching, click **Install / repair** under **Settings → Health check** once so the `/handoff` command is rewritten in the new language. These docs quote the labels of the English UI; the [Chinese version](how-it-works.zh-CN.md) quotes the Chinese ones.

## What Shipherd does not touch

- **Your Claude Code configuration.** Shipherd changes it only when you click the hook install, either in the first-run wizard or with **Settings → Health check → Install / repair**. That adds four hooks (`SessionStart`, `Stop`, `UserPromptSubmit`, `SessionEnd`) to your user-level `settings.json` and writes `commands/handoff.md`. Your other hooks and commands are kept, and the first time it saves a copy of the file as `settings.json.shipherd-backup`. Sessions Shipherd starts also record Skill calls (only the skill name) through a hook in their own settings, which is how it tells whether design and self-review happened. Memory is never registered with `claude mcp add`. Instead, Shipherd passes `--mcp-config` on the command line of each session it starts.
- **Your tracker and code host.** Shipherd has no Jira, GitHub or Claude login of its own. Jira, Linear, GitLab or any other tracker is read only by your company's Claude Code, through its own MCP servers. PRs are read by `claude` with your `gh`.
- **The network.** Shipherd's own code doesn't use the network. A lint rule enforces this; see [Privacy model](#privacy-model).

## Where your data lives

| Path | What |
|------|------|
| `~/.shipherd/app.db` | Tickets, sessions, handoffs, settings, and the outward-action audit (SQLite). Tables left by older versions (morning briefs, the LLM call log, the sensitive-terms list, review lessons, pre-reviews, checks, the notification log) stay but are empty or no longer used. |
| `~/.shipherd/statecore/statecore.db` | StateCore memory |
| `~/.shipherd/statecore/brain.db` | The [shared brain](#shared-brain) ledger |
| `~/.shipherd/inbox/` | Hook reports waiting to be processed (`inbox/bad/` keeps unreadable ones) |
| `~/.shipherd/bin/shipherd-hook` | The hook program Claude Code runs (`shipherd-hook.exe` on Windows) |
| `~/.shipherd/mcp/tickets/<ticket>.json` | The memory `--mcp-config` file, rewritten each time a session for that ticket is opened |
| `~/.shipherd/mcp/features/<id>.json` | The `--mcp-config` file of an epic's coordinator |
| `~/.shipherd/workspaces/<ticket>/` | An empty folder for background runs of a ticket with no repo; a coordinator a ticket had of its own before the upgrade also resumes here |
| `~/.shipherd/workspaces/_shipherd/` | The working directory of the global control |
| `~/.shipherd/mcp/shipherd.json` | The `--mcp-config` file of the global control |
| `~/.shipherd/refresh/<session>.md` | The last turns of a conversation, saved before a refresh and read back after it; deleted with the session |
| `~/.shipherd/logs/main.log` | Logs. **Settings → Health check → Export diagnostics** saves its last lines together with performance counters, for a report about Shipherd being slow (see [the configuration guide](configuration.md#export-diagnostics)). |

An epic's workspace is not under `~/.shipherd`: it sits next to your repos (see [Epics](#epics)), and holds that epic's worktrees. Workspaces of epics archived by the upgrade stay where they were.

On Windows `~` is `%USERPROFILE%`. Set `SHIPHERD_HOME` to use another folder. Shipherd also honours `CLAUDE_CONFIG_DIR` for the Claude Code configuration it reads and the hooks it installs.

Apart from the hook install, Shipherd only reads Claude Code's files:

- `settings.json`: hook status, plugin check, MCP approvals
- `commands/handoff.md`: whether it is Shipherd's own
- `~/.claude.json`: your MCP servers and approvals
- the session transcripts under `~/.claude/projects`: unclaimed sessions (only scanned while **Show sessions started outside Shipherd** is on), `/handoff` output and the live status
- the command output files Claude Code writes under `claude-<uid>/<project>/<session>/tasks/` in the system temp directory (on macOS `/private/tmp`): the live status and stuck checks
- the session registry files in `~/.claude/sessions/`: a running session's name, so a fix session can message it

The transcripts, output files and registry files are Claude Code's internal files, and an update can change them. If Shipherd can't read them, the live status falls back to the command and how long it has run.

Shipherd keeps one random data key, `core-secret.key` in its Electron profile folder (below), encrypted with the OS keychain (macOS Keychain / Windows DPAPI). It reads the key at every start. A webhook address saved by an older version stays encrypted in `app.db` and is no longer used.

On macOS, a dialog may ask whether Shipherd may use "shipherd Safe Storage" in your keychain (Electron names the item after the app's internal name, `shipherd`). Click **Always Allow**. Since 4.1.2 releases are signed with a Developer ID, so macOS keeps the permission across upgrades; it asks once more on the first upgrade from 4.1.1 or earlier. Those older releases, and any build without the signing secrets, are only ad-hoc signed, so macOS treats every new version of them as a different app and asks again after each upgrade.

Upgrading from 3.x deletes the personal API key, its settings, the sensitive-terms list and the LLM call log from `app.db`. Shipherd no longer has a way to show or clear them.

Electron also keeps its own profile folder, with Chromium's caches and the single-instance lock: `~/Library/Application Support/shipherd` on macOS and `%APPDATA%\shipherd` on Windows. When `SHIPHERD_HOME` is set, Shipherd uses `<SHIPHERD_HOME>/electron` instead. It also holds the data key described above.

## Privacy model

Shipherd keeps its data in local SQLite files and calls no model of its own. Data leaves your machine only through your own `claude`, a once-a-day update check through your `gh`, and the GitHub writes through your `gh` that you switch on yourself (outward actions). Every outward action and update check is recorded in the local audit table.

Shipherd calls no model of its own and has no API key. All model work, including handoffs and memory notes, goes through your own `claude`, under your company's login and settings. Data leaves your machine in only three ways:

- **Your `claude`.** The sessions Shipherd starts and the background runs (handoffs, summaries, stuck checks) are your own Claude Code. What it sends is up to Claude Code and your company's configuration.
- **Outward actions through your `gh`.** Replies to PR comments, pushes, PR edits and the like. Each kind has its own switch under **Settings → Workflow → Act on GitHub**, all off by default, and every action taken, failed or skipped is recorded in the local audit table.
- **The update check through your `gh`.** Shipherd checks for updates once a day through your own `gh` and only tells you. It never downloads or installs anything, sends no HTTP requests itself, and skips quietly without `gh`. Turn it off in **Settings → Basics**; every check is recorded there too.

A lint rule keeps it this way: no source file may use the network, except the phone bridge's relay link (`src/main/mobile/relay-link.ts`, a feature that is hidden and off unless you turn it on internally) and a test-only recorder. The memory servers get no model key.

## Code signing

**Status:** since 4.1.2 the macOS installers are signed with Developer ID and notarized by Apple as described below, so Gatekeeper opens them without a warning (4.1.1 and earlier, and builds without the signing secrets, carry only an ad-hoc signature: open one with **System Settings → Privacy & Security → Open Anyway**). The Windows installer is still unsigned, which is why SmartScreen warns on first launch (the [README](../README.md#install) shows how to get past it). Shipherd has no auto-update either: it only tells you when a new version is out.

Signing is done only by [`.github/workflows/release.yml`](../.github/workflows/release.yml) on GitHub Actions. The five signing secrets below are environment secrets of the protected GitHub environment `release`, whose deployment policy allows only the `main` branch and `v*` tags; only the macOS build on those refs uses the environment. With the secrets, the macOS installers are signed with a Developer ID Application certificate (hardened runtime), notarized by Apple and stapled, so both the dmg and the zip open without a Gatekeeper warning. Without them (forks without the secrets, pull requests, manual runs on any other branch, a build on your own machine) the macOS app gets only an ad-hoc signature. The Windows installer is not signed either way, and its build never uses the environment. Shipherd's own release builds come from version tags on this public repository.

### Signing the macOS build of a fork

You need a paid Apple Developer Program membership. Set these five secrets in one of two ways. Set all five or none: with only some of them the release build stops with the names of the missing ones.

- **In an environment named `release`** (recommended, like this repository): create it under **Settings → Environments**, limit its deployment branches and tags to `main` and `v*`, and add the secrets there (`gh secret set NAME --env release -R owner/repo`).
- **As repository secrets** (**Settings → Secrets and variables → Actions**, or `gh secret set NAME -R owner/repo`). If your fork has no `release` environment, GitHub creates an empty one the first time a run on `main` or a tag uses it; repository secrets still apply there.

| Secret | What it is |
|---|---|
| `CSC_LINK` | Your **Developer ID Application** certificate and its private key, exported from Keychain Access as a `.p12`, then base64-encoded: `base64 -i cert.p12 \| pbcopy`. |
| `CSC_KEY_PASSWORD` | The password you gave the `.p12` when you exported it. |
| `APPLE_API_KEY_P8` | The full text of an App Store Connect API key (the `.p8` file, `-----BEGIN PRIVATE KEY-----` included). Create it under **Users and Access → Integrations → App Store Connect API**; the **Developer** role is enough for notarization. Apple lets you download it only once. |
| `APPLE_API_KEY_ID` | That key's Key ID (10 characters). |
| `APPLE_API_ISSUER` | The Issuer ID shown above the key list (a UUID). |

Then try it without making a release: run the workflow by hand on `main`, `gh workflow run release.yml --ref main` (or **Actions → Release → Run workflow**). A manual run builds, signs and notarizes, checks the result and uploads the installers as artifacts; by default it creates no release. A release is drafted only when a pushed `v*` tag's commit has a green CI run on `main` (both platforms): the **ci-gate** job waits for that run to finish and drafts nothing unless it passed. The one override is a manual run on the `v*` tag with **skip_ci_check** on: it drafts the release without looking at CI, leaves a warning in the run log naming who did it, and adds a line saying so to the release notes. With **require_signing** on (the default) it fails if the secrets are missing instead of falling back to ad-hoc, and on any ref but `main` or a `v*` tag it fails at once, because signing is only available there. With it off, a run on another branch builds macOS ad-hoc. Either way only runs on `main` and `v*` tags sign: off them the workflow treats the secrets as unset, even repository secrets. The step **Verify the macOS signature and run the packaged app** checks that every executable and native module inside is signed with your Team ID with the hardened runtime, that the app and the dmg carry a stapled notarization ticket, that Gatekeeper accepts them, and that the packaged app starts.

The App Store Connect key is written to a private temporary file on the runner only for the signing steps and deleted afterwards; the certificate goes into a temporary keychain that electron-builder removes when it finishes. Nothing prints either of them. The hardened runtime entitlements are in [`build-resources/entitlements.mac.plist`](../build-resources/entitlements.mac.plist), each with the reason it is needed.

Team roles:

- **Committers and reviewers:** [@yul761](https://github.com/yul761)
- **Approvers:** [@yul761](https://github.com/yul761)

### Privacy policy

This program will not transfer any information to other networked systems unless specifically requested by the user or the person installing or operating it.

- **Network.** Shipherd sends no telemetry and has no accounts or license checks. Once a day it asks GitHub for the latest release through your own `gh` and only tells you; it never downloads or installs anything (see [Privacy model](#privacy-model)).
- **Claude Code.** Shipherd starts your own `claude` CLI. That CLI connects to Anthropic, or to whatever endpoint your company configured, under your login and settings.
- **Outward actions.** Shipherd writes to GitHub through your `gh` only for the kinds you switch on, and records each one (see [Privacy model](#privacy-model)). Shipherd has no LLM API of its own.
- **Local data.** Everything Shipherd stores stays on your machine (see [Where your data lives](#where-your-data-lives)).

## Known issues

- The Windows installer is unsigned (see [Code signing](#code-signing)). macOS builds are Apple silicon only.
- No auto-update.
- On the first upgrade from an ad-hoc signed build (4.1.1 and earlier) to a signed one, macOS asks once more for keychain access; later upgrades keep it.
- **Live status limits.** A command piped into `| tail` prints nothing until it ends, so the status shows no output for it. On Windows, Shipherd doesn't check child-process CPU and may not find a command's output, so the status can show only the command and how long it has run.
- **Windows, npm-installed Claude Code.** Shipherd starts the npm/pnpm `claude.cmd` shim's target directly, without `cmd.exe`. The target is either the native `claude.exe` or `node <script>`.
  - If Claude Code was installed with `--ignore-scripts`, or its native optional package is missing, `bin\claude.exe` is only a small placeholder file.
  - Sessions then fail to start, and npm's "native binary not installed" message never appears.
  - To fix it, reinstall Claude Code without `--ignore-scripts`.
