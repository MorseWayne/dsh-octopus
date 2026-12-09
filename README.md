<div align="center">

<img src="docs/images/hero-banner.en.svg" alt="dsh-octopus — Route every task to the right model or local CLI agent" width="100%" />

<p>
  <strong>English</strong> · <a href="README.zh.md">简体中文</a>
</p>

<p>
  <a href="https://www.npmjs.com/package/dsh-octopus"><img src="https://img.shields.io/badge/version-4.0.0-547DAE?style=flat-square" alt="Version 4.0.0" /></a>
  <img src="https://img.shields.io/badge/DSH-0.2.3--alpha.4-3B8276?style=flat-square" alt="DSH Compatibility" />
  <img src="https://img.shields.io/badge/Node.js-%3E%3D24-6E9B90?style=flat-square" alt="Node.js >=24" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-7889B6?style=flat-square" alt="MIT License" /></a>
</p>

<p>
  <strong>Unified task-category routing for DeepSeek Harness (DSH) native subagents, Agent Teams, and local CLI agents (Codex / AGY).</strong><br />
  Open Octopus in the left sidebar to dispatch a task, manage accounts, simulate a route, and review worktree changes.
</p>

<p>
  <a href="#-why-dsh-octopus">Why Use It</a> ·
  <a href="#local-cli-agents">Local Agents</a> ·
  <a href="#fixed-rules-smart-selection-and-legacy-required-review">Smart Selection</a> ·
  <a href="#-quick-start-in-3-steps">Quick Start</a> ·
  <a href="#-how-it-works">How It Works</a> ·
  <a href="#-task-taxonomy-13-built-in-categories--custom-extensions">Categories</a> ·
  <a href="#-development--references">Development</a>
</p>

</div>

---

## DSH Octopus 4.0 Workbench and upgrade

Open **Octopus** in the left sidebar to start a task, follow its transcript and execution evidence, and merge, squash or discard its worktree changes. The routing simulator previews the model, account and excluded candidates before dispatch. In chat, use `/octo status`, `/octo runs`, `/octo preview deep` or `/octo doctor`.

When replacing `dsh-team-router`, keep the existing `team-router` configuration row ID and config, and change its package name to `dsh-octopus`. Runs continue to use `~/.dsh/storages/team-router/`. When switching from `@morsewayne/dsh-agy-acp`, disable the standalone plugin before enabling the embedded engine. It uses the existing accounts in `~/.dsh/agy-acp/`, the `antigravity-acp` provider and the `/agy-acp status` command.

## 💡 Why `dsh-octopus`?

Different model providers and local CLI subscriptions shine at different jobs. The daily friction is usually elsewhere: context gets lost at handoff, a dirty checkout is invisible to a fresh worktree, permissions are configured twice, and a finished change is hard to review safely. `dsh-octopus` puts deliverable-based routing, temporary host capabilities, live observation, and reversible merge control in the same DSH session.

| Common friction | The v3.3.0 answer |
|---|---|
| The checkout already has staged, unstaged, or untracked work, while a normal worktree starts at `HEAD` | **Dirty-workspace baseline sync**: capture the existing workspace inside the isolated branch as `baselineCommit`, then show and merge only the agent's delta |
| Codex / AGY need a second configuration for skills, memory, and external MCP | **Per-turn capability bridge**: lend selected DSH capabilities through an authenticated loopback MCP gateway, then tear it down |
| CLI text wrappers make system rules, resume, steering, and sandbox policy fragile | **Structured dual protocol**: Codex uses `app-server` JSON-RPC and AGY uses `agy acp`, each through its native control surface |

## 🆕 v3.3.0 Release Spotlight

### 1. Dirty-workspace isolation that preserves the real starting point

Delegation usually happens mid-iteration, not after a ceremonial clean commit. The main checkout may contain staged and unstaged edits, newly created files, deletions, mode changes, symlinks, binaries, or paths with spaces and Unicode. A standard `git worktree` branches from `HEAD` and leaves that context behind, so the local agent starts blind and its result is difficult to merge back into the still-dirty workspace.

