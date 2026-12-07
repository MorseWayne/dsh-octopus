# Team Task Routing (`dsh-team-router`)

> Configure task routing, smart model selection, and local CLI agents below, or open **Settings → Team task routing** for the full-page view with three tabs: **Model routing (DSH subagents)**, **Local agents**, and **Model capability atlas**.

**Route every deliverable to the right model — or the right local CLI agent.**  
`dsh-team-router` brings unified **task-category model routing** and **native local CLI agent orchestration** to DeepSeek Harness (DSH): automatically pick specialist models for DSH subagents and Agent Teams, and bring locally installed **Codex CLI** and **Antigravity (AGY)** into the same evidence-backed routing, live monitoring, and safe Git worktree workflow.

---

## v3.0.0: Local CLI agents and per-turn results

Turn your signed-in local Codex and AGY CLIs into observable, continuable, branch-isolated teammates inside DSH:

- **Live CLI Discovery & Unified Smart Selection**: Automatically detects local `codex` and `agy` binaries, sign-in status, and live models/efforts. Choose between **DSH subagents first** (default) or **Local CLI agents first**; automatically reuses your quality/cost/speed preference and optional API reviewer from Model routing, with incremental per-agent or per-category exception rules.
- **End-to-End Real-Time SSE Observability**:
  - Native chat tool cards showing selected CLI, model, policy, reviewer badge, and live status;
  - Dedicated **Local Agents** section in the chat Session Panel with live progress counts and one-click Stop;
  - Dedicated **right-sidebar session view** powered by Server-Sent Events (SSE) streaming live thinking blocks, tool commands/outputs, Markdown replies, duration, and token usage.
- **Plugin-managed runs & turn controls**: Pass `run_in_background: true` to return `{ status: "background", runId, turn }` without creating a DSH Background Job (no duplicate entries; normal DSH jobs stay unchanged). A best-effort in-process completion notice is sent once to the main session (configurable via optional top-level `localAgentExecution.wakeOnResult`, default `true`; `false` queues in inbox without waking; per-session concurrency defaults to `maxConcurrentPerSession: 10`). Re-read retained turns with `local_agent_result({ run_id, turn, offset? })` (long outputs paginate at ~12 Ki UTF-16 units per page via `nextOffset`), or stop a specific turn with `local_agent_cancel({ run_id, turn })`.
- **Multi-Turn Follow-Ups & Thread Resume**: Built on `codex exec resume` and `agy --resume`. Send follow-up prompts directly from the right-sidebar input box (manual UI follow-ups do not wake the main session), or let the lead agent continue a thread with `local_agent_delegate({ resume_run_id })`.
- **Restart Persistence**: Bounded run snapshots and transcript previews are atomically persisted to disk so history survives DSH restarts, while any interrupted live runs cleanly settle as stopped. Persisted results can be re-read via `local_agent_result` (up to 32 finished turns per run; a target of 40 runs globally, without evicting active work; previously finished runs remain viewable).
- **Isolated Git Worktree Editing + Diff / Merge Loop**: Local agents are read-only by default. Pass `worktree: true` to spin up an isolated `team-router/<runId>` branch and working tree without touching your main checkout. Review tracked and untracked changes in a colorized **Unified Diff** viewer right in the sidebar, then **Merge to main branch** (with automatic `git merge --abort` conflict protection) or **Discard changes** with two-step confirmation.

---

## Core Capabilities

### 1. Evidence-Backed Smart Selection & Optional API Reviewer
- Curate a per-channel candidate pool; **saving candidates automatically syncs DSH subagent model grants** without extra trips to system settings.
- Ranks eligible candidates by intersecting your pool, live session grants, catalog capabilities, task constraints, and public benchmark/spec evidence. Browse offline specs anytime in the **Model capability atlas** (zero model calls, zero charges, zero grant edits).
- Optionally attach an independent API reviewer to approve, re-select within eligible candidates, or decline before dispatch.

### 2. 13 Built-In Specialist Categories + Up to 8 Custom Categories
- Covers Product & Engineering, Quality & Delivery, Analysis & Communication, and General fallback, with one-click **All 13 / Compact 7** switching.
- Add up to 8 custom categories or start from 4 built-in templates (Evidence check, Defensive security audit, Data & model evaluation, Behavior-preserving migration).
- Three delegation modes (**Passive**, **Specialist-first**, **Orchestrator**), optional strict validation, and automatic same-model grouping.

### 3. Reliable Dispatch Receipts & Agent Teams Coordination
- Structured receipts (`accepted`, `not_started`, `unconfirmed`, `accepted_with_error`) prevent blind duplicate dispatches.
- Integrates with Agent Teams board `taskId` ownership, dependency readiness, and overlapping write-scope warnings.

---

## Safe Defaults & Compatibility

- **Zero surprises out of the box**: Inherits the primary model with Passive guidance and Smart routing off by default. Local agents default to **DSH subagents first** and **read-only mode (`allowWrite: false`)** unless write access or an isolated Git worktree is explicitly requested.
- **Clear boundaries**: Agent Teams board tasks (`taskId`) and conversation forks always stay on native DSH subagents. Explicit user requests naming Codex, AGY, or a specific model always take precedence.
- **Compatibility**: Built for DSH `0.2.3-alpha.4` (Node.js 24+). Existing V3 configurations upgrade seamlessly without migration.
