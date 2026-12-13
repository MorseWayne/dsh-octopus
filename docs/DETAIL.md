# DSH Octopus

> Open **Dispatch Center** in the left sidebar to manage multi-agent tasks, worktree diffs, local engines/accounts, and smart routing in one place—or run `/octo` in any chat to check status or preview routes.

Octopus coordinates DSH subagents and Agent Teams with Codex CLI, the embedded Antigravity (AGY) engine and optional OpenCode.

## Where to start

- **Workbench**: Launch parallel tasks directly, filter by *All / Running / Pending merge*, stream live SSE reasoning and tool calls, inspect line-by-line Git worktree diffs, send inline annotations back to the same session losslessly, and safely merge or discard.
- **Work style** controls delegation, reasoning effort, file writes and worktree automation. Codex and AGY follow the global write policy. Grant OpenCode access under the matching policy. Switching policies grants no new permission. Uncheck an existing grant and save to revoke it even while inactive.
- **Agents & accounts** lets you enable agents, inspect models, manage accounts, edit advanced settings and choose shared tools. If status is unknown, refresh detection or run `/octo doctor` before changing your login.
- **Scenario routing → Agents in automatic routing** includes Codex and AGY by default. Uncheck an agent to exclude it from automatic selection, automatic fallback and recommended fills. You can still name it, pick it manually or use it in a primary or fallback rule. Save before previewing dispatch.

Workbench accepts inline images on compatible new turns, follow-ups and queue submissions. Handoffs are text-only. OpenCode has no approved production image model. Image paths and extra read grants belong to chat delegation on supported agents. Queue actions cannot set report requirements, accounts or approval policy.

## Start with OpenCode

1. With the official 2.5.1 Linux x64 executable and sandbox dependencies on the DSH host, enable OpenCode in **Agents & accounts** and save. Click **Refresh detection → Models eligible for Octopus dispatch**. Leave the command path blank if detected. Try a free keyless model for a read-only review without setting up an account.
2. In **Scenario routing**, search for the full `provider/model` ID and choose a primary or fallback. Keyless models need no account selection. For automatic selection, check **OpenCode** under **Agents in automatic routing**. Only available, confirmed free keyless models qualify. Save and run `/octo preview code-review`.
3. For edits, ask the lead to list models with `openCode.nativeChat` via `local_agent_status`. Only verified free keyless Chat Completions models with tools qualify. Responses models do not. Use a local session with write permission for the source repository. Both OpenCode write switches default to off.

Under **Work style**, choose **Isolated branch (Worktree)**, allow edits in the OpenCode row and save. Review the diff, continue in the same worktree or use Smart merge. For a one-off edit to the current checkout, choose **Direct workspace write** and separately allow validated edits. The host publishes unstaged changes from a temporary copy. Direct tasks cannot resume. Project content may reach the selected model. See the [OpenCode guide (中文)](opencode.zh.md).

## Core Capabilities

### 1. Dirty-Workspace Isolated Git Worktrees & Pure Diffs
- New isolated worktrees start at committed HEAD. The run records how many uncommitted files stayed behind. For compatible agents, **Copy uncommitted changes into new worktrees** captures a private baseline. OpenCode native worktrees require this option, shared directories and setup commands to be off.
- Diff review shows only the agent's net delta relative to that baseline. Before merging, a binary-capable delta is validated with `git apply --check --binary`: dirty checkouts receive only the agent delta, committed/stashed checkouts apply cleanly to `HEAD`, and concurrent conflicts abort safely while keeping the worktree intact.

**Smart merge in the owning chat.** Click Smart merge in the dock or sidebar to queue this session’s pending worktrees. The existing automatic switch queues newly completed tasks with observed changes. The Host stores the queue with the run and wakes the root chat when idle. Reopening the session resumes pending reviews. Click Smart merge again to wake an unfinished review. A manual click takes over the current batch if automatic merge has been turned off.

The root uses `local_agent_worktree` with `pending` and `inspect` to read the request, locate the worktree and pin the source and local main. It reviews with its usual tools. It can confirm that main covers the task and keep the checkout, retain uncertain work with a reason, or send a specific finding back to the original agent in its worktree. The repair budget defaults to two rounds and accepts zero through three.

For integration the root selects compatible snapshots from one repository. The Host composes one candidate and runs Git checks and its available npm `typecheck`, `build` and `test` scripts in a detached checkout. A failed or unverified command blocks publication. A successful candidate advances local main by compare-and-swap. Checkout synchronization preserves local edits and journals publication for restart recovery. Only Git-verified worktrees qualify for the existing cleanup setting. History distinguishes a published commit from a coverage assessment.