When v3.3.0 creates `team-router/<runId>`, it first scans the repository with read-only Git queries and then records the current scene as an internal `baselineCommit` inside the isolated branch. The snapshot covers tracked staged/unstaged changes, additions and deletions, executable permissions, symlinks, binary files, path edge cases, force-added ignored files, file↔directory transitions, and non-ignored untracked files. The main repository's `.git/index` is not rewritten; the relevant read queries use `--no-optional-locks`. Only after the baseline is committed does the manager link `sharedDirs` and copy `.worktreeinclude` secrets or run `setupCommand`. Submodules, embedded `.git` repositories, and files over the 256 MiB copy budget are skipped with UI warnings, while the sidebar reports **`{count} uncommitted files synced`**.

That baseline creates three practical differences:

- **Pure agent-only Diff**: the UI compares against `baselineCommit` and parses `-z` output safely, so it shows exactly what the agent changed—not the user's pre-existing pile of edits.
- **Merge into a dirty checkout**: the manager emits a binary-capable `baselineCommit..agentHead` delta and runs `git apply --check --binary` first. If the main checkout is still uncommitted, only the agent delta is written back; the main index and the user's unfinished work are left alone.
- **Merge after the main checkout moved on**: if the user committed or stashed meanwhile, the delta applies and commits onto the current `HEAD`. It does not resurrect stashed files or turn previously untracked files into false `add/add` conflicts. If concurrent edits conflict, the merge stops before applying the delta and preserves the isolated worktree intact.

The worktree is therefore more than a temporary branch: it separates the user's baseline from the agent's contribution. Review, annotations, and merge operate on the contribution only, even when delegation starts in the middle of an untidy working session.

### 2. A per-run DSH capability bridge with runtime plugin/MCP clustering

Users have already configured skills, Mnemon memory, web/image readers, and external MCP servers in DSH. Recreating those settings for every local CLI wastes time and creates a second permission surface. For each local-agent turn, v3.3.0 starts an MCP gateway on `127.0.0.1` with an ephemeral random port and a 32-byte Bearer token (256-bit). Codex connects through the automatic Stdio MCP proxy; AGY uses HTTP MCP when advertised and the same Stdio fallback otherwise. At turn end, the server, active calls, and token are disposed together.

The selection UI is not a static tool bundle. It keeps only two universal built-in presets at the top—**DSH Skills** and **Built-in Web/Image Readers**—then discovers and groups the rest from the live DSH runtime:

- **DSH Built-in Extensions**: host tools actually provided by DSH;
- **Each installed DSH plugin**: the plugin's own `locale/{zh,en}.json` and `package.json` title/description supply its label, such as `dsh-mnemon`, `dsh-timeline`, Feishu, or Notion; uninstalled plugins never appear;
- **Each connected MCP server**: grouped by its real server name rather than an invented catch-all category.

Every group supports **Add group / Remove group**, with expandable per-tool selection. Large groups fall back to `dsh_discover_tools` / `dsh_call_tool` on demand. Recursive delegation, duplicate local file/terminal tools, and Mnemon mutation or memory-write tools are hard-filtered. A separate toggle controls whether whitelisted extension tools are exposed to read-only `scout` / `code-review` runs. The result is a smallest-necessary, auditable capability grant for one turn—not a permanent second CLI configuration.

### 3. Native structured Codex/AGY engines, plus Codex Fast 2x

v3.3.0 keeps routing policy out of the user's first prompt and delivers it through each CLI's protocol layer:

- **Codex `app-server` JSON-RPC 2.0**: DSH rules arrive as native `developerInstructions`; threads support `thread/resume`; an active turn can receive `turn/steer` or `turn/interrupt`; every turn declares a `read-only` or `workspace-write` sandbox. Codex Fast Mode is configured with `codex.fastMode` (the `service_tier: "priority"` setting is sent to app-server as `serviceTier: "priority"`) and can be overridden per call with `fast: true/false`. For models that advertise it, that is the **Fast 2x priority tier**; otherwise the engine degrades cleanly.
- **AGY `agy acp` persistent protocol**: system rules use `_meta.antigravity.systemPrompt.append` when available; native `session/resume` / `session/load` provide multi-turn recovery; `session/request_permission` evaluates paths, commands, MCP origin, and write policy one request at a time. Read-only `scout` / `code-review` runs can approve permitted bridge MCP calls while rejecting out-of-scope writes and dangerous operations, with a resilient history fallback when the protocol cannot resume directly.

