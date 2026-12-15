<div align="center">

<h1>DSH Octopus</h1>

<p>
  <strong>English</strong> · <a href="README.zh.md">简体中文</a>
</p>

<p>
  <a href="https://www.npmjs.com/package/dsh-octopus"><img src="https://img.shields.io/badge/version-3.0.1-547DAE?style=flat-square" alt="Version 3.0.1" /></a>
  <img src="https://img.shields.io/badge/DSH-0.3.0--rc.2-3B8276?style=flat-square" alt="DSH Compatibility" />
  <img src="https://img.shields.io/badge/Node.js-%3E%3D24-6E9B90?style=flat-square" alt="Node.js >=24" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-7889B6?style=flat-square" alt="MIT License" /></a>
</p>

<p>
  <strong>One brain, many tentacles — the multi-agent Dispatch Center &amp; workbench for DeepSeek Harness (DSH).</strong><br />
  Coordinate Codex CLI, the embedded Antigravity (AGY) engine, and signed-in OpenCode providers from a single DSH setup.
</p>

<p>
  <a href="#-key-highlights">Highlights</a> ·
  <a href="#-how-it-compares-orca-t3-code-herdr">Comparison</a> ·
  <a href="#-key-features">Features</a> ·
  <a href="#-quick-start-in-3-minutes">Quick Start</a> ·
  <a href="#-task-routing--architecture">How It Works</a> ·
  <a href="#-development--references">Development</a>
</p>

</div>

---

## 🎯 What Is DSH Octopus?

Every AI coding agent has its own sweet spot, but hopping across terminals, duplicating tool configs, and manually reconciling diffs quickly gets exhausting:

- **Codex CLI** excels at deep engineering refactors, complex debugging, rigorous code reviews, and high-speed execution—preserving your local CLI login while optionally managing extra ChatGPT accounts and Fast 2x;
- **Embedded Antigravity (AGY) engine** shines across frontier multi-model workflows (Gemini / Claude), visual &amp; frontend tasks, and broad repository discovery, with a built-in multi-account OAuth console and 5-hour / 7-day quota tracking;
- **OpenCode (native sign-in, 2.5.0 / 2.5.1)** dispatches directly to providers already signed in on your local OpenCode service, supporting read-only reviews, offline isolated multi-file edits, **live turn steering**, connection health &amp; Console usage visibility, and reviewed one-off text requests.

**Octopus delegates exclusively to local agents.** DSH manages its own native subagents and Teams independently.

State your goal once in DSH, and **DSH Octopus** runs the entire loop:
1. **Smart routing &amp; account selection**: Picks the best local agent, model, reasoning effort, and account using scenario rules, official benchmarks, and live login/quota signals.
2. **Scoped DSH capability sharing**: Bridges only the DSH context, skills, memory, and MCP tools supported and authorized for that turn.
3. **Confined execution**: Applies the global write policy and owning-session permissions—read-only turns stay in a kernel sandbox; write turns run in isolated Git worktrees or offline copies.
4. **Workbench review &amp; Smart Merge**: Follow live SSE transcripts, steer running turns, annotate pure line-by-line diffs to continue losslessly, or hand completed worktrees to owning-chat **Smart Merge** for automated verification and safe local `main` integration.

---

## ✨ Key Highlights

### 1. Coordinate three local engines from one brain—no more working in silos
Drive **Codex CLI**, the **embedded AGY engine**, and **signed-in OpenCode providers** from one Dispatch Center. Let your lead assistant delegate automatically in chat, pin a specific model for a single task, set primary/fallback rules per engineering scenario, or launch parallel runs directly from the Workbench.

### 2. Configure rules, skills, memory, and MCP once in DSH—share on demand
Maintaining separate prompts, Skills, web/image readers, and MCP servers across multiple CLIs gets old fast:
- **Codex &amp; AGY per-turn authorization + live revocation**: Select shared DSH tools once under **Agents &amp; accounts**. Narrowing the selection or turning off sharing immediately blocks new calls and withholds pending results (re-enabling takes effect on the next turn). Large toolsets automatically switch to lazy discovery (`dsh_discover_tools` / `dsh_call_tool`) to save context tokens while filtering recursive delegation, duplicate file/shell tools, and memory writes.
- **OpenCode per-turn approved sharing + images &amp; project dependencies**: Read-only turns can request `sharedContext: true` (with explicit confirmation) to query project code, repository docs, Mnemon documents/memories, and standalone text skills, plus call allowlisted DSH MCP tools with per-call approval. You can also send a single named text skill (`skillName`), approve a project PNG in chat, or paste/drop images directly in the Workbench for multimodal signed-in models.

