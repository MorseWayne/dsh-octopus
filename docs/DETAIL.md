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

**Smart merge in the owning chat.** Click Smart merge in the dock or sidebar to queue this session’s pending worktrees. The existing automatic switch queues newly completed tasks with observed changes. The Host stores the queue with the run and wakes the root chat when idle. Reopening the session resumes pending reviews. Click Smart merge again to wake an unfinished review. A manual click takes over the current batch if automatic merge has been turned off.

The root uses `local_agent_worktree` with `pending` and `inspect` to read the request, locate the worktree and pin the source and local main. It reviews with its usual tools. It can confirm that main covers the task and keep the checkout, retain uncertain work with a reason, or send a specific finding back to the original agent in its worktree. The repair budget defaults to two rounds and accepts zero through three.

For integration the root selects compatible snapshots from one repository. The Host composes one candidate and runs Git checks and its available npm `typecheck`, `build` and `test` scripts in a detached checkout. A failed or unverified command blocks publication. A successful candidate advances local main by compare-and-swap. Checkout synchronization preserves local edits and journals publication for restart recovery. Only Git-verified worktrees qualify for the existing cleanup setting. History distinguishes a published commit from a coverage assessment.

Validation uses the existing offline Linux Bubblewrap runner. Commands share a candidate checkout and can read the target repository’s installed dependencies. The defaults are 600 seconds per script and 3,600 seconds per verification attempt, shared with baseline comparisons. To run the same checks locally, use `node --experimental-strip-types scripts/check-final-code.mjs /path/to/source-snapshot /path/to/target-repository`.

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