**Local AGY terminal permissions.** Team Router grants a single ACP action for recognized POSIX queries against the actual run directory. A literal `find` expression can feed an argument-free `sort`; this does not authorize other pipelines, redirection, shell expansion, or writes. In writable runs, explicit single-file operations and directory creation/removal are checked separately. Commands that run project scripts or consult Git repository configuration (including ordinary `git status` and `git diff`) are no longer automatically granted; the explicit two-file `git --no-pager --no-optional-locks diff --no-index --no-ext-diff --no-textconv -- A B` form is supported. Unrecognized shells on Windows are not authorized by this POSIX grammar. Native file edits and MCP calls retain their separate policies. If AGY ends without an answer after a terminal refusal, the caller gets the plugin's reason and observed tool counts, not a guessed change list or a retry.

**Permission review is unavailable on the current launcher.** The AGY card has a separate, default-off preference (`localAgents.agyPermissionReview`). Even when saved, no review is sent: AGY owns terminal execution, not the ACP client. Neither a worktree nor `--sandbox` proves confinement of the requested action. Wrapping the entire CLI would also affect AGY state and user MCP servers. A confined executor would have to bind the exact action before and after review; the review contract permits only the workspace-validation goal, literal validation command and relative directory (`.`), never conversation, file contents, environment or credentials. The setting does not change the routing reviewer or grant access in read-only mode.

<a id="local-cli-agents"></a>

## Local CLI agents: observability and collaboration

The three optimizations above fix the workspace, capability, and protocol boundaries. A compact collaboration loop makes them useful every day:

- **Zero-config discovery and quota awareness**: detect Codex / AGY paths, versions, sign-in state, live models/efforts, and quota/rate limits; automatic selection avoids tight or exhausted CLIs while explicit user requests win.
- **Local-first does not depend on opening Settings**: Settings and dispatch share the host's last check. Reopening shows the previous result and timestamp; results are reused for five minutes, then updated in the background. Manual refresh is available and concurrent checks join the same probe. Ordinary local-first dispatch rechecks when it has no fresh ready candidate. Explain confirmed local unavailability before considering DSH; an inconclusive probe, a failed running task, or an empty answer does not trigger automatic fallback.
- **Background execution without DSH Job clutter**: `local_agent_delegate` returns `{ status: "background", runId, turn }` by default. Stall notices are non-destructive; use `local_agent_result` for paged results and `local_agent_cancel` to stop one turn precisely.
- **Right-sidebar SSE viewer**: chat cards, the Session Panel, and the sidebar share live state. Intermediate steps fold automatically; completion unread badges and an optional chime keep long work visible. Follow-ups can queue or steer immediately, switch model/effort, resume, or hand off to another local agent.
- **Reviewable environments and persistence**: `.worktreeinclude`, `sharedDirs`, and `setupCommand` prepare isolated environments; line-level Diff notes can be sent back in one revision. Run snapshots are atomically persisted, history returns after a DSH restart, and in-flight runs settle as `killed` instead of leaving zombies.

### Tool and configuration reference

| Tool | Key arguments | Purpose |
|---|---|---|
| `local_agent_delegate` | `prompt`, `description`, `category`, `agent?`, `model?`, `effort?`, `fast?`, `worktree?`, `resume_run_id?`, `run_in_background?`, `cwd?` | Delegate or resume Codex / AGY; background by default, with one-time Codex Fast override and isolated worktree edits |
| `local_agent_result` | `run_id`, `turn`, `offset?` | Read a retained turn with pagination |
| `local_agent_cancel` | `run_id`, `turn` | Stop only the specified turn |
| `local_agent_status` | `refresh?` | Inspect CLIs, models, quota, and active policy |

Configure the Codex Fast default and the capability bridge together under `routing.localAgents`. `allowedTools` should contain tool names discovered from the live runtime:

<details>
<summary><strong>V3 config: local agents, Fast Mode, and hostCapabilities</strong></summary>

