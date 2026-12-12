# DSH Octopus

> Open **Dispatch Center** in the left sidebar to manage multi-agent tasks, worktree diffs, local engines/accounts, and smart routing in one place—or run `/octo` in any chat to check status or preview routes.

Octopus coordinates DSH subagents and Agent Teams with Codex CLI, the embedded Antigravity (AGY) engine and optional OpenCode.

## Where to start

- **Workbench**: Launch parallel tasks directly, filter by *All / Running / Pending merge*, stream live SSE reasoning and tool calls, inspect line-by-line Git worktree diffs, send inline annotations back to the same session losslessly, and safely merge or discard.
- **Work style** controls delegation, write access, reasoning effort and worktree automation.
- **Agents & accounts** shows what’s ready and which tools you can share. If status is unknown, refresh detection or run `/octo doctor` before changing your login.
- **Scenario routing** lets you choose channel priority and primary and fallback models, inspect benchmarks and preview local execution with saved settings.

Workbench accepts inline images on compatible new turns, follow-ups and queue submissions. Handoffs and OpenCode are text-only. Image paths and extra read grants belong to chat delegation. Queue actions cannot set report requirements, accounts or approval policy.

## Core Capabilities

### 1. Dirty-Workspace Isolated Git Worktrees & Pure Diffs
- New isolated worktrees start at committed HEAD. The run records how many uncommitted files stayed behind. Enable **Copy uncommitted changes into new worktrees** to snapshot them into a private baseline.
- Diff review shows only the agent's net delta relative to that baseline. Before merging, a binary-capable delta is validated with `git apply --check --binary`: dirty checkouts receive only the agent delta, committed/stashed checkouts apply cleanly to `HEAD`, and concurrent conflicts abort safely while keeping the worktree intact.

**Smart merge in the owning chat.** Click Smart merge in the dock or sidebar to queue this session’s pending worktrees. The existing automatic switch queues newly completed tasks with observed changes. The Host stores the queue with the run and wakes the root chat when idle. Reopening the session resumes pending reviews. Click Smart merge again to wake an unfinished review. A manual click takes over the current batch if automatic merge has been turned off.

The root uses `local_agent_worktree` with `pending` and `inspect` to read the request, locate the worktree and pin the source and local main. It reviews with its usual tools. It can confirm that main covers the task and keep the checkout, retain uncertain work with a reason, or send a specific finding back to the original agent in its worktree. The repair budget defaults to two rounds and accepts zero through three.

For integration the root selects compatible snapshots from one repository. The Host composes one candidate and runs Git checks and its available npm `typecheck`, `build` and `test` scripts in a detached checkout. A failed or unverified command blocks publication. A successful candidate advances local main by compare-and-swap. Checkout synchronization preserves local edits and journals publication for restart recovery. Only Git-verified worktrees qualify for the existing cleanup setting. History distinguishes a published commit from a coverage assessment.

Validation uses the existing offline Linux Bubblewrap runner. Commands share a candidate checkout and can read the target repository’s installed dependencies. The defaults are 600 seconds per script and 3,600 seconds per verification attempt, shared with baseline comparisons. To run the same checks locally, use `node --experimental-strip-types scripts/check-final-code.mjs /path/to/source-snapshot /path/to/target-repository`.

### 2. Share DSH tools with delegated agents
- Choose tools once under **Dispatch Center → Agents & accounts**. Saved selections are an upper bound. An approved keyless OpenCode turn can request `sharedContext` to discover code, repository documents, project Mnemon documents and memories, standalone skills and Team tasks. Only sources available to the initiating session are offered. Excerpts can reach the chosen model and remain in history.
- Codex and AGY start each turn with a fresh set of permissions. Removing a tool or disabling sharing blocks new calls and pending results for the rest of that turn. Already delivered content and directory access remain available. AGY main-chat settings are separate.
- Codex and AGY filter recursive delegation, duplicate file/shell tools and memory writes. They use `dsh_discover_tools` / `dsh_call_tool` for large selections. For OpenCode, `requiresMcpBridge` alone still requests only explicitly selected and authorized Team queries. Forking history and requesting a single-file proposal each require a separate chat request and approval.
- To share one standalone text skill, enable global sharing and **DSH skills**. In chat, specify `skillName` on an explicit OpenCode delegation or a bound follow-up. DSH asks once per request before sending the text to the selected model through OpenCode Zen. The skill grants no tools or directory access. Later turns omit the text unless named and approved again. Prior history may retain it and cannot be recalled.

### 3. Which account will a task use?

Open **Dispatch Center → Agents & accounts**. Most users can leave advanced settings alone. Save agent switches and routing together. **Account actions take effect immediately.** Discarding the draft cannot undo them.

- **Codex** keeps your CLI login. For a separate ChatGPT account, enter the device code on OpenAI’s sign-in page. Enabled accounts can take new tasks automatically. Wait until an account is idle before changing it. Removal deletes its local credentials and Codex sessions.
- **AGY** keeps existing accounts and tracks 5-hour and 7-day quotas by model group. If a program is missing, check the DSH host. Codex and OpenCode use the general command paths. AGY uses its own `agyBin` setting.
- **OpenCode** runs only when enabled and explicitly requested by a task or scenario. It stays keyless unless you specify a Zen account. Zen requires the verified official 2.5.1 Linux x64 executable. DSH’s credentials service stores a new personal API key dedicated to Zen. Add it through DSH’s own HTTPS listener or a local loopback listener. Disabling or removing the account cancels its active turns.

To switch accounts, start a new task or hand off. Disabling an account blocks resumes. Removal permanently breaks the binding. Zen keeps the [same two models](opencode.zh.md#启用和选模), provider and network destination. Seeing a model cannot confirm authentication, remaining quota or continued free use.

### 4. Scenario routing and `/octo` commands
- `smart_subagent` checks scenario rules, current permissions and task requirements. For the same local model, an unpinned route prefers accounts that support the saved effort. If it is unavailable, the summary explains the actual choice. One-time effort requests remain strict. Only an explicit account rejection before first prompt submission allows retry on another eligible account. Pinned and resumed tasks keep their accounts.
- Run `/octo status`, `/octo runs`, `/octo preview [category]` or `/octo doctor` in chat.

## Compatibility & Safe Defaults
- Target host: DSH **`0.2.3-alpha.4`** on Node.js `>=24`.
- Least-privilege by default: discovery and code reviews stay read-only, while code edits run in isolated Git worktrees for review before merging.
- The configuration row is `octopus`. New runs are stored under `~/.dsh/storages/octopus/`, and AGY accounts use `~/.dsh/agy-acp/`.