### 3. Benchmark-aware scenario routing &amp; effort-aware account selection
- **Evidence-backed routing**: Built-in **FrontierCode** and **Terminal-Bench** benchmark board (atomically cached per source, manually refreshable) promotes a measured leader automatically only when its lead is statistically significant.
- **Explicit automatic participation**: Codex and AGY join automatic routing by default while OpenCode defaults to opt-in, preventing unexpected subscription or billing usage.
- **Effort-aware account matching**: AGY tracks 5-hour and 7-day quota windows per model group; for unpinned tasks on the same model, Octopus prefers accounts that actually support the scenario's saved reasoning effort (falling back transparently with a clear route summary if none qualify).
- **Free dry-run previews**: Run `/octo preview debugging` in chat or preview routes in **Scenario routing** to inspect who will handle a task and why—at zero token cost.

### 4. Kernel-level read-only sandbox, dirty-workspace worktrees &amp; credential isolation
- **Read-only tasks stay strictly read-only**: Discovery (`scout`) and `code-review` default to read-only inside a Linux Bubblewrap sandbox that blocks out-of-workspace reads, `.env` secrets, symlink escapes, and stray writes.
- **Clean parallel edits even in a dirty repository**: Isolated Git worktrees start from HEAD, optionally carry uncommitted edits, share ignored dependencies like `node_modules` via fresh read-only snapshots, and run isolated setup commands. OpenCode write turns execute in offline copies whose workspace tools are strictly isolated from OpenCode login credentials.
- **Single global write policy**: Codex, AGY, and OpenCode all follow the global write policy in **Work style** (read-only by default), requiring both a write-capable model and a writable owning session.

### 5. Live turn steering, inline diff annotations &amp; owning-chat Smart Merge
- **Course-correct while a run is live**: Follow streaming SSE thinking, tool calls, and command outputs; **Steer** live turns (supported across Codex, AGY, and signed-in OpenCode turns) or **Enqueue** follow-ups; hand off work across agents when needed.
- **Pure diffs &amp; lossless iteration**: Diff review isolates the agent's net changes from its baseline—annotate exact lines to resume the original session and worktree losslessly.
- **Owning-chat Smart Merge**: Queue pending worktrees for automated review right inside the owning chat—the lead verifies requirement coverage and sends concrete findings back to the original agent (0–3 repair rounds, default 2), then builds a single candidate commit in a temporary Git object store and validates it in an offline Bubblewrap sandbox against pinned `main` `typecheck` / `build` / `test` scripts without touching overlapping local edits, advancing local `main` atomically only when all checks pass (never pushes remotely).

### 6. Lightweight native Web plugin tuned for DSH 0.3.0-rc.2
Lives directly in the DSH left sidebar as **Dispatch Center**—no heavy desktop app, no editor lock-in, monitor progress and review diffs from any browser. Tuned for DSH `0.3.0-rc.2` with native session activities, slimmed schemas, a lazy tool registry, and incremental AGY prompt updates for leaner context and snappier responsiveness.

---

## ⚖️ How It Compares: Orca, T3 Code, Herdr

Several great open-source tools exist for multi-agent coding. Each optimizes for a different workflow—here is an objective comparison to help you choose:

