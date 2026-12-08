# Team Task Routing (`dsh-team-router`)

> Configure task routing, Smart selection, and local CLI agents below, or open **Settings → Team task routing** for the full-page view with **Model routing (DSH subagents)**, **Local agents**, and **Model capability atlas**.

`dsh-team-router` gives DeepSeek Harness (DSH) one workflow for deliverable routing, native subagents, Agent Teams, and local **Codex CLI / Antigravity (AGY)**. v3.3.0 focuses on the three boundaries that make delegation fragile in practice: a dirty checkout, a second host capability configuration, and a text-only CLI protocol.

## v3.3.0 release spotlight

### 1. Dirty-workspace isolated Git worktrees

Delegation normally starts before a commit. The main checkout can contain staged and unstaged changes, untracked files, deletions, mode changes, symlinks, binaries, or unusual paths. A normal worktree branches from `HEAD`, so the agent misses the real scene and its result is difficult to merge back into a checkout that is still in progress.

When v3.3.0 creates `team-router/<runId>`, it uses read-only Git queries with `--no-optional-locks` to synchronize the current workspace into an internal `baselineCommit` on the isolated branch, without changing the main repository's `.git/index`. The snapshot covers tracked staged/unstaged changes, additions and deletions, executable permissions, symlinks, binary files, Unicode/space paths, force-added ignored files, file↔directory transitions, and non-ignored untracked files. Submodules, embedded `.git` repositories, and files beyond the 256 MiB total copy budget are skipped with UI warnings; the sidebar shows **`{count} uncommitted files synced`**. Only after the baseline is recorded does the manager link `sharedDirs`, copy `.worktreeinclude`, and run `setupCommand`.

The baseline changes the review and merge contract:

- **Pure agent-only Diff**: the UI compares against `baselineCommit` and parses NUL-safe `-z` paths, so pre-existing user edits never inflate the agent's file list or patch.
- **Dirty-main merge**: a binary-capable `baselineCommit..agentHead` delta is generated and checked with `git apply --check --binary`. If the main checkout is still dirty, only the agent delta is written back; the main index and the user's other work remain untouched.
- **Main moved on safely**: if the main checkout was committed or stashed meanwhile, the delta applies and commits onto the current `HEAD`. Stashed files are not resurrected, and previously untracked files do not become false `add/add` conflicts. A concurrent conflict stops the merge before applying the delta and preserves the isolated worktree.

The worktree therefore separates the user's baseline from the agent's contribution. Review, annotations, and merge operate on the contribution only, even when delegation begins in the middle of an untidy working session.

### 2. Per-run DSH host-capability bridge

Local agents do not need a second configuration for DSH skills, read-only Mnemon memory, web/image readers, or external MCP servers. Each turn starts a temporary MCP gateway on `127.0.0.1` with a random port and a 32-byte Bearer token (256-bit). Codex connects through the automatic Stdio MCP proxy; AGY uses HTTP MCP when advertised and the same Stdio fallback otherwise. The server, active calls, and token are disposed when the turn ends.

The settings UI keeps two universal built-in presets: **DSH Skills** and **Built-in Web/Image Readers**. Everything else is discovered from the live DSH runtime and grouped by its real source:

- **DSH Built-in Extensions**;
- **each installed DSH plugin**, using that plugin's own `locale/{zh,en}.json` and `package.json` title/description—for example `dsh-mnemon`, `dsh-timeline`, Feishu, or Notion;
- **each connected MCP server**, grouped by its actual server name.

Groups can be added or removed in one click, then expanded for per-tool selection. Recursive delegation, duplicate local file/terminal tools, and Mnemon mutation or memory-write tools are filtered out. `allowWhitelistInReadOnly` independently controls extra whitelisted extension tools in read-only `scout` / `code-review` runs. If schemas exceed the eager budget, `dsh_discover_tools` / `dsh_call_tool` expose them on demand instead of inflating every turn.

