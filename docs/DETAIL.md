# DSH Octopus

> Open **Dispatch Center** in the left sidebar to manage multi-agent tasks, worktree diffs, local engines/accounts, and smart routing in one place—or run `/octo` in any chat to check status or preview routes.

Octopus coordinates Codex CLI, the embedded Antigravity (AGY) engine and optional OpenCode.

## Where to start

- **Workbench**: Launch parallel tasks directly, filter by *All / Running / Pending merge*, stream live SSE reasoning and tool calls, inspect line-by-line Git worktree diffs, send inline annotations back to the same session losslessly, and safely merge or discard.
- **Work style** controls delegation, reasoning effort, file writes and worktree automation. Codex, AGY and OpenCode follow the same global write policy.
- **Agents & accounts** lets you enable agents, inspect models, manage accounts, edit advanced settings and choose shared tools. If status is unknown, refresh detection or run `/octo doctor` before changing your login.
- **Scenario routing → Agents in automatic routing** includes Codex and AGY by default. Uncheck an agent to exclude it from automatic selection, automatic fallback and recommended fills. You can still name it, pick it manually or use it in a primary or fallback rule. Save before previewing dispatch.

Use the main chat to approve a single PNG for OpenCode. Handoffs accept text only.

## Start with OpenCode

1. Sign in through the local Linux x64 OpenCode 2.5.1 service, then enable and save OpenCode in **Agents & accounts**.
2. Choose the full signed-in model ID. Saved automatic routing still applies and may incur charges.
3. Select the global write policy in Work style. Edits require workspace tools and a writable owning session.

See the [OpenCode guide (中文)](opencode.zh.md).

## Core Capabilities

### 1. Dirty-Workspace Isolated Git Worktrees & Pure Diffs
Worktrees start at HEAD. OpenCode can sync uncommitted files, use read-only snapshots of shared directories and run isolated setup commands.
- Diff review shows the agent's net changes from its baseline. Ordinary merges target the current checkout. With unrelated local edits, Merge applies the task patch and Squash commits only the affected paths. Unrelated staged and unstaged changes stay intact.
- Both modes stop on overlapping local edits, including edits to different lines of the same file and untracked files with identical content. Commit, move or stash the affected files in the target checkout first. Handle untracked and ignored files explicitly. Copying edits into a task baseline grants no permission to overwrite them. Conflicts between committed changes can still be resolved in the original worktree and reviewed again.

**Smart merge in the owning chat.** Click Smart merge in the dock or sidebar to queue this session’s pending worktrees. The existing automatic switch queues newly completed tasks with observed changes. The Host stores the queue with the run and wakes the root chat when idle. Reopening the session resumes pending reviews. Click Smart merge again to wake an unfinished review. A manual click takes over the current batch if automatic merge has been turned off.

The root uses `local_agent_worktree` with `pending` and `inspect` to read the request, locate the worktree and pin the source and local main. It reviews with its usual tools. It can confirm that main covers the task and keep the checkout, retain uncertain work with a reason, or send a specific finding back to the original agent in its worktree. The repair budget defaults to two rounds and accepts zero through three.

The root selects compatible snapshots from one repository. The host builds a single candidate commit in a temporary Git object store. It reads the root `package.json` at the reviewed commit of local `main`. Removing or changing an existing npm `typecheck`, `build` or `test` command or its `pre` or `post` hooks requires separate manual review. Newly added checks run too. Projects without these scripts show Git checks only.

Failed checks, stale snapshots and local edits on affected paths keep the worktree available. After successful checks and a fresh source comparison, the host imports only the objects needed by the final candidate and advances local `main` by compare-and-swap. There is no remote push. If `main` is checked out, the host updates its checkout and records a journal for interrupted synchronizations. Smart merge no longer combines overlapping local edits or creates separate file backups. Older merged-file backups remain restorable from history. Only Git-verified integrations qualify for cleanup. A worktree marked as covered by the root is retained.

Validation uses the existing offline Linux Bubblewrap runner. Standard checks can read the target repository’s installed dependencies. Smart merge batches containing OpenCode native worktrees use separate copies without the main checkout’s installed dependencies. An agent’s own checks cannot replace this verification. The defaults are 600 seconds per script and 3,600 seconds per verification attempt, shared with baseline comparisons. For the standard checks, use `node --experimental-strip-types scripts/check-final-code.mjs /path/to/source-snapshot /path/to/target-repository`.

### 2. Share DSH tools with delegated agents
- Choose tools once under **Dispatch Center → Agents & accounts**. Saved selections are an upper bound. An approved signed-in OpenCode turn can request `sharedContext` to discover code, repository documents, project Mnemon documents and memories, standalone skills. Only sources available to the initiating session are offered. Excerpts can reach the chosen model and remain in history.
- Codex and AGY start each turn with a fresh set of permissions. Removing a tool or disabling sharing blocks new calls and pending results for the rest of that turn. Already delivered content and directory access remain available. AGY main-chat settings are separate.
- Codex and AGY filter recursive delegation, duplicate file/shell tools and memory writes. They use `dsh_discover_tools` / `dsh_call_tool` for large selections. Forking history and requesting a single-file proposal each require a separate chat request and approval.
- To share one standalone text skill, enable global sharing and **DSH skills**. In chat, specify `skillName` on an explicit OpenCode delegation or a bound follow-up. DSH asks once per request before sending the text to the selected provider and model. The skill grants no tools or directory access. Later turns omit the text unless named and approved again. Prior history may retain it and cannot be recalled.

### 3. Which account will a task use?

Open **Dispatch Center → Agents & accounts**. Use **Manage accounts** for Codex or AGY and **View providers** for OpenCode. Save agent switches, routing and the write policy together. AGY engine settings are saved separately. **Account actions take effect immediately.** Discarding the draft cannot undo them.

- **Codex** keeps your CLI login. For a separate ChatGPT account, enter the device code on OpenAI’s sign-in page. Enabled accounts can take new tasks automatically. Wait until an account is idle before changing it. Removal deletes its local credentials and Codex sessions.
- **AGY** keeps existing accounts and tracks 5-hour and 7-day quotas by model group. If a program is missing, check the DSH host. Advanced settings show the command path for each agent. The AGY shortcut opens the existing `agyBin` setting.
- **OpenCode** uses native sign-in. Sign in and switch providers in OpenCode.


Public models and legacy bindings are disabled. Catalogs do not establish remaining quota.

### 4. Scenario routing and `/octo` commands
- `local_agent_delegate` checks scenario rules, current permissions and task requirements. For the same local model, an unpinned route prefers accounts that support the saved effort. If it is unavailable, the summary explains the actual choice. One-time effort requests remain strict. Only an explicit account rejection before first prompt submission allows retry on another eligible account. Pinned and resumed tasks keep their accounts.
- Run `/octo status`, `/octo runs`, `/octo preview [category]` or `/octo doctor` in chat.

## Compatibility & Safe Defaults
- Target host: DSH **`0.3.0-rc.1`** on Node.js `>=24`.
- The global write policy defaults to read-only. Edits require a supported model and a writable owning session. Automatic routing for OpenCode remains optional.
- The configuration row is `octopus`. New runs are stored under `~/.dsh/storages/octopus/`, and AGY accounts use `~/.dsh/agy-acp/`.