Validation uses the existing offline Linux Bubblewrap runner. Standard checks can read the target repository’s installed dependencies. Smart merge batches containing OpenCode native worktrees use separate copies without the main checkout’s installed dependencies. An agent’s own checks cannot replace this verification. The defaults are 600 seconds per script and 3,600 seconds per verification attempt, shared with baseline comparisons. For the standard checks, use `node --experimental-strip-types scripts/check-final-code.mjs /path/to/source-snapshot /path/to/target-repository`.

### 2. Share DSH tools with delegated agents
- Choose tools once under **Dispatch Center → Agents & accounts**. Saved selections are an upper bound. An approved keyless OpenCode turn can request `sharedContext` to discover code, repository documents, project Mnemon documents and memories, standalone skills and Team tasks. Only sources available to the initiating session are offered. Excerpts can reach the chosen model and remain in history.
- Codex and AGY start each turn with a fresh set of permissions. Removing a tool or disabling sharing blocks new calls and pending results for the rest of that turn. Already delivered content and directory access remain available. AGY main-chat settings are separate.
- Codex and AGY filter recursive delegation, duplicate file/shell tools and memory writes. They use `dsh_discover_tools` / `dsh_call_tool` for large selections. For OpenCode, `requiresMcpBridge` alone still requests only explicitly selected and authorized Team queries. Forking history and requesting a single-file proposal each require a separate chat request and approval.
- To share one standalone text skill, enable global sharing and **DSH skills**. In chat, specify `skillName` on an explicit OpenCode delegation or a bound follow-up. DSH asks once per request before sending the text to the selected provider and model. The skill grants no tools or directory access. Later turns omit the text unless named and approved again. Prior history may retain it and cannot be recalled.

### 3. Which account will a task use?

Open **Dispatch Center → Agents & accounts**. Use **Manage accounts** for Codex or AGY and **View providers** for OpenCode. Save agent switches, routing and write permissions together. AGY engine settings are saved separately. **Account actions take effect immediately.** Discarding the draft cannot undo them.

- **Codex** keeps your CLI login. For a separate ChatGPT account, enter the device code on OpenAI’s sign-in page. Enabled accounts can take new tasks automatically. Wait until an account is idle before changing it. Removal deletes its local credentials and Codex sessions.
- **AGY** keeps existing accounts and tracks 5-hour and 7-day quotas by model group. If a program is missing, check the DSH host. Advanced settings show the command path for each agent. The AGY shortcut opens the existing `agyBin` setting.
- **OpenCode** manages sign-in and account switching. The DSH owner can select providers from the same-origin settings page over HTTPS or HTTP on a trusted LAN. DSH handles proxy settings and external ports. The official Linux x64 2.5.1 service must run under the same user on the DSH host. Octopus verifies its loopback peer on every connection. Review history retention and charges before allowing task dispatch. Automatic selection requires separate consent. Eligible API key models also offer **One-time text** without project, tool or conversation context.
- **Manage legacy bindings** appears only for existing Zen or local bindings, independent of the current OpenCode login. Authorizing a paid Zen model for a specific binding still requires DSH’s own HTTPS or a loopback-only listener accessed over loopback.

To change a task’s binding, start a new task or hand off. Disabling or removing a legacy OpenCode binding cancels active turns. Removal permanently breaks the binding without deleting the provider’s original files. A model listing cannot verify authentication, remaining quota or future prices.

### 4. Scenario routing and `/octo` commands
- `smart_subagent` checks scenario rules, current permissions and task requirements. For the same local model, an unpinned route prefers accounts that support the saved effort. If it is unavailable, the summary explains the actual choice. One-time effort requests remain strict. Only an explicit account rejection before first prompt submission allows retry on another eligible account. Pinned and resumed tasks keep their accounts.
- Run `/octo status`, `/octo runs`, `/octo preview [category]` or `/octo doctor` in chat.

## Compatibility & Safe Defaults
- Target host: DSH **`0.2.3-alpha.4`** on Node.js `>=24`.
- Local tasks default to read-only. Global write policy, executor settings and the owning session’s permissions all apply. Enabling OpenCode alone leaves automatic routing and both write switches off.
- The configuration row is `octopus`. New runs are stored under `~/.dsh/storages/octopus/`, and AGY accounts use `~/.dsh/agy-acp/`.
