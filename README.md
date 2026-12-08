<div align="center">

<img src="docs/images/hero-banner.en.svg" alt="dsh-team-router — Route every task to the right model or local CLI agent" width="100%" />

<p>
  <strong>English</strong> · <a href="README.zh.md">简体中文</a>
</p>

<p>
  <a href="https://www.npmjs.com/package/dsh-team-router"><img src="https://img.shields.io/badge/version-3.2.0-547DAE?style=flat-square" alt="Version 3.2.0" /></a>
  <img src="https://img.shields.io/badge/DSH-0.2.3--alpha.4-3B8276?style=flat-square" alt="DSH Compatibility" />
  <img src="https://img.shields.io/badge/Node.js-%3E%3D24-6E9B90?style=flat-square" alt="Node.js >=24" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-7889B6?style=flat-square" alt="MIT License" /></a>
</p>

<p>
  <strong>Unified task-category routing for DeepSeek Harness (DSH) native subagents, Agent Teams, and local CLI agents (Codex / AGY).</strong><br />
  Use a visual specialist for UI work, a deep reasoner for tricky bugs, and delegate heavy tasks to local Codex / AGY with live SSE streaming, multi-turn follow-ups, and Git worktree Diff/Merge—all inside one session.
</p>

<p>
  <a href="#-why-dsh-team-router">Why Use It</a> ·
  <a href="#local-cli-agents">Local Agents</a> ·
  <a href="#fixed-rules-smart-selection-and-legacy-required-review">Smart Selection</a> ·
  <a href="#-quick-start-in-3-steps">Quick Start</a> ·
  <a href="#-how-it-works">How It Works</a> ·
  <a href="#-task-taxonomy-13-built-in-categories--custom-extensions">Categories</a> ·
  <a href="#-development--references">Development</a>
</p>

</div>

---

## 💡 Why `dsh-team-router`?

Different model providers and local CLI subscriptions shine at different jobs, yet manually switching sessions, copy-pasting terminal output, or juggling subagent allowlists breaks your flow. `dsh-team-router` turns **"which model or local agent should handle this task?"** into a clean, observable, and reversible workflow:

| Before | With `dsh-team-router` |
|---|---|
| One model does everything—UI polish, debugging, docs, and architecture | **Route by deliverable**: each task automatically matches its specialist model or local agent |
| Using local Codex / AGY subscriptions means jumping to another terminal, copy-pasting results, and worrying about dirtying your main branch | **Native inside DSH**: auto-discovery, live SSE thinking & tool logs, right-sidebar follow-ups, and **isolated Git worktree editing with Unified Diff & one-click Merge** |
| Switching subagent models requires manual allowlist updates in system settings | **Save-to-grant**: saving candidates in the plugin automatically syncs DSH subagent grants |
| Too many categories bloat prompts and confuse the lead model | **Same-model grouping** compacts prompts automatically, with optional **strict validation** to block drift |
| Fixed categories do not fit domain-specific workflows | **Up to 8 custom categories**, plus 4 built-in scenario templates ready in one click |

### ✨ Highlights

- **🆕 Native Local CLI Agent Orchestration (Codex / AGY)**: Live CLI, model & **quota/rate-limit discovery** with automatic quota-aware routing; right-sidebar **SSE live viewer** with **automatic step folding**, **changed-files summary**, **queued follow-ups & mid-run steering**, **per-turn model/effort switching**, **one-click cross-agent handoff**, and **background unread/chime alerts**; **`worktree: true` isolated Git worktrees** with automatic `.worktreeinclude` / shared-directory setup, **line-anchored Diff annotations**, **Merge/Squash** commits, and one-click agent conflict resolution.
- **Evidence-Backed Smart Selection + Optional API Reviewer**: Maintain a per-channel candidate pool ranked by public benchmarks, documented capabilities, and task constraints; browse specs offline in the **Model capability atlas**; optionally attach an independent API reviewer.
- **13 Built-In Categories + Up to 8 Custom Categories**: Four work groups (Product & Engineering, Quality & Delivery, Analysis & Communication, General & Fallback), one-click **All 13 / Compact 7** toggle, and 4 starter templates.
- **3 Delegation Modes + Strict Validation + Structured Receipts**: Switch effortlessly between **Passive**, **Specialist-first**, and **Orchestrator**; structured dispatch receipts and Agent Teams `taskId` coordination prevent duplicate dispatches.
- **Safe Defaults Out of the Box**: Starts with primary-model inheritance, Passive mode, and Smart routing off. Local agents default to **DSH subagents first** and **read-only mode** so nothing mutates your workspace without explicit intent.

