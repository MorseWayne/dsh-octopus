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
- Code-editing runs automatically start in an isolated Git worktree after snapshotting uncommitted main-checkout state (staged, unstaged, untracked, deletions, file modes, symlinks, and binaries) as an internal baseline—without touching the main `.git/index`.
- Diff review shows only the agent's net delta relative to that baseline. Before merging, a binary-capable delta is validated with `git apply --check --binary`: dirty checkouts receive only the agent delta, committed/stashed checkouts apply cleanly to `HEAD`, and concurrent conflicts abort safely while keeping the worktree intact.

**One action for the current session:** Click **Smart merge (N)** beside **Reconcile** in the pending worktrees bar above the message box, even when the list is collapsed. The control at the top of Local Agents in the sidebar shares the same operation; use either one. It processes all pending worktrees in that session. Each task still offers diff inspection and ordinary merge. The result summarizes merges and items needing attention. Conflicts or unverified changes are kept for inspection; other sessions and remotes are untouched.

Follow the workflow card instead of repeatedly refreshing. It distinguishes changes **already on the target branch** from **newly merged** changes, with the actual branch and a verified commit when available. Expand a task to see its evidence or affected files. Unrelated tasks can finish while one needs your decision:

- **Divergence:** Inspect the diff. If the target already implements the intended change differently, you can acknowledge integration. This is a human decision, not a new Git commit or permission to delete a checkout.
- **Conflict:** Skip the item or explicitly authorize the agent to resolve its conflicts in an isolated worktree. The result still needs a fresh review and verification before the target branch changes.

Automatic resolution is limited to safely reproducible text conflicts. Named AGY tasks can use a confined file-only turn; on Linux, other tasks can use the owning session’s model to propose replacement text for pinned conflict fragments, without command execution. A separate review checks the resulting diff. Binary conflicts, unavailable permissions, snapshot changes and unsuccessful reviews leave the target untouched. The original worktree is kept, and the private resolution checkout may also remain available for inspection.

Review can use model quota: the session’s supported model reviews the tasks, recorded evidence and patches as a batch, without launching another local agent for each item. The host checks the checkout, patch and conflict status; it does not execute project build/test scripts. Items with insufficient evidence are left for you. **Automatic smart merge** collects newly completed eligible work only; enabling it does not process the backlog.

**Keeping the checkout:** Cleanup after a successful merge is a separate setting. Both options are off by default. Even with cleanup enabled, extra edits or an unverified manual merge mark keep the checkout intact. Task history and receipts are kept. Age-based cleanup is a separate policy.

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
