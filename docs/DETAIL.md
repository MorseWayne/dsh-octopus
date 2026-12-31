# DSH Octopus — Complete Technical & Operations Guide

**English** · [简体中文](DETAIL.zh.md)

[← Back to README](../README.md) · [Architecture & Release Checks](ARCHITECTURE.md) · [Security Model](../SECURITY.md) · [OpenCode Guide (中文)](opencode.zh.md)

![Octopus Coordinator splits a request into separate Git worktrees for the implementation and tests. Review the combined diff in Workbench before merging into local main.](dispatch.svg)

> **Platform & compatibility:** Targets **DSH `0.4.1-alpha.1`**, **Node.js 24.22.3–24.x or ≥26.13.1**, and **Linux hosts only**. Native Windows and macOS are not supported (Windows users should run DSH inside WSL2).

## Table of Contents

- [Compatibility and highlights](#compatibility-and-highlights)
- [Release Highlights (v3.8.0)](#release-highlights-v380)
- [Release Highlights (v3.7.2)](#release-highlights-v372)
- [Release Highlights (v3.7.1)](#release-highlights-v371)
- [Release Highlights (v3.7.0)](#release-highlights-v370)
- [Release Highlights (v3.5.0)](#release-highlights-v350)
- [Quick Start & First-Run Verification](#quick-start--first-run-verification)
- [Session Modes & Sandbox Boundaries](#session-modes--sandbox-boundaries)
- [Parallel Edits, Write Policies & Batch Merge](#parallel-edits-write-policies--batch-merge)
- [Agents & Accounts (Codex CLI, AGY, OpenCode)](#agents--accounts-codex-cli-agy-opencode)
- [Coordinator Tools, Worker Grants & Tool Display](#coordinator-tools-worker-grants--tool-display)
- [Scenario Routing, Session Storage & Cleanup](#scenario-routing-session-storage--cleanup)
- [Tool Reference & Async Coordinator Semantics](#tool-reference--async-coordinator-semantics)
- [Troubleshooting](#troubleshooting)
- [Installation, Upgrades & Development](#installation-upgrades--development)

---

## Compatibility and highlights

- **Compatibility.** This branch targets DSH `0.4.1-alpha.1`. Use Octopus `3.9.0` for `alpha.2` or `3.8.4` for `alpha.1`.
- **Recovery.** The workbench explains why a task cannot resume. If ownership of an older task cannot be verified, review its history and start a new task.
- **Background work.** Stopping a session cancels its work and pauses follow-ups while keeping unmerged worktrees.
- **Local concurrency.** Set `localAgentExecution.maxConcurrentTotal` on the Octopus plugin to cap simultaneous local turns across sessions, including cleanup reviews. The default of 0 leaves the existing per-session limit in effect (10 by default). A full router declines new work and keeps running tasks intact.
- **Large histories.** The workbench fetches the last two clipped final replies first and loads earlier replies near the viewport or on request. Large transcripts use v4 manifests. Before downgrading, stop the host and back up its state. Run `node scripts/inline-transcripts.mjs --offline-copy <copied-state-directory>` from the plugin package or source checkout on a separate, inactive copy containing `local-agent-runs.json`. Verify the converted copy before use. Keep the original intact.
- **Context usage.** For recognized default AGY Neon configurations, the percentage uses an estimated compaction threshold. Details retain the reported model window and separate usage counters.
- **Search and reporting.** Optionally include DSH conversation matches and reuse verified host checkpoints for recent tool usage summaries.

---

## Release Highlights (v3.8.0)

- **Current tasks.** Workbench opens on **Current** for running and queued tasks, unanswered questions, unacknowledged results and pending reviews or merges. Choose **All** for recent unarchived history. Acknowledging a result applies to that turn only and never approves or merges changes.
- **Result history.** With no arguments, `local_agent_result` lists only this session’s current working set. Use `include_history: true` for retained history including cold storage but excluding manual archives, or `include_archived: true` for all retained records.
- **Chat cards.** Routine tool calls show a compact summary. Failures, questions and pending reviews stay visible when collapsed. Expand a card for details.
- **Workbench cleanup.** Use **Clear completed tasks** on a task group to delete only closed, unarchived tasks. The server rechecks each task before deletion.

---

## Release Highlights (v3.7.2)

- **Restricted DSH child sessions.** Plugin sessions that inherit the Coordinator preset keep their own persona and can use permitted tools registered or explicitly granted to them. Only the root session acts as Coordinator. Children cannot delegate, manage worktrees, run host shell commands or edit host files.
- **Coordinator safeguards.** Octopus rejects child sessions before calling the model if the root session cannot be verified, the presets do not match or the child uses `antigravity-acp`.
- **AGY enterprise sign-in.** Octopus checks which OAuth methods ACP advertises. Native session restoration requires verified enterprise credentials in the isolated account home.
- **AGY quota.** CLI probes use non-interactive `agy usage` from version 1.5.22 and retain `/usage` for older versions. A terminal quota warning fails the turn. Quoting that warning in a reply does not.
- **Codex dispatch.** Codex checks required MCP bridges before submitting prompts on new and resumed threads. Managed accounts report sign-out, quota, bridge, transport and timeout errors separately. Codex can switch accounts automatically only before the first submission on a new thread with no pinned account.

---

## Release Highlights (v3.7.1)

- **Task and delivery dock.** By default, the dock in the chat composer shows just one row with the pending count. It stays collapsed through updates until you expand it.
- **Recorded times.** Expand the dock to see when each group was last updated, when tasks started and ended, and when merges took place. All times use your browser’s local time zone. Only recorded times are shown.

---

## Release Highlights (v3.7.0)

Browser tabs can share an event stream to reduce stalls caused by HTTP/1.1 connection limits.

- **Delegation.** Put any mandatory instructions explicitly in `context` (up to **16 KiB** in UTF-8). The appended context block is limited to **20 KiB**. Split plans larger than **28 KiB** into smaller briefs.
- **References.** Use `briefs` and `context_from_runs` to select materials for controlled, read-only access. References stay pinned to the selected brief version or run turn. Directory listings alone do not grant access.
- **Recovery and handoff.** Octopus carries forward only confirmed follow-ups and excludes revoked materials. An `unknown` delivery status pauses further delivery. Check the original task before resending. Older records may require the original thread or fresh instructions.

---

## Release Highlights (v3.5.0)

- **Unified Coordinator Tool Display:** Aligns native DSH and embedded AGY coordinator tool exposure (`routing.toolExposure`, `octopus_show_tools`, sortable previews, budget checks, and idle-connection declaration-signature reuse).
- **Expanded Coordinator Capabilities with Guardrails:** Opens DSH plugin and MCP tools inside Coordinator sessions while keeping native subagent orchestration, independent workflows, terminal control, and native worktree management restricted.
- **Metadata-Only Usage & Change History:** Adds tool call statistics and declaration-change comparison without capturing payload contents.
- **Tightened Read-Only & Bridge Isolation:** Hardens `constraints.requiresStrictReadOnly` sharing and step-identity approval checks on the reverse MCP bridge.

---

## Quick Start & First-Run Verification

1. Install via the **DSH Plugin Market** (search **DSH Octopus**) or CLI (`dsh plugin --profile web add dsh-octopus`, replacing `web` with your DSH profile), enable the plugin, and restart/refresh DSH if prompted.
2. Open a project, go to **Dispatch Center → Agents & accounts**, enable one agent configured on the DSH host, and click **Save changes → Refresh detection**. You do not need all three agents.
3. Run diagnostics and route preview in the project's main chat:
   ```text
   /octo status
   /octo preview scout
   ```
   - `/octo status` reports the current session mode and agent readiness.
   - `/octo preview scout` evaluates **saved settings** for a read-only investigation, showing the selected route and why other candidates were excluded without calling a model.
   - If no agent is ready, run `/octo doctor`.
4. Test a read-only delegation in **Standard** mode:
   > Use Octopus to delegate a read-only investigation (scout) to a local agent. Find out why requests keep retrying after a login expires. Cite files and lines, give reproduction steps, and separate evidence from hypotheses. Listing files and searching text is enough. Don't run commands or edit files.
5. Open **Dispatch Center → Workbench** (or run `/octo runs`) to inspect the assigned agent, model, tool calls, and delivery receipt. **A finished task isn't proof of a fix**—verify cited files, line numbers, and reproduction steps first.

---

## Session Modes & Sandbox Boundaries

| How you want to work | Mode | Who does the work |
| --- | --- | --- |
| Work directly with your assistant and bring in help when needed | **Standard** | The assistant keeps its development tools and delegates only when you ask. |
| Give the assistant a goal and let it split, assign, and review the work | **Octopus Coordinator** | The coordinator can edit files directly, delegate independent tasks in parallel, and review the results. |

### Switching Modes

Open **Dispatch Center → Work style → Default mode for new sessions**:

- **Try it once:** In a blank session, choose **Switch only this session to Octopus Coordinator**. This leaves the global default unchanged.
- **Use it for new sessions:** Select **Octopus Coordinator**. DSH saves this choice immediately without saving unrelated drafts or modifying existing sessions.
- **Already sent a message?** The mode is locked. Select your desired default, then choose **Start a new session in …**. If another DSH preset is set as the default, Octopus displays it without replacing it.

### Auto Mode, Native Auto-Review & Sandbox Boundaries

- **Permission preset inheritance:** When the main assistant uses **Auto**, Octopus reads the owning session's current permission preset on each new task, resume, and handoff. AGY and generic ACP apply the turn's tool policy; stricter AGY settings still apply. Workspace `.env` files may be readable, so keep private secrets outside the workspace in protected storage.
- **Codex native Auto-review:** Codex uses [native Auto-review](https://learn.chatgpt.com/docs/sandboxing/auto-review) inside the outer Linux sandbox. Look for `Codex native auto-review enabled` in the task transcript. Eligible requests (such as commands matching a Codex `prompt` rule) go to the reviewer, while already permitted actions run directly. Reviewer approval cannot expand the worktree's write boundary.
  - If Codex does not confirm the reviewer, Octopus stops before submitting the prompt—check your CLI version and organization/workspace policy.
  - Without an outer Linux sandbox, Octopus retains the native Codex sandbox, disables escalation with `never`, and displays a warning.
- **Routing vs. write policy:** **Automatic routing** selects the executor; **Write policy** sets the writable area. Switching the main assistant to Auto leaves agent automatic-routing participation unchanged.
- **Home directory shell rules:** At your home directory (`~`), the coordinator exposes the host shell only in DSH **Auto** or **Full Access**. Auto submits commands to DSH for review and runs approved commands directly on the host; Full Access skips review. **Plan** mode disables shell commands and file edits. Other broad or protected directories remain unavailable as coordinator shell working directories.
- **Working directory for delegation:** In a project, **Octopus Coordinator** only needs a `prompt` for `local_agent_delegate`. From your home directory, specify a physical subproject in `cwd` for new tasks and route previews. Omit `agent` and `model` for automatic routing, or supply `agent`, `model`, and `effort` for explicit user requests (also selectable in **Workbench → New task**).

---

## Parallel Edits, Write Policies & Batch Merge

### Multi-Worktree Workflow

1. Confirm the project is a Git repository in a session with write access. Set **Work style → File write policy → Isolated branch (Worktree)** and click **Save changes**.
2. Give the coordinator a multi-part goal (for example: agree on concurrent token-refresh behavior first, split the request-logic fix and regression tests into two parallel worktrees, report changes/checks/unverified items, and leave both worktrees for review).
3. **Follow the work:** Open both task cards in **Workbench**. Use **Steer now** on supported active runs to correct course, or **Queue** a follow-up for the next turn. **Hand off** to another agent when needed—the receiving agent gets editing access to an eligible worktree only if you explicitly transfer it.
4. **Review the diffs:** Each diff shows net changes against that task's starting point. Leave line comments (for example, *"If refresh fails, pending requests must also finish."*) and continue with the original agent when supported. Because worktrees are isolated, the test branch may fail until combined with the fix.
5. **Merge changes:** In **Worktrees → Batch merge**, select the repository, local target branch, and both tasks (selection starts empty). Click **Review merge**, verify files and optional commit message, then confirm. For a single task, click **Merge** on its card.

### Deliver one request in chat

Use one short, unique `delivery_group` title (up to 100 characters) per request within a session when delegating worktree edits. To include existing tasks, open **Group tasks** below the conversation, select related worktrees and give the group a title. You can also review a selection once without saving a group. Confirm each repository separately.

- **Continue in place** reuses the run and checkout. If no native thread ID exists, the worker receives task history and a summary of edits against its starting point. **Transfer with edits** opens handoff with worktree transfer selected. Confirm the receiving agent supports isolated writes.
- Expand a group to preflight completed work. **Continue delivery** or **Ask main assistant** sends scoped run references back to the original conversation for follow-up and conflict resolution. This does not authorize publishing or deleting work.
- **Verify together** requires separate confirmation. A local agent checks the combined candidate in its own checkout and reports the results. This can incur model costs. Verify again if the candidate or target changes.
- **Review combined changes** shows the final net patch. Review large patches individually. Confirm the local branch to publish one squash commit. An interrupted member, conflict or changed group requires another review.
- Discard permanently deletes the checkout, including ignored and untracked files, and the worktree branch. A stale turn, changed files, a busy checkout or incomplete inspection prevents deletion. For `local_agent_worktree`, use `preflight` to check a batch without publishing. The first `discard` returns pinned members. Repeat with those exact `members` only after explicit user confirmation.

**Conflict evidence and delivery history**

- A previously detected conflict stays visible during unrelated work. Changes to affected tasks require a fresh check. Publication always rechecks current snapshots and group membership under the repository lock.
- A confirmed group appears as one delivery per batch. Open its changes, verification report or task history after cleanup. Test counts appear only when explicitly reported as structured counts by the worker.
- Temporary verification checkouts have separate cleanup checks and are exempt from the task worktree retention period. Cleanup requires a completed report, matching source turns, parent and candidate tree, and no additional commits or local files. Uncertain checkouts are retained with a reason. Reports remain available.
- The owning assistant receives a compact update at its next natural step. Review, verification and manual publication do not wake the model to synchronize status.

### Write Policies, Uncommitted Baseline & Merge Scope

- **Isolated worktrees are the default for edits.** `scout` and `code-review` default to read-only. Read-only and planning sessions narrow standard delegation to read-only.
- **Isolated branch (Worktree)** starts from `HEAD` by default. If a fix depends on local uncommitted edits, enable **Copy uncommitted changes into new worktrees** before dispatch or commit the baseline first. Shared ignored directories and setup commands can also be configured.
- **Direct workspace write** applies only to eligible Standard sessions. Coordinator edits always use isolated worktrees even when the global policy permits direct writes.
- **Batch merge grouping & limits:** A batch can include up to **100** eligible worktrees from sessions you control. Tasks sharing one repository (the same Git common directory) and one local target branch form one group, producing **one squash commit** per group. Submit other groups separately. Conflicts, overlapping local edits, partial staging, or changed snapshots block the entire group before the branch moves.
- **Target branch detection:** Octopus checks for a local branch matching the cached `origin/HEAD`, then an unambiguous `main` or `master`, or lets you pick another existing local branch. Octopus excludes its own work branches and never fetches, switches branches, or pushes during a merge.
- **Merge verification & recovery:** Merge runs Git safety checks without calling models or project scripts—run tests separately afterward. If the UI reply is lost, click **Check merge result**, inspect target history, and use **Refresh & reconcile** in **Worktrees**. Recovery completes a recorded checkout sync only after verifying publication and never resubmits the commit.
- **Worktree retention.** Octopus keeps managed worktrees for **7 days** by default. Set `routing.localAgents.worktreeAutoCleanDays` to **0** to disable automatic cleanup. For unchanged worktrees, the clock starts when the task ends. For merged worktrees, it starts when the merge succeeds. For empty worktrees without a linked task, Octopus uses the directory’s last modification time. The old manual merge cleanup preference has no effect.
- **Automatic cleanup.** Octopus checks in the background at startup or after creating a worktree, at most once a day. Expired worktrees wait for the next check. Octopus protects unmerged work and any changes made after a merge. It skips worktrees in use, marked for retention, under recovery, or of uncertain ownership.
- **Manual cleanup and force deletion.** You can request cleanup before the retention period ends. For eligible finished sessions, **Force delete** lets you keep the worktree and branch or explicitly discard both when deleting the record. Discarding can permanently erase unmerged work. Automatic cleanup never uses this option.

---

## Agents & Accounts (Codex CLI, AGY, OpenCode)

Open **Dispatch Center → Agents & accounts**. "Local" refers to the machine running DSH, which may differ from the machine running your browser. Octopus dispatches to local coding agents; DSH manages its own native subagents and Teams separately.

| Agent | Setup | Operational Notes |
| --- | --- | --- |
| **Codex CLI** | Keep your CLI login or custom provider. Add separate ChatGPT accounts under **Manage accounts**. | When accounts are equally suitable, Octopus prefers your CLI login. Enter device codes only on the OpenAI sign-in page. Removing a managed account deletes its local credentials and Codex sessions. |
| **Embedded Antigravity (AGY)** | Sign in under **Manage accounts** and monitor 5-hour and 7-day quota windows by model group. | Can run delegated tasks or provide the main chat model. Serving as coordinator requires isolation & reverse MCP bridge setup below. |
| **OpenCode & Generic ACP** | Under **Generic ACP Agents**, add **+ OpenCode (ACP)**, verify the `opencode acp` command, and save. | Initially available only via explicit selection or a saved rule. Enable **Auto route** to include it in automatic dispatch. |

### OpenCode Setup & Migration

- Previously enabled OpenCode entries migrate automatically to a generic ACP preset preserving their command and routing preferences.
- Verify model IDs and credentials; the ACP preset uses a separate session database. Migration leaves existing provider bindings and login databases in place and does not forward provider API keys from the host environment. See [opencode.zh.md](opencode.zh.md) for detailed setup instructions.
- Refresh agent status after saving to verify model, image, and HTTP MCP support. For tasks requiring DSH tools, configure **Shared tools** and request `constraints.requiresMcpBridge`. Real dispatches can send code, images, and tool output to the provider and incur charges.

### AGY: Main Chat vs. Delegated Tasks

AGY reacts to upstream geolocation/region errors by pausing the affected account for **60 seconds** by default. Octopus makes no separate IP or geolocation checks.

- **As coordinator:** Enable embedded AGY and turn on **Manage accounts → Engine & Bridge → Reverse MCP bridge for AGY main chat**. Requires Linux `bwrap` and an isolated managed account with file-backed credentials. Octopus does not fall back to unrestricted AGY if isolation fails. Run `/octo doctor` for diagnostics.
- **Host shell through AGY:** AGY calls `mcp_dsh-tools_dsh_discover_tools` to inspect the shell declared for the current step and `mcp_dsh-tools_dsh_call_tool` to invoke it (using `call_mcp_tool` on `dsh-tools` only if the host proxies these tools). DSH enforces the same Plan mode guard; AGY native commands, direct edits, native subagents, and other MCP servers stay disabled.
- **As a worker:** Configure DSH tools for Codex and AGY under **Agents & accounts → Shared tools**. Grants are turn-scoped. Saving a narrower policy immediately blocks revoked calls and withholds outstanding results.
- **Wrong account or stale model catalog:** Re-authenticate on the intended account card and verify the Google email on the authorization page. To refresh models, expand **Bridge configuration** and click refresh in the model and reasoning section (refreshing does not switch identities).

---

## Coordinator Tools, Worker Grants & Tool Display

### Coordinator Tools & Worker Shared-Tool Grants

- **Coordinator capabilities:** The coordinator can use plugins and MCP tools available in its DSH session. Native subagent orchestration, independent workflows, terminal control, and native worktree management remain restricted. Active or pending Plan mode restricts tools to investigation and coordination. Newly added or replaced tool definitions become available on the next model step.
- **Worker shared tools (`Agents & accounts → Shared tools`):** Controls which host tools workers may receive. The catalog aggregates available choices across root sessions. Selecting a tool does not alter the main assistant's access or start stopped servers. Select the owning session in a route preview to inspect expected tools; task details show turn-start grants under **Route details**.
- **Enforcement & strict read-only:** Every shared call still requires DSH approvals and plugin checks. `constraints.requiresMcpBridge` requires a usable bridge without guaranteeing a specific tool. Ordinary read-only tasks may receive additional selected tools that run on the host (capable of network access or external writes). `constraints.requiresStrictReadOnly` narrows sharing strictly to permitted built-in read-only groups and Mnemon read tools. Selections match exact names; removing a grant narrows active access immediately, while additions take effect on the next turn.

### Tool Display (`routing.toolExposure`)

Open **Octopus → Work style → Tool display → Manage tools and view usage** in a coordinator chat:

- **Sorting & previews:** Click a tool name for its history. Click column headers to sort by name, schema size, calls, frequency, or last use (click again to reverse; use the sort menu and arrow on narrow screens). Sorting preserves search and filters and applies without saving. Preferences apply across all coordinator chats in one profile and can be edited in AGY chats, standard chats, Plan mode, or with no open chat. **Current chat** displays live runtime status; **DSH preview** and **AGY preview** evaluate the same draft without switching models or granting access. Standard chats and workers keep their own mechanisms.

| Preference | Native DSH Coordinator | AGY Coordinator |
| --- | --- | --- |
| **Auto (default)** | Independent MCP and plugin definitions share a soft **16 KiB** budget. Activated tools stay available across turns for the same agent and tool identity. | Uses the default coordinator tool groups. |
| **Always direct** | Pins a declaration even if total schemas exceed the soft budget. | Declares directly over MCP and shortens descriptions as needed. |
| **On demand** | Uses `octopus_show_tools` to activate a tool for the remainder of the current turn; call by original name from the next step. | Uses the existing `dsh_discover_tools` and `dsh_call_tool` gateways. |

- **Application & connection lifecycle:** Saving applies changes on the next native step. AGY checks direct declarations before a fresh prompt: a changed direct list replaces that chat's idle connection, whereas lazy-only updates travel via the system prompt; active turns finish on their original connection. **Engine defaults** pauses overrides while keeping them editable.
- **Publication & budgets:** **Published** indicates the bridge returned its tool list. AGY totals count direct tools and gateways (excluding the name index, internal tools, and AGY built-ins). Open **Last declaration change** to compare host declarations against bridge updates (missing historical summaries are marked as reconstructed). Previews enforce AGY's **20,000-byte** budget—resolve over-budget pins before saving. If a plugin upgrade causes pins to exceed the budget, AGY reports the conflicts and falls back to default direct declarations while preserving manual deferrals; an oversized required baseline still fails preflight.
- **Configuration schema:** `routing.toolExposure.mode` accepts `adaptive` (default) or `native` (engine defaults). Optional `overrides` maps exact tool names to `direct` or `deferred`. Unified preferences store `scope: coordinators`; legacy overrides without this field remain native-only until you preview, choose **Apply to AGY coordinators too**, and save.
- **Guardrails & legacy migration:** Display preferences leave DSH approvals, Plan mode, and worker grants unchanged; required controls and host-managed tools stay protected. DSH's `load_tools` still handles servers configured for `on-demand` loading—for first-dispatch worker sharing, register the server with `eager` and configure **Shared tools**. Keep legacy `dsh-octopus/lazy-tools` disabled. Schema sizes estimate JSON bytes (AGY includes per-tool wrapper overhead); actual token usage depends on protocol, history, and caching.

### Tool Usage Statistics

- **Coordinator view:** Defaults to the active chat, with independent filters for main engine, display state, usage, and manual preferences. The **7-** and **30-day** windows aggregate coordinator sessions created in the same directory while skipping inherited fork events. Frequency measures the share of turns using a tool (repeated calls in one turn each increment count). Outcomes reflect tool results. Click a tool name for timestamps, callers, outcomes, and daily trends; click **Refresh** to reload.
- **Worker view:** Covers shared bridge calls recorded from v3.5.0 onward across separate worker turns (earlier worker calls cannot be reconstructed, so the first available record timestamp is displayed). Granting or activating a tool does not count as calling the target tool. Usage statistics never affect display or routing decisions.

---

## Scenario Routing, Session Storage & Cleanup

- **Setting routes:** In **Scenario routing**, assign a primary, fallback, and reasoning effort per category (13 built-in categories plus custom categories). Use **Fill empty scenarios** to preserve existing selections, or **Preview replacements** to inspect changes before applying to the draft and saving. If a required shell probe fails or extra `read_paths` are needed, the router checks fallback eligibility.
- **Participants & saving:** Codex and AGY participate in automatic routing by default; OpenCode is opt-in. Unchecked agents remain selectable in Standard mode, Workbench, or saved rules. Agent switches, write policy, sharing, and routes require **Save changes**; account actions apply immediately, and AGY engine settings save separately.
- **Route selection & preview:** Automatic routing checks the saved primary and fallback first, then eligible exceptions and category preferences, using the default model as tie-breaker—no online benchmarks required. Run **Scenario routing → Preview local execution** or `/octo preview debugging` to inspect saved settings without running inference. After a failure, check the original receipt—fallback rules never replay a submitted request. Inspect **Route details** in task records for dispatch source, selection method, and excluded candidates.
- **Current tasks and history:** The Workbench opens on **Current**: live and queued work, unanswered questions, results awaiting the coordinator, and outstanding reviews or merges. An ordinary background result leaves this list when the coordinator responds to its notice. Opening a card does not acknowledge the result, and acknowledgement does not approve changes. Choose **All** for recent unarchived tasks or **Sessions** for older records. Leaving Current does not delete sessions or worktrees.
- **Sessions** lets you filter by project, agent, title, model or ID. Use local archive to hide history and restore it before resuming. Review protected entries under **Needs attention**. Stop running tasks separately and review the results before deleting records.
- **Delete local record** removes Octopus history, turns and attachments. It keeps the DSH parent, checkout, local branch and provider history. Provider cleanup requires an explicit selection. The combined policy archives Codex threads and permanently deletes AGY sessions. Retry unfinished provider operations after opening the original session or dismiss them to keep the external history.
- In **Worktrees**, release verified directories to keep local branches. Discarding a checkout and its branch also discards local edits and ignored files. AI review only suggests entries for human review. **Leftover branches** groups refs by repository. Confirm the full ref to claim an eligible legacy branch. Unverified merges and missing write permissions block removal.
- **Session Storage & Native Cleanup (`Agents & accounts`):**
  - Choose **shared** or **isolated** storage for new Codex CLI sessions (existing sessions retain their original path; isolated homes require a separate sign-in or environment API key).
  - Shared Codex threads are automatically archived by default after a successful turn with no queued follow-ups and restored on resume. Codex archiving can affect child threads; restoring affects only the selected thread. AGY and OpenCode renames/archives are local to Octopus.
  - Codex task titles default to a `🐙` prefix (editable or clearable in the same section); title sync reads an existing native title or fills a blank one.
  - The hot cache targets **40 runs** and may exceed that target to protect outstanding work. Older bound, renamed, or archived sessions load on demand, retaining up to **32 turn results** and **240 transcript items** per record without scanning private conversations.

---

## Tool Reference & Async Coordinator Semantics

Ordinary chat requires no manual JSON parameters. The coordinator expresses requirements via `local_agent_delegate` while each adapter declares supported operations:

```json
{"constraints":{"writeMode":"read-only","requiresDirectoryListing":true,"requiresWorkspaceSearch":true}}
```

- **Capability constraints:** Add `requiresShell: true` only when command execution is needed. When Git history or installed dependencies are required (e.g., to run tests), explicitly declare those constraints and verify the executor's environment—mentioning `git log` or tests in prose does not grant capabilities.
- **Tool suite:**
  - For coordinator tasks, supply `focus_files` and relevant `context_from_runs` to focus investigation. Assign distinct scopes and yield when workers cover the request. After results arrive, build a risk matrix with source run, P0/P1/P2/P3 severity, cited path:line evidence, conflict, evidence gap and action. Recheck only conflicts, P0/P1 access-control/money/concurrency/migration/external-identity risks, cross-boundary claims or explicit evidence gaps. Use at most 2 review batches, 6 files and 12 path:line ranges per result set. Group independent reviews by risk and honor explicit review requests. Read-only answers up to 16 KiB arrive in full. Follow `readWith` for the exact result turn when a preview leaves gaps.
  - `local_agent_delegate`: Dispatch a new task (`prompt`, optional `cwd`, `agent`, `model`, `effort`, `constraints`) or continue an existing binding via `resume_run_id` (plus optional `delivery: "steer" | "queue"` when active). Permissions are re-evaluated every turn—request shell access, shared tools, and extra `read_paths` again as needed.
  - `local_agent_status`: Inspect adapter capabilities and active session concurrency.
  - `local_agent_result`: Prefer background notifications. For missing evidence, read by `run_id` or batch `runs` (optional `turn`, `view: full | summary | content | tail`, and cold-storage lookup). Empty arguments list only the current working set. `include_history: true` includes retained history except manual archives, even in cold storage. `include_archived: true` also includes manual archives. All reads are scoped to this session.
  - `local_agent_cancel`: Stop single (`run_id`) or batch (`runs`) tasks, with optional `turn`.
  - `local_agent_worktree`: Inspect worktree state and review snapshots (`run_id`, optional `turn`, batch `paths`). Coordinator `inspect` returns a pinned file summary by default. Set `include_diff: true` for the extended result and small inline patches. Use `diff` and `file_diff` to page through the manifest and patches.
- **Async Coordinator execution:** **Octopus Coordinator** is purely event-driven: it dispatches independent background tasks in parallel, completes any standalone work, and yields immediately without blocking the session. Users can interject at any time; completion and stall notices wake the session automatically (`wakeOnResult`). In **Goal** mode, the host waits cleanly at the `agent/turn-stopping` boundary while background runs finish without consuming extra Goal rounds.

---

## Troubleshooting

| Symptom | First Check |
| --- | --- |
| Automatic routing is on, but the assistant does the work itself | Check `/octo status`. Ask explicitly in Standard mode, or start an **Octopus Coordinator** session for proactive delegation. |
| Changing the default didn't change my chat | Only new sessions inherit the default. Switch a single blank session before sending its first message. |
| The CLI isn't found, or a listed model can't take the task | Run `/octo doctor`. Verify the executable on the DSH host, sign-in, quota, and required tools. A catalog listing does not guarantee authorization for this turn. |
| OpenCode cannot start a task | Verify the ACP command, model ID, credentials, and sandbox. See [opencode.zh.md](opencode.zh.md). |
| A task finished, but the checkout looks unchanged | Check the write policy and selected local target branch. Review an isolated worktree and explicitly confirm its merge. A branch without a checkout updates only its Git ref. |

---

## Installation, Upgrades & Development

### Installation Options

1. **DSH Plugin Market:** Search **DSH Octopus** and verify host compatibility (`DSH 0.4.1-alpha.1`, `Node.js 24.22.3–24.x or ≥26.13.1`, Linux).
2. **npm CLI / Web UI:** Run `dsh plugin --profile web add dsh-octopus` (or enter `dsh-octopus` in **Plugins → Add plugin**). Check available versions on [npm](https://www.npmjs.com/package/dsh-octopus).
3. **Git Source (`link:$PWD`):** Useful for unreleased tags or local development:
   ```bash
   git clone --depth 1 --branch v3.13.0 https://github.com/MorseWayne/dsh-octopus.git
   cd dsh-octopus
   npm ci
   npm run build
   dsh plugin --profile web add "link:$PWD"
   ```

### Upgrading

- **From 2.x:** Check paused DSH-native routes and replace legacy OpenCode bindings with signed-in local models. Older V3 preferences are retained for compatibility but no longer select the assistant's role.
- **Package & state directory:** The former package was `dsh-team-router`; the current package is `dsh-octopus`. State defaults to `~/.dsh/storages/octopus/` with embedded AGY under `agy-acp/`. Eligible legacy directories migrate once if the destination does not exist; Octopus never merges two existing stores.
- **Standalone AGY conflict:** Before using embedded AGY, disable standalone `@morsewayne/dsh-agy-acp`; otherwise, the standalone plugin can retain control of the integration.
- **AGY signal tracing** on Linux uses `DSH_OCTOPUS_AGY_TRACE_SESSION=<session-id>` to trace the first matching non-Coordinator launch per process pool. The legacy `DSH_AGY_ACP_TRACE_SESSION` remains a fallback.
- **AGY tool history** uses `octopus_agy_tool` and the call ID prefix `octopus:agy:` for new mirrored calls. Octopus can still read older `agy_acp_tool` and `agyacp:` records.

### Development & Test Commands

```bash
npm run test:fast                    # Quick unit checks
npm run test:focus -- routing        # Match test file names
npm run test:integration             # Integration suites
npm run typecheck                    # TypeScript checks
npm run check                        # Build and run all Node tests
npm run test:ui                      # Local DSH Web and Chromium checks
```

### Further References

- [Architecture & Release Checks](ARCHITECTURE.md) · [Workbench Architecture](architecture/dsh-octopus.md) · [Delivery Receipts & AGY Metrics (中文)](local-agent-delivery.zh.md)
- [Security Model](../SECURITY.md) · [Plugin Registration](../cordis.patch.yml) · [Changelog](../CHANGELOG.md) · [MIT License](../LICENSE)
- Looking for standalone multi-agent environments outside DSH? Explore [Orca](https://github.com/stablyai/orca), [T3 Code](https://github.com/pingdotgg/t3code), or [Herdr](https://github.com/herdrdev/herdr).