| Dimension | **DSH Octopus** | **[Orca](https://github.com/stablyai/orca)** | **[T3 Code](https://github.com/pingdotgg/t3code)** | **[Herdr](https://github.com/herdrdev/herdr)** |
| :--- | :--- | :--- | :--- | :--- |
| **Core Positioning** | **DSH-native multi-agent Dispatch Center** (plugin) | Standalone open-source Agent Desktop IDE | Cross-device Coding Agent control plane | Agent-native `tmux` replacement &amp; terminal runtime |
| **Form Factor** | Embedded in DSH Web sidebar; zero extra desktop app | Electron desktop app + native mobile app | Desktop / Web / Mobile apps + remote relay | Rust background daemon + terminal panes |
| **Routing &amp; Coordination** | **Strength**: Automatic delegation from chat + benchmark-aware scenario routing across Codex / AGY / OpenCode | Manual or coordinator-driven task splitting across parallel worktrees | Unified UI to manually pick &amp; drive multiple local CLIs (Claude / Codex / AGY, etc.) | Terminal pane &amp; socket-API orchestration across CLI agents |
| **Multi-Account &amp; Quotas** | **Strength**: Embedded AGY multi-account OAuth + 5h/7d quota &amp; effort selection; managed Codex accounts &amp; Fast 2x; OpenCode native login &amp; Console usage | Uses each CLI's existing account | Bring Your Own Subscription per CLI | Uses each terminal/CLI's local login &amp; env |
| **Rules / Memory / Tools** | **Strength**: Configure once in DSH and bridge Skills, Mnemon memory &amp; allowlisted MCP tools on demand (lazy discovery + live revocation) | Managed separately per local CLI | Managed separately per local CLI | Managed separately per local CLI |
| **Isolation &amp; Review** | Kernel read-only sandbox + **dirty-workspace Git worktrees** + live SSE/steering + inline diff annotations + **owning-chat Smart Merge** | Parallel worktrees + inline diff annotations + Git/PR workflow | Automatic Git Checkpoints &amp; diff rollback | Community worktree plugins; terminal-centric review |
| **Where They Shine** | — | Slack / Linear / GitHub bots, native mobile app, SSH &amp; cloud VMs | Mobile approval on the go, broad CLI support, Tailscale / T3 Connect remote control | Ultra-lightweight Rust daemon, SSH detach/reattach, pure-terminal UX |
| **Best Fit For** | **DSH users who want one central brain to route across local agents, share rules/tools once, manage accounts &amp; quotas, and land verified worktree diffs in Web** | Developers wanting an all-in-one standalone desktop Agent IDE with mobile &amp; IM bots | Developers juggling many local CLIs who want cross-device remote control &amp; mobile approvals | Terminal power users upgrading `tmux` into an agent-aware multiplexer |

> **Quick takeaway:**  
> If you use DeepSeek Harness as your central workspace and want **one-time rule/tool setup, automatic multi-agent routing, multi-account/quota scheduling, and verified web diff review &amp; Smart Merge**, choose **DSH Octopus**. If you don't use DSH and want a standalone desktop IDE with mobile/Slack bots, check out **Orca** or **T3 Code**; if you live in the terminal, check out **Herdr**.

---

## 🧭 Key Features

### 1. Dispatch Center (DSH Left Sidebar)
Open **Dispatch Center** for 5 focused views covering the full workflow:
- **Workbench**: Launch parallel tasks directly, filter by *All / Running / Pending merge*, stream live SSE thinking/tool calls/command outputs, **Steer** live turns or **Enqueue** follow-ups, hand off across agents, review pure Git worktree diffs with line-level feedback to resume losslessly, and merge, Smart Merge, or discard safely.
- **Worktrees**: Inspect isolated checkouts, outstanding net changes, and cleanup eligibility.
- **Work style**: Choose the default mode for new sessions and configure write policy, agent permissions, reasoning effort, and worktree automation.
- **Agents &amp; accounts**: Enable Codex, AGY, and OpenCode; refresh detection; inspect models and connection health; manage accounts; edit advanced settings; and select shared DSH tools (AGY's main-chat tools are configured separately).
- **Scenario routing**: Choose which agents participate in automatic routing, assign primary and fallback models per category, inspect FrontierCode / Terminal-Bench benchmarks, and preview routes locally with saved settings.

### 2. `/octo` Slash Command in Any Chat
Check status or simulate routes without leaving your conversation:

```bash
/octo status              # Summary of routing policy, ready engines, and active runs
/octo runs                # List active and pending-merge local agent runs
/octo preview debugging   # Free local preview of who handles `debugging` and why
/octo doctor              # Force re-probe of local CLIs, OpenCode service, and account health
```

### 3. Seamless Main-Session Delegation Tools
Standard sessions delegate on request. Octopus Coordinator delegates proactively. Both use these tools:
- **`local_agent_delegate`**: Selects a local agent, model, effort, and account. Scouting and review default to read-only; development tasks follow the global write policy. On `resume_run_id`, request any extra `read_paths` again; handoffs stay read-only unless you explicitly transfer an eligible worktree.
- **OpenCode integration**: Signed-in models only, supporting [explicit dispatch, scenario routing, and automatic routing](#using-opencode). Read-only tasks can request `sharedContext: true` for scoped project/skills/Mnemon context and allowlisted MCP tools, or `skillName` for one standalone text skill; use `image_paths` in the original chat (with approval) or inline images in the Workbench for multimodal signed-in models.
- **`local_agent_worktree`**: Inspect, review, and Smart Merge isolated worktree changes from the owning chat.
- **`local_agent_status` / `local_agent_result` / `local_agent_cancel`**: Inspect live catalogs/quotas, read retained receipts by exact `runId` + `turn`, or stop background runs.

> An ACP stop is not a delivered answer, and a submitted task report is not acceptance. Always check the receipt for the exact `runId` and `turn` before merging. Use `node scripts/agy-readonly-metrics.mjs <turn-history-directory>` offline to summarize instrumented read-only AGY delivery rates without printing prompts, paths, commands, or account IDs. See the [receipt and metrics guide (中文)](docs/local-agent-delivery.zh.md).

---

## 🚀 Quick Start in 3 Minutes

### Step 1: Install the plugin

Requires DSH **`0.3.0-rc.2`** and Node.js `>=24`.

**DSH Web (recommended)**  
Go to **Plugins → Add plugin**, enter `dsh-octopus@3.0.1`, install and enable it. Restart DSH and refresh if prompted.

**CLI** (replace `web` with your target profile if needed)

```bash
dsh plugin --profile web add dsh-octopus@3.0.1
```

<details>
<summary>Build and link from a local checkout (for development)</summary>

```bash
npm ci
npm run build
dsh plugin --profile web add "link:$PWD"
```

</details>

> **Upgrading from 2.x**: Existing local routes are preserved. Legacy DSH-native targets are paused—reselect local targets in **Scenario routing**. Confirm or reselect signed-in `provider/model` IDs for any legacy OpenCode fallback.

### Step 2: Check your agents &amp; accounts

Open **Dispatch Center → Agents &amp; accounts**. You can keep your Codex CLI login or custom provider and your existing AGY accounts. Use **Manage accounts** for Codex or AGY, and **View providers** for OpenCode. Each agent has its own advanced settings.

- **Status unknown or stale?** Refresh detection or run `/octo doctor`. A model list alone cannot confirm authentication or remaining quota.
- **Program missing?** Verify installation on the DSH host. Leave paths blank for automatic detection, or set the command path in the agent's advanced settings (for AGY, the shortcut opens `agyBin`).
- **Draft vs. immediate changes**: Agent switches, command paths, routing, write policy, and shared tools share one draft and apply on Save (previews use saved settings). AGY engine settings save separately. **Account actions take effect immediately** and cannot be undone by discarding a draft.

#### Choose automatic routing and write permissions

In **Scenario routing → Agents in automatic routing**, check the enabled agents you want Octopus to choose from (`routing.localAgents.agents.<id>.autoParticipate`) and save. Codex and AGY participate by default; OpenCode defaults to off so signed-in models do not incur unintended subscription or billing usage. Unchecking an agent still allows explicit dispatch, manual Workbench runs, and saved primary/fallback rules.

Codex, AGY, and OpenCode all follow the single global file write policy in **Work style** (read-only by default). Writes require a writable main session; code review and scouting default to read-only.

#### Using OpenCode

1. Run the official Linux x64 OpenCode CLI and service at the same version (**2.5.0 or 2.5.1**) under the DSH user and sign in through OpenCode. Enable OpenCode in **Agents &amp; accounts** and save.
2. Choose the full `provider/model` in **Scenario routing**. Anonymous public models and legacy account bindings are retired; obsolete routes require selecting a signed-in model and are never auto-substituted with paid models.
3. Select **Work style** to control writes. Models marked **Supports edits** can edit multiple files and run checks in an offline copy (sharing ignored root `node_modules` read-only by default); only verified changes reach the worktree or current checkout. Use **Smart merge** for worktrees; direct follow-ups verify previous outputs before proceeding.

> OpenCode and the selected provider may retain project content. Review the [OpenCode guide (中文)](docs/opencode.zh.md) before enabling automatic dispatch.

<details>
<summary>Codex accounts</summary>

- **Codex** prefers your local CLI when accounts are equally suitable. To add a separate ChatGPT account, enter the device code only on OpenAI's sign-in page; credentials are stored separately without touching your CLI login. Enabled accounts participate in automatic selection; wait until idle before editing, and note that removing an account deletes its local credentials and Codex sessions.
- **Can't add a Codex account?** Managed storage must live outside project folders. When embedded AGY is enabled, Linux `bwrap` is required to isolate that storage; close any unisolated AGY session before retrying. Using your local Codex CLI requires no managed account.

</details>

**Fill empty scenarios** skips groups with an existing primary, fallback, or incompatible effort. **Preview replacements** shows model, account, and effort changes before updating the draft; save to apply.

### Step 3: Start collaborating

- **Delegate in chat**: Ask explicitly, for example “Delegate this investigation to a local agent.” For proactive delegation, select the Octopus Coordinator preset before sending a new session’s first message.
- **Dispatch directly in Workbench**: Launch parallel tasks, steer live runs, review pure diffs, and land verified changes via **Smart merge**. Preview local routing anytime in **Scenario routing**.

<details>
<summary><strong>Workbench inputs &amp; migration from legacy plugins</strong></summary>

- **Workbench inputs**: Start, resume, enqueue, and steer accept inline `images` on compatible executors (OpenCode supports inline images on new Workbench tasks and single-PNG approval in chat; handoffs accept text only). Workbench rejects file-based `image_paths` and extra `read_paths`—use the chat delegation tool on supported executors when needed. Start, resume, and handoff accept `requireTaskReport`, `accountId`, and AGY-only `approvalPolicy` (plus snake_case aliases); resume keeps the original account and cannot relax approval; queue actions reject these options.
- **Upgrading from `dsh-team-router`**: Configuration row ID is `octopus`, package name is `dsh-octopus`, and new runs live in `~/.dsh/storages/octopus/` (legacy history is not auto-migrated).
- **Coexisting with standalone `@morsewayne/dsh-agy-acp`**: `dsh-octopus` includes the full embedded AGY engine and multi-account console reusing `~/.dsh/agy-acp/`. Disable `@morsewayne/dsh-agy-acp` before enabling `dsh-octopus` for the single-plugin setup; if both remain enabled, `dsh-octopus` automatically yields AGY registrations to avoid conflicts.

</details>

---

## 🔀 Task Routing &amp; Architecture

```text
Chat or Workbench → Scenario & Benchmark Routing → Account / Permission / Tool Checks → Sandboxed / Worktree Execution → Receipt Review & Smart Merge
```

DSH Octopus ships with **13 built-in task categories** spanning product engineering, quality &amp; delivery, analysis &amp; communication, and general fallbacks, plus custom category extensions:

<p align="center">
  <img src="docs/images/categories-overview.en.svg" alt="Overview of 13 built-in task categories and custom templates" width="100%" />
</p>

In **Dispatch Center → Work style → Default mode for new sessions**, select Standard or Octopus Coordinator. The choice saves immediately to DSH, independently of other unsaved settings. If another DSH preset is the default, Octopus displays its name without replacing it.

Use **Switch only this session** to change a blank session without changing the default. Once a session starts, its mode is locked. Start a new session in the selected mode instead. Legacy V3 delegation preferences round-trip but no longer select a role.

- **Standard** keeps your development tools and delegates only on request by default. Automatic routing selects an executor once you delegate.
- **Octopus Coordinator** plans, spot-checks, delegates and reviews. Agents do bulk research read-only and edits in isolated worktrees. Plan mode blocks write tasks and integration. An AGY lead requires reverse MCP and strict role checks. Use `/octo doctor` for diagnostics.

Use `request_review`, then `inspect`, `diff` and `file_diff` to review pinned changes. **When automatic integration is off, review does not grant permission to publish.** Start Smart Merge in the workbench to authorize it. Use `integrate` to check and publish to local `main`. Long checks run in the background. After an interruption use `status` on the original tasks instead of resubmitting. No applicable checks does not mean tests passed. The coordinator cannot push to a remote.

An AGY coordinator also requires the embedded engine, Linux `bwrap` and a separate managed account with file-backed credentials. It does not fall back to ordinary AGY if isolation is unavailable. This requirement does not apply to standard sessions or delegated workers.

### Benchmark board and open routing

In **Dispatch Center → Scenario routing**, expand benchmarks to refresh either official source manually:
- **Terminal-Bench**: Resolves the current commit, reads its submission tree at that revision, selects leaderboard `4-1-0` from file contents, and reports skipped unattributable submissions; costs cover the entire evaluation;
- **FrontierCode**: Uses the weighted main score for each harness, model, and effort across 132 tasks; costs are per task.  
([Terminal-Bench submissions](https://github.com/harbor-framework/terminal-bench/tree/main/leaderboard/submissions) · [FrontierCode data](https://cognition.com/data/frontier-code-2.0/data.json))

Validated summaries and source URLs are cached atomically per source under `<stateDir>/benchmarks/`. Opening the board or dispatching reads the cache; failed refreshes preserve the last successful snapshot across restarts (first use starts empty; concurrent refreshes deduplicate with up to 8 parallel fetches and a 2-minute timeout).

**Without a model pin**, Octopus routes via local scenario rules or automatic participants, reporting blockers without resubmitting started tasks:
- **FrontierCode** informs repository implementation work in the development group; **Terminal-Bench** informs terminal work in development and debugging; review, architecture, visual, and writing tasks keep scenario presets;
- Among at least two exact suite/agent/model/effort matches, only a measured leader whose lead over every comparator exceeds **2 percentage points plus the sum of reported confidence half-widths** moves to the front; missing or ambiguous scores never count as zero. Capability Atlas and Artificial Analysis remain model-level references.

---

## 🛠️ Development &amp; References

### Local commands

```bash
npm install
npm run test:fast                    # Daily routing, settings, permission and state checks
npm run test:focus -- routing        # Match one or more filename fragments
npm run test:focus -- opencode-dispatch-ui.test.ts  # Exact file
npm run test:integration             # Remaining tests, including host, Git and CLI fixtures
npm test                             # All Node tests
npm run typecheck                    # TypeScript typecheck
npm run build                        # Build server and Web client into lib/
npm run check                        # Build and run all Node tests
npm run test:ui                      # Browser checks with local DSH Web and Chromium
```

Use `npm run test:focus -- routing --list` to preview matching files. Multiple matches run once per file. New suites enter the integration tier by default; fast suites share one process and must restore mocks. Run `npm run check` before committing; host upgrades and releases also use [offline CLI, browser and packed-host checks](docs/ARCHITECTURE.md#宿主兼容性验证).

### Architecture &amp; documentation
- [Plugin Marketplace Detail Page (docs/DETAIL.md)](docs/DETAIL.md)
- [OpenCode setup, routing and write policies (中文)](docs/opencode.zh.md)
- [Local Agent Delivery Receipts &amp; Metrics (中文)](docs/local-agent-delivery.zh.md)
- [Architecture Overview (docs/ARCHITECTURE.md)](docs/ARCHITECTURE.md)
- [DSH Octopus Workbench Architecture (docs/architecture/dsh-octopus.md)](docs/architecture/dsh-octopus.md)
- [Cordis Patch Manifest (cordis.patch.yml)](cordis.patch.yml)

---

## 📄 License

Released under the [MIT License](LICENSE).

### Agent sessions

Open **Sessions** in the workbench to search Octopus records by project, agent, title, model or ID. Select a title to view retained history. Restore archived sessions before continuing. The original account, workspace and permission checks still apply.

Codex receives the short task title with a default 🐙 prefix. Set or clear the prefix in advanced agent settings. Direct dispatch accepts an optional title and otherwise uses the first line of the goal. Continuing a thread preserves its name. Sync reads the Codex name or fills a missing one. Use Rename to overwrite it. Desktop links require a registered local app and the default account.

Archive locally or explicitly include Codex. Native archive can affect child threads, while restore affects only the selected thread. AGY and OpenCode management is local. Deleting a local record removes its Octopus history and attachments, preserving native threads and Git files. Resolve active worktrees first.

With persistent storage, bound, renamed or archived sessions beyond the 40 recent runs load on demand. These records and attachments use disk until removed. Existing per-run limits still apply (32 turn results and 240 transcript items). Only recorded bindings are used. Previously purged sessions cannot be recovered by scanning private history.