---

<a id="local-cli-agents"></a>

## Local CLI agents: Codex and AGY

Many developers already subscribe to local **Codex CLI** or **Antigravity (`agy`)**. Starting in **v2.4.0**, `dsh-team-router` brings them into DSH as first-class teammates—sharing your routing preferences, streaming live progress into the UI, supporting multi-turn follow-ups, and isolating code edits in Git worktrees so you always review the diff before merging.

### 1. Zero-Config Discovery, Quota Awareness & Unified Smart Selection
- **Live probing & quota tracking**: Open the **Local agents** tab in Settings (or invoke `local_agent_status`) to automatically detect local `codex` and `agy` binaries, versions, sign-in state, live models/efforts, and current **subscription quota / rate limits** (`codex` rate limits + credits balance; `agy -p /usage`), with automatic `AGY_CLI_DISABLE_AUTO_UPDATE=true` stability protection. When auto-selecting across multiple ready local agents, tight or exhausted quota is automatically deprioritized while explicit user requests are always honored.
- **Two channel priorities**:
  - **`dsh-first` (default)**: Unnamed delegations stay on DSH subagents; local Codex / AGY runs only when explicitly named in chat.
  - **`local-first`**: Unnamed new delegations automatically prefer ready local Codex / AGY (ideal for read-only reviews, debugging investigations, and scouting). Direct workspace edits stay on DSH while read-only mode is active unless `worktree: true` is used.
- **Shared preferences & incremental exceptions**: Automatically reuses your quality/cost/speed preference and optional API reviewer from **Model routing**. Need a fixed model for a specific agent or category? Add an incremental exception rule:
  > Precedence: **one-time chat request > category exception > agent-wide exception > automatic capability ranking**

### 2. Full-Pipeline Live SSE Observability
Every `local_agent_delegate` run is visible across DSH Web in real time:
- **Native chat tool cards**: Display the chosen CLI, model & reasoning effort, category, read-only/worktree policy, reviewer badge, and live phase—with a one-click **Watch live ↗ / Open session ↗** button.
- **Session Panel "Local Agents" section**: Tracks running and recent runs for the current session with progress counts, `wt` worktree tags, **unread completion badges** (plus an optional subtle completion chime toggle), and a one-click **Stop** button (Unix process-group termination that cleanly stops descendant processes).
- **Right-sidebar live session view (SSE)**: Powered by `GET /api/team-router/local-agents/runs/stream` using **Server-Sent Events** (with automatic reconnect backoff and snapshot fallback), streaming collapsible thinking blocks, tool commands (`CMD`), inputs/outputs (`IN` / `OUT`), Markdown responses, duration, and token totals. Settled runs of 2+ intermediate steps automatically fold into a compact summary row, with a changed-files summary strip at the end of worktree runs.
- **Plugin-managed background runs (default)**: `local_agent_delegate` runs in the background by default and returns `{ status: "background", runId, turn }` immediately without creating a DSH Background Job (explicit `run_in_background: false` waits synchronously and auto-detaches to background after 90s to avoid MCP timeouts). When a turn finishes—or goes silent past the stall threshold (3 min model wait / 5 min quiet tool)—the main session receives a non-destructive notice; use `local_agent_result({ run_id, turn, offset? })` to re-read retained turn results (long results paginate at up to ~12 Ki UTF-16 units per page via `nextOffset`), or `local_agent_cancel({ run_id, turn })` to stop a specific turn without accidentally killing a newer round.