### 3. Native structured Codex/AGY engines + Codex Fast 2x

- **Codex `app-server` JSON-RPC 2.0**: routing policy is delivered through `developerInstructions`, not mixed into the user's first prompt. It supports `thread/resume`, live `turn/steer`, `turn/interrupt`, and an explicit `read-only` or `workspace-write` sandbox for each turn. The global `codex.fastMode` setting and per-call `fast: true/false` override control Codex Fast; the `service_tier: "priority"` setting is sent to app-server as `serviceTier: "priority"`, the Fast 2x priority tier for supported models.
- **AGY `agy acp`**: system rules use `_meta.antigravity.systemPrompt.append` when available; `session/resume` / `session/load` provide native multi-turn recovery; `session/request_permission` evaluates paths, commands, MCP origin, and write policy per request. Read-only `scout` / `code-review` runs can approve permitted bridge MCP calls while rejecting out-of-scope writes and dangerous commands, with a history fallback when direct resume is unavailable.

Both engines share DSH routing, the per-run bridge, and live observability, but keep system delivery, continuation, steering, cancellation, sandboxing, and permissions in their native structured protocols. That makes CLI upgrades and capability failures easier to inspect than a text wrapper with hidden state.

## Local-agent observability and collaboration

- Detect Codex / AGY paths, versions, sign-in state, live models/efforts, and quota/rate limits; automatic selection avoids tight or exhausted channels.
- `local_agent_delegate` runs in the background by default, immediately returns `runId` and `turn`, and does not create duplicate DSH Background Jobs. Read retained results with `local_agent_result`; stop one turn with `local_agent_cancel`.
- The right sidebar streams phases, reasoning, commands, input/output, Markdown, duration, and token usage over SSE. Intermediate steps fold automatically; completion unread badges and an optional chime keep long work visible.
- Queue a follow-up or steer immediately, switch model/effort on resume, hand off to another local agent, and annotate Diff lines for a single revision pass.
- Run snapshots are atomically persisted. DSH restarts restore history and settle in-flight work as `killed` rather than leaving zombie state.

## DSH Smart selection and 13+8 categories

- Fixed rules remain the default. Smart selection (`routing.smart.mode: best-effort`) only serves new `smart_subagent` delegations and never changes the lead model or takes over existing continuations.
- Candidates are curated by DSH provider and model ID, then intersected with live grants, catalog efforts, task constraints, and evidence. The Model capability atlas is browsable offline; an independent API reviewer is optional. Decline, timeout, invalid output, or reviewer unavailability means no dispatch—never a silent channel or effort fallback.
- Saving candidates syncs DSH subagent grants; unchecking does not revoke existing system grants. Existing `routing.reviewed.mode: required` configurations are not auto-migrated and remain mutually exclusive with `smart`.
- Thirteen built-in categories span Product & Engineering, Quality & Delivery, Analysis & Communication, and General & Fallback, with **All 13 / Compact 7** presets. Add up to 8 custom categories and start from Evidence Check, Defensive Security Audit, Data & Model Evaluation, or Behavior-Preserving Migration templates.
- Passive, Specialist-first, and Orchestrator modes tune fixed-rule delegation; strict validation, structured receipts, and Agent Teams `taskId` coordination reduce drift and duplicate dispatch.

## Safe defaults and compatibility

- The plugin starts with primary-model inheritance, Passive guidance, and Smart selection off. Local agents default to DSH subagents first and read-only (`allowWrite: false`); opt into a Worktree or workspace-write policy when edits are intentional.
- Agent Teams board tasks (`taskId`) and conversation forks stay on native DSH subagents. Explicit requests naming Codex, AGY, or a specific model take precedence.
- Target host: DSH **`0.2.3-alpha.4`** on Node.js 24+. Existing V3 configuration upgrades without migration; legacy V1/V2 configuration is not migrated.