```json
{
  "localAgents": {
    "priority": "dsh-first",
    "agents": {
      "codex": { "enabled": true, "fastMode": true },
      "agy": { "enabled": true }
    },
    "hostCapabilities": {
      "enabled": true,
      "mnemonReadOnly": true,
      "skills": true,
      "readOnlyHelpers": true,
      "allowedTools": ["mcp__example__read"],
      "allowWhitelistInReadOnly": false
    },
    "writePolicy": "read-only",
    "timeoutSeconds": 600
  }
}
```

</details>

> `allowWhitelistInReadOnly` independently controls extra whitelist tools in read-only `scout` / `code-review`; built-in read-only presets and unsafe-tool filtering remain enforced by the plugin.

> [!NOTE]
> **Local agent boundaries**
> - Agent Teams board tasks (`taskId`) and conversation forks (`subagent_fork`) always stay on native DSH subagents.
> - Local agents pause while legacy required review (`routing.reviewed.mode: required`) is active.
> - Explicit requests naming Codex, AGY, DSH subagents, or a specific model always take priority.

## Fixed Rules, Smart Selection, and Legacy Required Review

**Fixed rules remain the default.** Switch between Fixed rules and Smart selection under Model routing. Smart selection (`routing.smart.mode: best-effort`) only serves new `smart_subagent` delegations; it never changes the lead model or takes over existing subagent continuations.

- Curate candidates by DSH provider and model ID. A candidate must satisfy current grants, live catalog efforts, task constraints, and evidence rules. Comparable benchmarks lead when available; otherwise use documented product capabilities and task fit without inventing scores.
- An API reviewer is optional. Without one, local evidence ranking nominates directly. With one, at most one review runs; decline, timeout, invalid output, or unavailability means **no dispatch**, never a silent channel or effort fallback.
- Saving candidates syncs DSH subagent grants; unchecking does not revoke existing system grants. Preview is local, free, and not proof that a live session has the required tools.
- Existing `routing.reviewed.mode: required` configurations are not auto-migrated. They keep using `reviewed_subagent`, are mutually exclusive with `smart`, and warn before a switch ends the legacy guarantee.

## 🚀 Quick Start in 3 Steps

### Step 1: Install or upgrade

**DSH Web (recommended)**: go to **Plugins → Add plugin**, enter `dsh-octopus@4.0.0`, install and enable it. Restart DSH and refresh if requested.

**CLI** (replace `web` with another profile when needed):

```bash
dsh plugin --profile web add dsh-octopus@4.0.0
```

Open **Octopus** in the left sidebar, or use the launch buttons in **Settings → DSH Octopus**. The plugin detail page also provides the routing editor.

### Step 2: Choose routing and local-agent policy

1. Keep Fixed rules, or curate a candidate pool for Smart selection; add an independent reviewer only when needed.
2. Confirm Codex / AGY discovery in Local agents. Keep read-only as the default and pass `worktree: true` when an agent should edit code safely.
3. Enable Skills and Web/Image Readers in the capability bridge, then add extra tools by their live plugin/MCP groups and save.

### Step 3: Collaborate in any session

Fixed rules use native `subagent` or the Team fallback, Smart selection uses `smart_subagent`, and local tasks use `local_agent_delegate`. Open any tool card or Session Panel item to stream, resume, annotate, and merge.

> [!IMPORTANT]
> **Upgrade notes**
> - Since v3.0.0, new local background runs use `runId` + `turn`, not `jobId`; use `local_agent_result` / `local_agent_cancel` to read and stop them.
> - Existing V3 routing config upgrades to v3.3.0 without migration. Omitting `localAgents` keeps the safe defaults: DSH-first, Codex and AGY discovery, read-only, and a 600-second timeout.
> - The host target is DSH **`0.2.3-alpha.4`** on Node.js 24+; legacy V1/V2 configuration is not migrated.

## 🔀 How It Works

The plugin gives the lead clear deliverable-based guidance without silently overriding tool calls. One active category registry drives native DSH dispatch, Smart selection, and local agents:

<p align="center">
  <img src="docs/images/routing-flow.en.svg" alt="dsh-octopus routing workflow" width="100%" />