### 3. Multi-Turn Follow-Ups, Queue & Steer, Cross-Agent Handoff & Persistence
- **Multi-turn resume with model switching**: Native support for `codex exec resume <threadId>` and `agy --resume <conversation_id>`, with per-turn model & reasoning effort selectors in the right sidebar (`Enter` to send, `Shift+Enter` for newline; manual follow-ups do not wake the main session), or programmatic resume via `local_agent_delegate({ resume_run_id: "<runId>", prompt: "..." })`.
- **Queue follow-ups & mid-run steering**: While an agent is running, type the next instruction to **Queue** it (`Enter`, auto-drains on completion and auto-pauses on failure) or **Steer now** (`Ctrl/Cmd+Enter`) to stop the current turn and redirect immediately.
- **One-click cross-agent handoff**: Hand off any settled run to another local agent (e.g. AGY investigation → Codex implementation) with an automatic findings summary and optional transfer of the active isolated worktree.
- **Survives DSH restarts**: Bounded run snapshots and transcript previews are atomically written via temp-file rename to `~/.dsh/storages/team-router/local-agent-runs.json`. After a DSH restart, historical sessions reload automatically and any interrupted live runs settle safely as `killed` (`Interrupted by DSH restart`). Historical turn results can be re-read via `local_agent_result` once persisted to disk (the result store retains up to the latest 32 finished turns per run and targets 40 runs globally, never evicting active work; previously finished legacy runs remain viewable).

### 4. Isolated Git Worktree Editing + Annotated Diff / Merge Loop
Local agents run **read-only by default (`allowWrite: false`)** (or configure three-tier **File write policy**: `read-only`, `worktree`, or `workspace-write`). When Codex or AGY runs in an isolated worktree:
1. **Isolated branch & automatic environment prep**: Creates a dedicated `team-router/<runId>` branch and worktree, automatically copies gitignored local files listed in `.worktreeinclude` (such as `.env`), symlinks configured **shared ignored directories** (e.g. `node_modules`, `.cache`), and optionally runs a configured **worktree setup command**—while keeping all ignored/linked items out of diffs and commits.
2. **Line-anchored Diff annotations**: Click **View Diff** to inspect tracked and untracked changes with line numbers and per-file filtering. Click any diff line to leave inline review notes, then click **Send N notes to agent** to batch all file/line/code notes into a single revision follow-up.
3. **Merge / Squash, conflict protection & Discard**:
   - **Merge to main branch**: Choose **Merge commit** or **Squash commit** with an optional custom commit message. If a conflict occurs, the main working tree is rolled back cleanly (`git merge --abort` / `git reset --merge`), the isolated branch is preserved, and a one-click **Let agent resolve conflicts** button lets the agent resolve conflicts inside the worktree.
   - **Discard changes**: Cleanly unlinks shared symlinks and removes the isolated branch and temporary worktree directory.

### Tool & Configuration Reference

| Tool | Key Arguments | Purpose |
|---|---|---|
| `local_agent_delegate` | `prompt`, `agent?` (`codex`\|`agy`), `category`, `model?`, `effort?`, `run_in_background?`, `worktree?`, `resume_run_id?`, `cwd?`, `description` | Delegate a task to a local CLI agent (or continue via `resume_run_id`); runs in the background by default and returns `{ status: "background", runId, turn }` without using DSH jobs |
| `local_agent_result` | `run_id`, `turn`, `offset?` | Re-read a persisted local agent turn result (supports optional `offset` pagination, up to ~12 Ki UTF-16 units per page; pass returned `nextOffset` as `offset` to continue) |
| `local_agent_cancel` | `run_id`, `turn` | Stop a specific running local agent turn without accidentally cancelling another turn |
| `local_agent_status` | `refresh?` (`boolean`) | Probe and return local Codex / AGY paths, sign-in status, live models, and active settings |

