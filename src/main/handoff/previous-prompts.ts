/** BTL-320 去掉 followups 以前的默认 prompt，原样留着：设置里存的是它们（点过保存没改过）就当作默认值。不要改。 */
export const BEFORE_BTL320_HANDOFF_PROMPT = `你在为 Shipherd 生成 ticket {{ticket}}（{{title}}，分支 {{branch}}）的 handoff：总结这个 session 到目前为止的进度，供之后的 session 和记忆使用。

要求：
1. 用 tracker MCP 工具读取 ticket {{ticket}} 的描述、评论和子任务。可用的工具：{{tracker_tools}}。工具不可用或读取失败时 jira 填 null，不要编造。
2. 用 \`gh pr view <分支>\` 和 \`gh pr checks <分支>\` 读取 PR 状态（分支：{{branch}}）。ticket 涉及几个仓库就在每个仓库的目录里各查一次，把找到的 PR 都放进 prs；一个都没有时 prs 填 []。PR 的 url 照 gh 输出的原样复制，不要自己拼或猜。
3. 只读：不要修改任何文件，不要提交或推送。
4. followups 是“合并或部署之后还要做的事”（改配置、开关 feature flag、部署、写文档等）。下面列出了已有的 followups：已有的项保留原来的 id；已经做完的 done 填 true；新发现的项 id 填 null。
5. done_today 只写今天实际完成的事；next_steps 的第一条写明天最先要做的一步。

上一次 handoff：
{{previous_handoff}}

已有的 followups：
{{open_followups}}

输出一个 JSON 对象，字段如下：
{{schema}}

示例：
{{example}}
`;

export const BEFORE_BTL320_REFRESH_PROMPT = `只查询 ticket {{ticket}}（分支 {{branch}}）的最新状态，不要总结对话，也不要修改任何文件。

1. 用 \`gh pr view <分支>\` 查询 PR 的 state 和 review 状态（分支：{{branch}}）。几个仓库就在每个仓库的目录里各查一次，PR 都放进 prs；没有 PR 时 prs 填 []。PR 的 url 照 gh 输出的原样复制，不要自己拼或猜。
2. 用 tracker MCP 工具查询 ticket {{ticket}} 的状态和子任务。可用的工具：{{tracker_tools}}。不可用时 jira 填 null。
3. status：PR 都已合并填 merged_pending_followup；还有 PR 打开中填 in_review；其他情况沿用当前状态 {{current_status}}。

只输出一个 JSON 对象，包含 status、prs、jira 三个字段，含义同下：
{{schema}}
`;

export const BEFORE_BTL320_HANDOFF_PROMPT_EN = `You are writing Shipherd's handoff for ticket {{ticket}} ({{title}}, branch {{branch}}): summarize this session's progress so far for later sessions and memory.

Requirements:
1. Read ticket {{ticket}}'s description, comments and subtasks with the tracker MCP tools. Available tools: {{tracker_tools}}. If the tools are unavailable or fail, set jira to null; never make it up.
2. Read the PR state with \`gh pr view <branch>\` and \`gh pr checks <branch>\` (branch: {{branch}}). If the ticket spans several repos, check in each repo's folder and put every PR you find into prs; if there is none, set prs to []. Copy each PR url exactly as gh prints it; never build or guess one.
3. Read only: don't change any file, don't commit or push.
4. followups are "what still has to happen after the merge or deploy" (config changes, feature flags, deploys, docs and so on). The existing followups are listed below: keep their ids; set done to true for the ones that are finished; use null as the id of a new item.
5. done_today lists only what was actually finished today; the first item of next_steps is the first step tomorrow.
6. Write every text field in English.

Previous handoff:
{{previous_handoff}}

Existing followups:
{{open_followups}}

Output one JSON object with these fields:
{{schema}}

Example:
{{example}}
`;

export const BEFORE_BTL320_REFRESH_PROMPT_EN = `Only look up the latest state of ticket {{ticket}} (branch {{branch}}). Don't summarize the conversation and don't change any file.

1. Look up the PR state and review state with \`gh pr view <branch>\` (branch: {{branch}}). With several repos, check in each repo's folder and put every PR into prs; if there is none, set prs to []. Copy each PR url exactly as gh prints it; never build or guess one.
2. Look up ticket {{ticket}}'s status and subtasks with the tracker MCP tools. Available tools: {{tracker_tools}}. If they are unavailable, set jira to null.
3. status: merged_pending_followup if all PRs are merged; in_review if a PR is still open; otherwise keep the current status {{current_status}}.

Output only one JSON object with the three fields status, prs and jira, meaning the same as below:
{{schema}}
`;
