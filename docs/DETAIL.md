# DSH Octopus

> Open **Dispatch Center** in the left sidebar to manage multi-agent tasks, worktree diffs, local engines/accounts, and smart routing in one place—or run `/octo` in any chat to check status or preview routes.

`dsh-octopus` is the multi-agent Dispatch Center and workbench for DeepSeek Harness (DSH). It coordinates **DSH native subagents**, **Agent Teams**, **Codex CLI**, and an **embedded Antigravity (AGY) engine** so each agent contributes its native strengths under one shared DSH brain.

## 4 Flat Workbench Views

- **Workbench**: Launch parallel tasks directly, filter by *All / Running / Pending merge*, stream live SSE reasoning and tool calls, inspect line-by-line Git worktree diffs, send inline annotations back to the same session losslessly, and safely merge or discard.
- **Quick setup**: View ready local agents and smart-routing status at a glance, configure channel priority (*local-first* / *DSH-first*) and default write boundaries, and toggle the **Host Capability Bridge** to share DSH Skills, web/image readers, and plugin/MCP tools with local agents.
- **Agents & accounts**: Manage Codex CLI (including Fast 2x priority tier) and the embedded AGY engine—sign in multiple AGY accounts, inspect live 5h/7d quota windows, set preferred accounts, and configure geo-fence checks.
- **Advanced routing**: Curate DSH subagent candidate pools, bind fixed rules across 13 built-in categories (+ up to 8 custom categories), configure an optional independent reviewer, run free **Dispatch simulation** previews, and browse the capability atlas.

## Core Capabilities

### 1. Dirty-Workspace Isolated Git Worktrees & Pure Diffs
- New isolated worktrees start at committed HEAD. The run records how many uncommitted files stayed behind. Enable **Copy uncommitted changes into new worktrees** to snapshot them into a private baseline.
- Diff review shows only the agent's net delta relative to that baseline. Before merging, a binary-capable delta is validated with `git apply --check --binary`: dirty checkouts receive only the agent delta, committed/stashed checkouts apply cleanly to `HEAD`, and concurrent conflicts abort safely while keeping the worktree intact.

**One action for the current session:** Click **Smart merge (N)** beside **Reconcile** in the pending worktrees bar above the message box, even when the list is collapsed. The control at the top of Local Agents in the sidebar shares the same operation; use either one. It processes all pending worktrees in that session. Each task still offers diff inspection and ordinary merge. The result summarizes merges and items needing attention. Conflicts or unverified changes are kept for inspection; other sessions and remotes are untouched.

**The inbox is not the history.** A click authorizes AI management of the current batch. Automatic smart merge applies the same semantics to newly eligible tasks. Already-enabled settings use this behavior directly, without a migration prompt or per-item confirmation. Completed rows leave the inbox, including previously acknowledged integrations; they are not sent for a fresh review just to dismiss them. Processed counts are not Git-verification counts. History distinguishes new merges, verified existing changes, AI-assessed coverage and user acknowledgements.

- **Divergence:** Compare the task and source changes with the actual target implementation. An evidence-backed AI coverage decision archives the item without creating a commit or authorizing deletion. Insufficient evidence or a genuine product choice is an exception, not permission to reintroduce superseded code.
- **Conflict:** Within the batch authorization and current write policy, try to resolve supported text conflicts in an isolated checkout. Independently review the result before changing the target. Unsupported conflicts or failed verification retain the checkout; they do not cause an unbounded retry or block unrelated tasks.

Automatic resolution is limited to safely reproducible text conflicts on Linux. The model can propose replacement text for pinned conflict fragments, without command execution. A separate review checks the resulting diff. Binary conflicts, unavailable permissions, snapshot changes and unsuccessful reviews leave the target untouched. Coverage assessments use the pinned target’s code and available test source as static evidence, not as a claim that the tests ran. The original worktree is kept, and the private resolution checkout may also remain available for inspection.

Smart merge runs the candidate’s npm scripts in the order `typecheck → build → test`. They share one detached checkout, so tests can read the build output. Each command runs in an offline Linux Bubblewrap sandbox with private `/tmp` and `/var/tmp` and `TMPDIR=/tmp`. If the checkout has no dependencies or only an empty mount point, every command gets the same read-only mount of the target repository’s existing physical `node_modules` directory.