> **Optional top-level execution settings (`localAgentExecution`)**: Alongside `routing`, the plugin accepts optional top-level `localAgentExecution.maxConcurrentPerSession` (default `10`) and `localAgentExecution.wakeOnResult` (default `true`; set to `false` to enqueue completion notices into the main session's inbox without proactively waking it). On a persistence failure, the result stays readable in the current process with a warning; it may not survive a restart.

<details>
<summary><strong>V3 Config Example: <code>routing.localAgents</code> (click to expand)</strong></summary>

```json
{
  "localAgents": {
    "priority": "local-first",
    "agents": {
      "codex": { "enabled": true },
      "agy": { "enabled": true }
    },
    "exceptions": [
      { "agent": "codex", "scope": "code-review", "model": "gpt-5.4", "effort": "high" }
    ],
    "allowWrite": false,
    "timeoutSeconds": 600
  }
}
```

</details>

> [!NOTE]
> **Local Agent Boundaries**
> - **Agent Teams board tasks (`taskId`) and conversation forks (`subagent_fork`) always stay on native DSH subagents.**
> - Local agents automatically pause while legacy strict required review (`routing.reviewed.mode: required`) is active in Model routing.
> - Explicit user requests naming Codex, AGY, DSH subagents, or a specific model always take top priority.

---

## Fixed Rules, Smart Selection, and Legacy Required Review

**Fixed rules remain the default.** Switch between **Fixed rules** and **Smart selection** under **Model routing (DSH subagents)** and save your draft. Smart selection (`routing.smart.mode: best-effort`) only picks models for new delegations initiated through `smart_subagent`—it never switches the lead model, never hijacks other delegation entry points, and does not affect existing subagent `send_message` continuations. Your fixed bindings and candidate settings are preserved when switching back. Fixed-rule **strict validation** only checks whether native `subagent` calls match your active bindings; it is not a toggle for Smart selection or the API reviewer.

### Configuring Smart Selection

1. **Curate your candidate pool** by **DSH provider and model ID**. Identical model names from different providers stay distinct. Newly added models automatically expose all eligible live reasoning efforts declared by the catalog; legacy pinned efforts remain intact unless explicitly switched to all efforts. Enabling Smart selection with no selected models starts as an **explicit empty pool**—it never silently falls back to a built-in list or the full catalog.
2. **API reviewer is optional.** Without a reviewer, local capability ranking nominates the top eligible candidate directly with zero extra calls. To enable independent review, select a separate API route from the catalog and accept the data/cost disclosure. Once configured, at most one review call runs when eligible candidates exist; the reviewer may approve, pick another eligible candidate, or decline. If it declines, times out, returns invalid output, or is unavailable, **no dispatch occurs**—the plugin never bypasses review or silently switches channels/efforts.
3. **Saving candidates grants subagent access.** Checking and saving a candidate automatically grants that `(provider, model)` pair to DSH subagents in the active profile. Unchecking removes it from the pool without revoking existing system grants. Changing preferences or the reviewer alone does not grant candidates. Open sessions pick up updated grants on their next selection.

Candidates must satisfy the intersection of your selected pool, live session grants, live catalog capabilities/efforts, task requirements, and the [evidence rules](docs/model-evidence.zh-CN.md). When comparable public benchmarks exist, candidates are ranked by benchmark fit; when measurements are absent, explicitly mapped product specs and task fit provide qualitative evidence without fabricating scores. The **Preview** action runs locally on your draft without calling any model or incurring charges, and does not prove live session authorization. If no eligible candidate exists, dispatch stops cleanly without calling a reviewer or falling back to another entry point.

**Runtime boundaries:** Managed dispatch requires a verified native DSH `0.2.3-alpha.4` execution chain. Normal root sessions require an admitted, unshadowed native model-selecting `subagent` tool; Team Leads use the plugin's managed Team dispatch path. Both require verified `NativeToolRegistry` and `spawn` backends—tool-environment-wrapped registries are not supported in this version. Mixed ACP profiles or busy sibling sessions do not block saving Smart selection, though saving does not guarantee every root session has the required tools; internal subagents spawned inside external bridges are not governed by this pool. When submission status is unconfirmed, inspect existing subagents first rather than blindly replaying.

**One-shot override (`requestedTarget`)**: Users can request a specific `(provider, model, reasoningEffort)` for a single `smart_subagent` call. It applies only to that invocation, must already belong to the task's eligible set, requires host confirmation, and still passes through the configured reviewer if present—without altering your saved pool or fixed rules.

### Legacy Required Review

Existing `routing.reviewed.mode: required` configurations continue to run on `reviewed_subagent` and are **never auto-migrated**. This legacy mode enforces profile-wide host bypass guards checking the primary model, reviewer, full provider set, and idle root sessions. Switching away warns you before saving and does not carry over legacy reviewer consent. `smart` and `reviewed` are mutually exclusive.

**Raw V3 config snippet** (inside `routing`, starting with an empty pool and no reviewer):

```json
{"smart":{"mode":"best-effort"},"candidatePool":[]}
```

To return to Fixed rules manually, remove `smart` (or `reviewed`) while keeping your category bindings. See [ARCHITECTURE.md](docs/ARCHITECTURE.md) for full details.

---

## 🚀 Quick Start in 3 Steps

### Step 1: Install or Upgrade the Plugin

**DSH Web (Recommended)**
1. Go to **Plugins → Add plugin**, enter `dsh-team-router@3.2.0`, then install and enable it.
2. If DSH requests a restart, restart it and refresh the browser tab.

**CLI Install** (replace `web` if you use another profile):

```bash
dsh plugin --profile web add dsh-team-router@3.2.0
```

> Open **Plugins → Team task routing → Configure** or **Settings → Team task routing**. Three tabs appear at the top: **Model routing (DSH subagents)**, **Local agents**, and **Model capability atlas**.

### Step 2: Choose Routing Mode & Local Agent Channel

1. **Model routing**: Keep **Fixed rules** for explicit category-to-model bindings, or switch to **Smart selection** and pick candidates (API reviewer optional). Test your draft anytime with **Preview**.
2. **Local agents**: Switch to the **Local agents** tab to verify auto-detected Codex / AGY status and live models. Choose **DSH subagents first** or **Local CLI agents first**, add optional model exception rules, and keep read-only mode on (using `worktree: true` on demand for safe code edits).
3. **Save**: Confirm and save your draft.

> If legacy candidates are missing DSH grants, click **Sync model grants** directly in Settings. If a provider is not yet connected, connect the provider first.

### Step 3: Collaborate Naturally in Any Session

- Fixed rules run via native model-selecting `subagent` (or Team fallback); Smart selection runs via `smart_subagent`; local CLI tasks run via `local_agent_delegate`—click any tool card or Session Panel item to stream live output, follow up, or review and merge a Worktree diff in the right sidebar.

> [!IMPORTANT]
> **Compatibility & Upgrade Notes**
> - **Breaking change in 3.0.0:** New local background runs return `runId` and `turn`, not `jobId`. Replace `job_output(jobId)` and `job_kill(jobId)` for those runs with `local_agent_result({ run_id: runId, turn })` and `local_agent_cancel({ run_id: runId, turn })`. Existing V3 routing settings need no migration. Ordinary DSH jobs and historical job records are unchanged.
> - **Smooth upgrade from 2.3.x → 2.4.0**: Existing V3 `routing` configs require zero migration. When `localAgents` is omitted, safe defaults apply automatically (`dsh-first`, Codex & AGY discovery enabled, read-only, 600s timeout).
> - **Host target**: Built for DSH **`0.2.3-alpha.4`** on **Node.js 24+** (using host-shared React 19 in Web). Legacy V1/V2 configurations are no longer migrated.

> [!NOTE]
> **Scope**: `dsh-team-router` coordinates DSH native subagents, Agent Teams, and managed local Codex / AGY executions invoked through `local_agent_delegate`. It does not intercept external IDEs (such as Cursor) or internal delegation loops inside third-party bridges.

---

## 🔀 How It Works

The plugin follows a simple rule: **give the lead clear deliverable-based guidance without silently overriding tool calls**, driven by a single immutable active registry:

<p align="center">
  <img src="docs/images/routing-flow.en.svg" alt="dsh-team-router routing workflow" width="100%" />
</p>

- **Direct in DSH Web**: Official presets ship with native model-selecting `subagent` enabled, so cross-provider routing works without turning on Agent Teams. Mixed work defaults to one best-fit specialist end to end and splits only when interfaces are clean and independently verifiable.
- **Weigh delegation before spawning**: If the answer is right in front of the lead, handle it directly. Delegate only when specialist capability, independent review, or parallel verifiable work beats handoff overhead.
- **Reuse existing owners on follow-ups**: Continue DSH subagents with `send_message` and local agents via `resume_run_id` or the right-sidebar follow-up box rather than spawning redundant workers.
- **Clean phase handoffs**: When an investigation phase accumulates huge logs but conclusions and acceptance criteria are clear, hand a concise brief to a fresh implementer instead of forking noisy history—only after verifying no in-flight edits remain.
- **Concise handoffs**: Report conclusions, key evidence, and open gaps first; report only deltas on follow-ups, never dropping failures, blockers, or side effects.
- **Same-model grouping & reminder deduplication**: Fixed-rule proactive reminders group categories sharing the exact `(provider, model, reasoningEffort)` tuple and refresh only when changed or every 6 user turns.
- **Optional strict validation (`strict: true`)**: Blocks native `subagent` calls that deviate from active fixed rules; exits cleanly if all categories are disabled.

### Reading Managed Dispatch Receipts

| Receipt | Next Step |
|---|---|
| `accepted` | Continue other independent work or end the turn to wait for completion. **Accepted does not mean verified.** |
| `not_started` | Inspect the reason (existing owner, unmet dependency, grant or selection refusal). Never bypass via another tool. |
| `unconfirmed` | Check existing subagents, messages, and workspace changes; keep status unknown instead of duplicating work. |
| `accepted_with_error` | Inspect the referenced execution rather than spawning a second worker blindly. |

When coordinating on an **Agent Teams board**, pass the board `taskId` (e.g. `task-3`) to the active managed tool and check ownership or execution attempts with `team_route_status({ taskId: "task-3" })` or `executionId`. Routing checks complement—but do not replace—workspace coordination or lead verification.

---

## 🧩 Task Taxonomy: 13 Built-In Categories + Custom Extensions

<p align="center">
  <img src="docs/images/categories-overview.en.svg" alt="13 built-in categories and 4 custom category templates" width="100%" />
</p>

> Uncustomized categories start collapsed in Settings to keep the interface clean.

### 1. Product & Engineering

| Category ID | Focus & Acceptance Criteria | Compact 7 |
|---|---|:---:|
| `visual-engineering` | Page layout, styling, animation, and verifiable visual/interactive quality | ✓ |
| `frontend-engineering` | Client components, state management, caching, routing, and rendering performance | |
| `backend-data` | Server APIs, persistence, transaction consistency, and data pipelines | |
| `deep` | Cross-module end-to-end engineering delivery that cannot be cleanly split | ✓ |

### 2. Quality & Delivery

| Category ID | Focus & Acceptance Criteria | Compact 7 |
|---|---|:---:|
| `debugging` | Reproduce failures, prove root cause with evidence, apply minimal fix & regression checks | |
| `code-review` | Read-only review of changes with `path:line` risks, severity, and concrete evidence | |
| `verification-automation` | Repeatable automated tests, CI, build, release, and rollback automation | |

### 3. Analysis & Communication

| Category ID | Focus & Acceptance Criteria | Compact 7 |
|---|---|:---:|
| `ultrabrain` | Hard architecture, algorithms, and multi-option trade-off reasoning | ✓ |
| `artistry` | Distinct creative directions and conceptual exploration | ✓ |
| `writing` | Reader-facing technical docs, guides, summaries, and structured prose | ✓ |
| `scout` | Read-only cross-file call chains, environment configs, log errors, and doc citations with blind spots noted | |

Read a single known file directly. Use `scout` only when broad unknowns make an independent evidence brief worthwhile; `scout` never edits files, runs mutating commands, or makes final architecture calls.

### 4. General & Fallback (On-Demand Only)

| Category ID | Focus & Acceptance Criteria | Compact 7 |
|---|---|:---:|
| `quick` | Small, well-defined, easy-to-verify edits or lookups | ✓ |
| `unspecified` | Last-resort fallback when nothing above fits | ✓ |

### ✨ Custom Categories (Up to 8)

Add up to 8 custom categories in Settings by writing plain-language **"when to pick"** and **"when to avoid"** notes. IDs lock as `custom-...` on first save while display names stay editable; new categories start passive so you can verify accuracy first. Four one-click templates ship built in:

- **`custom-evidence-check` — Evidence Check**: Cross-verify specific claims (e.g. API contracts) with supporting, contradicting, and unverified citations.
- **`custom-security-audit` — Defensive Security Audit**: Identify risk locations, impact boundaries, evidence, and mitigations.
- **`custom-data-eval` — Data & Model Evaluation**: Deliver experiment conclusions, confidence bounds, or evaluation metrics.
- **`custom-safe-migration` — Safe Behavior Migration**: Cross-module refactors verified by behavior invariants, compatibility windows, and rollback plans.

---

## 🎚️ Choosing a Delegation Mode

<p align="center">
  <img src="docs/images/delegation-modes.en.svg" alt="3 delegation modes: Passive, Specialist-first, Orchestrator" width="100%" />
</p>

- **Just trying it out** → Stay on **Passive (`passive`)** (default).
- **Daily engineering driver** → Choose **Specialist-first (`specialist-first`)**: delegate substantive specialist work, answer quick questions directly.
- **Large structured projects** → Choose **Orchestrator (`orchestrator`)**, optionally paired with **Strict validation (`strict`)**. The lead focuses on scoping, delegation, and verification without ever switching the lead's own model or enabling Teams automatically.

> These three modes tune fixed-rule delegation guidance—not Smart selection or the API reviewer. Explicit user requests to answer or edit directly always win.

---

## 🛠️ Development & References

### Local Commands

```bash
npm ci --ignore-scripts            # Install locked dependencies
npm run check                      # Typecheck + full test suite + client/server build
node scripts/test-ui-settings.mjs  # Optional: offline Chromium UI flow verification via local DSH Web
npm pack --ignore-scripts          # Build an installable tarball
```

### Three-Layer Architecture

Strict layering is enforced automatically by [layering.test.ts](test/layering.test.ts):

- `src/core` — Host-independent category taxonomy, V3 routing policy, active registry, model evidence, and pure local-agent selection/snapshot logic
- `src/adapter/dsh` — DSH runtime wiring, hooks, dynamic Team tools, local CLI discovery/executor/SSE tracker, disk persistence, and Git worktree manager
- `src/ui` — DSH Web client plugin: settings editor, model picker, grant diagnostics, Local Agents panel, chat tool cards, Session Panel activity section, and right-sidebar SSE session/diff viewer

### Related Docs

- [Chinese README (简体中文说明)](README.zh.md)
- [V3 Config Example](examples/router.patch.yml)
- [Architecture & Host Touchpoints](docs/ARCHITECTURE.md)
- [Upstream Extension Proposals for DSH](docs/UPSTREAM_PROPOSAL.md)
- [Implementation Plan](docs/IMPLEMENTATION_PLAN.md)
- [Implementation Status](docs/IMPLEMENTATION_STATUS.md)
- [MIT License](LICENSE)

<details>
<summary><strong>Maintainer Release & Multi-Host CI Policy (click to expand)</strong></summary>

- [GitHub Actions release workflow](.github/workflows/publish.yml) runs full verification on PRs and pushes to `main` without publishing.
- CI builds once and installs the **exact packed tarball** into every DSH host version declared in `engines.dsh`, running the full compatibility suite before any release is allowed.
- A daily [Host Canary workflow](.github/workflows/host-canary.yml) probes the latest DSH version on npm for early breakage warnings without blocking releases.
- Pushing a stable `vX.Y.Z` tag on `main` whose version matches both `package.json` and `package-lock.json` publishes the verified tarball to npm `latest` via OIDC.

</details>
