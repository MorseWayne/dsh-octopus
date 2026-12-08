# Team Task Routing (`dsh-team-router`)

> Configure task routing, smart model selection, and local CLI agents below, or open **Settings → Team task routing** for the full-page view with three tabs: **Model routing (DSH subagents)**, **Local agents**, and **Model capability atlas**.

**Route every deliverable to the right model — or the right local CLI agent.**  
`dsh-team-router` brings unified **task-category model routing** and **native local CLI agent orchestration** to DeepSeek Harness (DSH): automatically pick specialist models for DSH subagents and Agent Teams, and bring locally installed **Codex CLI** and **Antigravity (AGY)** into the same evidence-backed routing, live monitoring, and safe Git worktree workflow.

---

## v3.1.0: Worktree env prep, annotated diffs, queue/steer, quota-aware routing & handoff

Turn your signed-in local Codex and AGY CLIs into observable, continuable, branch-isolated teammates inside DSH:

- **Live CLI Discovery, Quota Awareness & Smart Selection**: Automatically detects local `codex` and `agy` binaries, sign-in state, live models/efforts, and current subscription quota / rate limits (`codex` rate limits + credits; `agy -p /usage`), with automatic `AGY_CLI_DISABLE_AUTO_UPDATE=true` protection. Auto-routing deprioritizes tight or exhausted quota automatically while always honoring explicit user requests.
- **End-to-End Real-Time SSE Observability & Long-Run Readability**:
  - Native chat tool cards, dedicated **Local Agents** Session Panel tracker (with unread completion badges and an optional subtle completion chime toggle), and a dedicated **right-sidebar SSE session view**;
  - Settled runs of 2+ intermediate thinking/tool steps automatically fold into a compact expandable summary row, with a changed-files summary card at the bottom of settled worktree runs.
- **Queue, Mid-Run Steer, Model Switching & Cross-Agent Handoff**:
  - Queue follow-ups while a turn is running (`Enter`, auto-pauses on failure) or **Steer now** (`Ctrl/Cmd+Enter`) to stop and redirect immediately;
  - Switch model & reasoning effort per follow-up turn, or click **Hand off** to transfer a summary (and optionally the active worktree branch) to another local agent.
- **Plugin-managed runs & turn controls**: Pass `run_in_background: true` to return `{ status: "background", runId, turn }` without creating a DSH Background Job (no duplicate entries; normal DSH jobs stay unchanged). Re-read retained turns with `local_agent_result({ run_id, turn, offset? })`, or stop a specific turn with `local_agent_cancel({ run_id, turn })`.
- **Isolated Git Worktree Environment Prep + Annotated Diff / Merge Loop**: Automatically copies gitignored files from `.worktreeinclude` (e.g. `.env`), symlinks configured shared ignored directories, and optionally runs a setup command. Click any diff line to add inline review notes and batch-send them back in one pass; merge with **Merge** or **Squash** and a custom commit message, or click **Let agent resolve conflicts** on conflict rollback.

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