</p>

- Decide whether delegation is worth the handoff before selecting an owner; specialist capability, independent review, or parallel verification should pay for the transfer.
- Reuse the existing owner for follow-ups: `send_message` for DSH subagents, `resume_run_id` or the sidebar for local agents.
- Fixed-rule reminders group the exact `(provider, model, reasoningEffort)` tuple; optional `strict: true` blocks native `subagent` calls that drift from fixed bindings.
- Managed receipts—`accepted`, `not_started`, `unconfirmed`, and `accepted_with_error`—tell the lead what to inspect next. `accepted` means received, not verified; `unconfirmed` means check before replaying.

## 🧩 Task Taxonomy: 13 Built-In Categories + Custom Extensions

<p align="center">
  <img src="docs/images/categories-overview.en.svg" alt="13 built-in categories and 4 custom category templates" width="100%" />
</p>

The settings page offers one-click **All 13 / Compact 7** switching and keeps uncustomized categories collapsed.

| Work group | Built-in categories | Compact 7 |
|---|---|:---:|
| Product & Engineering | `visual-engineering`, `frontend-engineering`, `backend-data`, `deep` | `visual-engineering`, `deep` |
| Quality & Delivery | `debugging`, `code-review`, `verification-automation` | — |
| Analysis & Communication | `ultrabrain`, `artistry`, `writing`, `scout` | `ultrabrain`, `artistry`, `writing` |
| General & Fallback | `quick`, `unspecified` | `quick`, `unspecified` |

`scout` is read-only reconnaissance for call chains, configs, logs, and citations; read a known file directly and let the owning category make complex decisions. Add up to 8 custom categories; IDs lock as `custom-...` on first save. Four starter templates cover Evidence Check, Defensive Security Audit, Data & Model Evaluation, and Behavior-Preserving Migration.

## 🎚️ Choosing a Delegation Mode

<p align="center">
  <img src="docs/images/delegation-modes.en.svg" alt="3 delegation modes: Passive, Specialist-first, Orchestrator" width="100%" />
</p>

- **Passive (`passive`)**: the default; delegate only when the handoff is clearly useful.
- **Specialist-first (`specialist-first`)**: the daily engineering setting; delegate substantive specialist work and answer small questions directly.
- **Orchestrator (`orchestrator`)**: for structured projects; the lead scopes, delegates, and verifies, optionally with `strict`, without switching its own model or enabling Teams automatically.

These modes tune fixed-rule delegation guidance, not Smart selection or the API reviewer. Explicit user instructions to answer or edit directly always win.

## 🛠️ Development & References

### Local commands

```bash
npm ci --ignore-scripts            # Install locked dependencies
npm run check                      # Typecheck, test, and build
node scripts/test-ui-settings.mjs  # Optional offline DSH Web settings flow
npm pack --ignore-scripts          # Build an installable tarball
```

### Three-layer architecture

- `src/core` — categories, routing policy, model evidence, and pure local-agent selection
- `src/adapter/dsh` — DSH wiring, CLI discovery/execution/SSE, capability bridge, persistence, and Git Worktree
- `src/ui` — settings, grant diagnostics, Local Agents panels, Diff review, and live session view

### Related docs

- [Chinese README (简体中文说明)](README.zh.md)
- [V3 Config Example](examples/router.patch.yml)
- [Architecture & Host Touchpoints](docs/ARCHITECTURE.md)
- [Upstream Extension Proposals for DSH](docs/UPSTREAM_PROPOSAL.md)
- [Implementation Plan](docs/IMPLEMENTATION_PLAN.md)
- [Implementation Status](docs/IMPLEMENTATION_STATUS.md)
- [MIT License](LICENSE)

<details>
<summary><strong>Maintainer release & multi-host CI policy (click to expand)</strong></summary>

- [GitHub Actions release workflow](.github/workflows/publish.yml) runs full verification on PRs and `main` pushes without publishing.
- CI installs the same packed tarball into every DSH host version declared in `engines.dsh` and runs the compatibility suite.
- A stable `vX.Y.Z` tag publishes to npm `latest` through OIDC only when the tag matches both `package.json` and `package-lock.json`.

</details>