A failing candidate command is compared with the same command on the pinned local main, including its prerequisite scripts in a separate checkout. A passing baseline or additional named node:test/TAP failures identifies a regression and starts repair. Shared failures, failures without comparable identities, a missing baseline script, sandbox startup failures and timeouts are recorded as unverified. Independent code review continues. The timeline and batch summary flag these items for a spot check and retain command status, time and output. The host caches baseline results by repository and commit for up to 32 targets in memory.

Each script defaults to 600 seconds. Candidate and baseline share a 3,600-second budget per verification attempt. Both limits can be set to 1–7,200 seconds in Local Agents settings (`worktreeCheckTimeoutSeconds` and `worktreeCheckBudgetSeconds`). With no detected scripts, Git checks and independent review still run. The reviewer compares the patch with the task and records a conclusion for each reported gap.

To run the production checks locally, from the plugin source run `node --experimental-strip-types scripts/check-final-code.mjs /path/to/source-snapshot /path/to/target-repository`. The second directory supplies local main and dependencies. The command checks a temporary copy and prints JSON with each result and the spot-check flag. Exit status 1 indicates a regression or a command setup error.

When a new check failure or an independent review finding calls for a repair, Octopus resumes the original agent thread in its worktree with the findings. The default repair budget is two rounds, configurable from zero to three. Review and repairs can consume model quota. Smart merge verifies a candidate against committed main in isolation. Before advancing the local ref it checks the checkout holding main, preserves edits that already contain the patch, and backs up files that need rewriting. Conflicts and partial staging leave main untouched. A saved sync plan lets maintenance finish an interrupted update. History offers backup restoration while main and the affected files still match the sync.

Git operations and locks can wait up to 24 hours. A moving main triggers up to three attempts. Updated policies recheck older open receipts and preserve explicit deferrals.

The run timeline and batch history retain validation results, repair attempts and commit IDs. **Revert** on a committed item prepares a new revert commit in a detached checkout and advances local main with the same checks. Smart merge retains the worker checkout. Cleanup is a separate action.

### 2. Per-Turn Authenticated DSH Host Capability Bridge
- No need to duplicate rules, memory, Skills, or MCP servers across Codex and AGY. Each delegated turn spins up a temporary localhost MCP gateway secured with a 256-bit Bearer token and tears it down when the turn ends.
- Recursive delegation, duplicate local file/shell tools, and memory-write tools are automatically filtered out; large toolsets expose on-demand discovery via `dsh_discover_tools` / `dsh_call_tool`.

### 3. Native Structured Engines, Embedded AGY Multi-Account & Read-Only Sandbox
- **Codex CLI (`app-server` JSON-RPC 2.0)**: Delivers rules via `developerInstructions` and supports native `thread/resume`, live `turn/steer`, `turn/interrupt`, and Codex Fast 2x (`serviceTier: "priority"`).
- **Embedded AGY Engine (`agy acp`)**: Built-in multi-account 5h/7d quota scheduling and automatic failover; read-only tasks (`scout` / `code-review`) run in a confined read-only sandbox that blocks out-of-workspace reads, symlink escapes, `.env` secrets, writes, and shell execution.
- Automatically yields AGY registrations without conflict if standalone `@morsewayne/dsh-agy-acp` is also enabled.

### 4. Smart Routing, Optional Independent Reviewer & `/octo` Commands
- Supports both fixed rules and evidence-backed smart selection (`smart_subagent`); when an independent reviewer is configured, decline, timeout, or unavailability refuses dispatch rather than silently downgrading.
- Slash commands in any chat: `/octo status`, `/octo runs`, `/octo preview [category]`, `/octo doctor`.

## Compatibility & Safe Defaults
- Target host: DSH **`0.2.3-alpha.4`** on Node.js `>=24`.
- Least-privilege by default: discovery and code reviews stay read-only, while code edits run in isolated Git worktrees for review before merging.
- The configuration row is `octopus`. New runs are stored under `~/.dsh/storages/octopus/`, and AGY accounts use `~/.dsh/agy-acp/`.
