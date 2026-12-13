<div align="center">

<img src="docs/images/hero-banner.en.svg" alt="DSH Octopus — One brain, many specialized tentacles for DeepSeek Harness" width="100%" />

<p>
  <strong>English</strong> · <a href="README.zh.md">简体中文</a>
</p>

<p>
  <a href="https://www.npmjs.com/package/dsh-octopus"><img src="https://img.shields.io/badge/version-2.1.0-547DAE?style=flat-square" alt="Version 2.1.0" /></a>
  <img src="https://img.shields.io/badge/DSH-0.2.3--alpha.4-3B8276?style=flat-square" alt="DSH Compatibility" />
  <img src="https://img.shields.io/badge/Node.js-%3E%3D24-6E9B90?style=flat-square" alt="Node.js >=24" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-7889B6?style=flat-square" alt="MIT License" /></a>
</p>

<p>
  <strong>One brain, many tentacles — the multi-agent Dispatch Center &amp; workbench for DeepSeek Harness (DSH).</strong><br />
  Coordinate DSH native subagents, Codex CLI, Antigravity (AGY) and OpenCode in one workspace.
</p>

<p>
  <a href="#-why-dsh-octopus">Why Octopus</a> ·
  <a href="#-how-it-compares-orca-t3-code-herdr">Comparison</a> ·
  <a href="#-key-features">Features</a> ·
  <a href="#-quick-start-in-3-minutes">Quick Start</a> ·
  <a href="#-task-routing--architecture">How It Works</a> ·
  <a href="#-development--references">Development</a>
</p>

</div>

---

## 🎯 What Is DSH Octopus?

Every AI coding agent has its own sweet spot:

- **Codex CLI** excels at deep engineering refactors, complex debugging, rigorous code reviews, and high-speed terminal execution;
- **Antigravity (AGY)** shines across frontier multi-model workflows (Gemini / Claude), visual &amp; frontend tasks, broad repository discovery, and flexible multi-account scheduling;
- **OpenCode** can start with a free keyless model. You can also view native providers, route tasks by scenario or enable isolated code edits.
- **DSH native subagents &amp; Agent Teams** excel at direct API channel routing, structured team delegation, and persistent host context.

**DSH Octopus does not treat local agents as a workaround — it brings them together so each agent contributes its native strengths under one unified DSH brain.**

You describe the task in DSH, and **DSH Octopus** handles the rest:
1. Chooses an executor, model and reasoning effort using available account and quota information.
2. Shares only the DSH context and tools supported and authorized for that turn.
3. Applies the configured write policy and the permissions of the owning session.
4. Brings results back to the **Dispatch Center** where you inspect line-by-line diffs, leave inline feedback to continue the same session, and safely merge or discard.

---

## ✨ Why DSH Octopus?

### 1. Coordinate each agent's strengths instead of working in silos
Use the same Dispatch Center for Codex CLI, the embedded AGY engine, OpenCode and DSH native subagents. Choose a model for a single task, save a primary and fallback for a scenario, or let Octopus choose among eligible agents.

### 2. Share DSH tools with Codex and AGY
Maintaining separate prompts, Skills, web/image readers, and MCP servers across multiple CLIs gets old fast.  
Codex and AGY receive only the DSH tools available and permitted at the start of each turn. Saving a narrower selection or turning off sharing blocks new calls and withholds pending results, including on-demand tools. Re-enabling a tool takes effect on the next turn. Previously delivered content and directory access remain available for the current turn.

### 3. Scenario routing and quota-aware account selection
AGY tracks 5-hour and 7-day quota windows by model group across accounts.
- **Scenario routing** checks model support, task requirements and the account information each agent reports.
- **Saved effort** helps choose among eligible accounts for the same model. If the preferred account supports only `low` and another supports the saved `high`, Octopus picks the latter. If no eligible account can supply the saved effort, the route summary explains the fallback and shows the actual effort. Auto keeps its usual account order.
- **Automatic retries** can switch accounts only on an unpinned new task if the adapter confirms that the account rejected the model or effort before the first prompt was sent. If you specify an effort for one task, Octopus must honor it.

### 4. Kernel-level confinement and clean dirty-workspace Git worktrees
- **Read-only tasks stay strictly read-only**: Discovery (`scout`) and `code-review` default to read-only execution; confined AGY read-only turns run inside a read-only sandbox that blocks out-of-workspace reads, symlink escapes, `.env` secrets, writes, and shell execution;
- **Worktree baselines** start at committed HEAD. Compatible agents can also copy uncommitted edits when you enable that option. OpenCode native worktrees require it to stay off.
- **Tight human-in-the-loop review**: Stream live thinking and tool calls over SSE, annotate specific diff lines to resume the exact session losslessly, then merge or discard with one click.

### 5. Lightweight native Web plugin—no heavy desktop app, no editor lock-in
Lives directly inside the DSH Web sidebar as **Dispatch Center** with 4 flat views and the `/octo` chat command. Keep using whatever editor you love, and monitor runs or review diffs from any browser.

---

## ⚖️ How It Compares: Orca, T3 Code, Herdr

Several great open-source tools exist for multi-agent coding. Each optimizes for a different workflow—here is an objective comparison to help you choose:

| Dimension | **DSH Octopus** | **[Orca](https://github.com/stablyai/orca)** | **[T3 Code](https://github.com/pingdotgg/t3code)** | **[Herdr](https://github.com/herdrdev/herdr)** |
| :--- | :--- | :--- | :--- | :--- |
| **Core Positioning** | **DSH-native multi-agent Dispatch Center** (plugin) | Standalone open-source Agent Desktop IDE | Cross-device Coding Agent control plane | Agent-native `tmux` replacement &amp; terminal runtime |
| **Form Factor** | Embedded in DSH Web sidebar; zero extra desktop app | Electron desktop app + native mobile app | Desktop / Web / Mobile apps + remote relay | Rust background daemon + terminal panes |
| **Routing &amp; Coordination** | **Strength** in automatic delegation from chat and scenario routing across Codex / AGY / OpenCode / DSH | Manual or coordinator-driven task splitting across parallel worktrees | Unified UI to manually pick &amp; drive multiple local CLIs (Claude / Codex / AGY, etc.) | Terminal pane &amp; socket-API orchestration across CLI agents |
| **Multi-Account &amp; Quotas** | **Strength**: Embedded AGY multi-account OAuth, 5h/7d quota tracking &amp; smart selection; Codex Fast 2x toggle | Uses each CLI's existing account | Bring Your Own Subscription per CLI | Uses each terminal/CLI's local login &amp; env |
| **Rules / Memory / Tools** | **Strength**: Configure once in DSH and bridge Skills, memory &amp; MCP tools on demand to local CLIs | Managed separately per local CLI | Managed separately per local CLI | Managed separately per local CLI |
| **Isolation &amp; Review** | Read-only sandbox + **dirty-workspace Git worktrees** + live SSE stream, inline diff annotations &amp; safe merge | Parallel worktrees + inline diff annotations + Git/PR workflow | Automatic Git Checkpoints &amp; diff rollback | Community worktree plugins; terminal-centric review |
| **Where They Shine** | — | Slack / Linear / GitHub bots, native mobile app, SSH &amp; cloud VMs | Mobile approval on the go, broad CLI support, Tailscale / T3 Connect remote control | Ultra-lightweight Rust daemon, SSH detach/reattach, pure-terminal UX |
| **Best Fit For** | **DSH users who want one central brain to route across agents, share rules/tools once, manage multi-account quotas, and review worktree diffs in Web** | Developers wanting an all-in-one standalone desktop Agent IDE with mobile &amp; IM bots | Developers juggling many local CLIs who want cross-device remote control &amp; mobile approvals | Terminal power users upgrading `tmux` into an agent-aware multiplexer |

> **Quick takeaway:**  
> If you use DeepSeek Harness as your central workspace and want **one-time rule/tool setup, automatic multi-agent routing, AGY multi-account quota scheduling, and clean web diff review**, choose **DSH Octopus**. If you don't use DSH and want a standalone desktop IDE with mobile/Slack bots, check out **Orca** or **T3 Code**; if you live in the terminal, check out **Herdr**.

---

## 🧭 Key Features

### 1. Dispatch Center
Once enabled, open **Dispatch Center** from the DSH left sidebar:

- **Workbench**: Launch parallel tasks directly, filter by *All / Running / Pending merge*, follow live SSE transcripts (thinking, tool calls, command outputs), review Git worktree diffs, send line-level feedback to resume the same session, and merge or discard safely.
- **Worktrees**: Inspect isolated checkouts, outstanding changes and cleanup eligibility.
- **Work style** sets delegation, file write policy, agent permissions, reasoning effort and worktree automation.
- **Agents &amp; accounts** lets you enable Codex, AGY and OpenCode, refresh detection, inspect models, manage accounts and choose shared DSH tools. AGY’s main-chat tools have separate settings.
- **Scenario routing** controls which agents participate in automatic routing, channel priority and primary and fallback models. You can also check benchmarks and preview routes with saved settings.

### 2. `/octo` Slash Command in Any Chat
Check status or simulate routes without leaving your conversation:

```bash
/octo status              # Summary of routing policy, ready engines, and active runs
/octo runs                # List active and pending-merge local agent runs
/octo preview debugging   # Free local preview of who handles `debugging` and why
/octo doctor              # Force re-probe of local CLIs and AGY account health
```

### 3. Seamless Main-Session Delegation Tools
Your lead assistant calls these automatically based on your delegation mode:
- **`local_agent_delegate`**: Selects a local agent, model, effort and account. Scouting and review default to read-only; development tasks follow the write policy. On `resume_run_id`, request any extra `read_paths` again. Handoffs are read-only unless you explicitly transfer an eligible worktree to the next agent.
- **OpenCode** supports one-off requests, saved routes and [opt-in automatic routing](#using-opencode). In the original chat, an approved keyless read-only turn can use `sharedContext: true` to look up projected code, repository docs, project Mnemon documents and memories, standalone skills and Team tasks. Only authorized sources are available. `requiresMcpBridge` alone requests Team queries.
- **Separate approvals** apply to `fork_run_id`, which resends the original conversation, and `worktree: true` with one `editPaths` entry, which creates a single-file proposal for review or discard. Neither can be combined with shared context. No production image model has been approved.
- **One DSH skill for OpenCode**. Keep the skill in DSH. With global sharing and **DSH skills** enabled, ask the lead to use `local_agent_delegate` with `"agent": "opencode"` and one exact `skillName`, or name it again on a bound `resume_run_id`. Choose a model-visible, standalone text guide up to 16 KiB. No folders, scripts, attachments or MCP access travel with it. Check the skill name and model before approving the one-time export to OpenCode Zen. Denial stops the task. Omitting the name skips injection, but text already in conversation history cannot be recalled and may be used again.
- Team leads use `octopus_delegate`, `octopus_status`, and `octopus_cancel` to start, inspect, and cancel routed team tasks.
- **`smart_subagent`**: Select an eligible local agent or DSH subagent using scenario rules, current permissions and task requirements.
- **`local_agent_status` / `local_agent_result` / `local_agent_cancel`**: Inspect live catalogs/quotas, read retained turn outputs, or stop background runs.

Read the settlement receipt for the exact `runId` **and** `turn`: an ACP stop is not a delivered answer, and a submitted task report is not acceptance. Check the evidence and remaining gaps before merging. The offline `node scripts/agy-readonly-metrics.mjs <turn-history-directory>` command groups instrumented read-only AGY turns by peer version without printing prompts, paths, commands or account IDs. See the [receipt and metrics guide (中文)](docs/local-agent-delivery.zh.md).

---

## 🚀 Quick Start in 3 Minutes

### Step 1: Install the plugin

**DSH Web (recommended)**  
Go to **Plugins → Add plugin**, enter `dsh-octopus@2.1.0`, install and enable it. Restart DSH and refresh if prompted.

**CLI** (replace `web` with your target profile if needed)

```bash
dsh plugin --profile web add dsh-octopus@2.1.0
```

### Step 2. Check your agents

Open **Dispatch Center → Agents &amp; accounts**. You can keep your Codex CLI login or custom provider and your existing AGY accounts. Use **Manage accounts** for Codex or AGY. For OpenCode, use **View providers**. Each agent has its own advanced settings.

- **Status unknown or stale?** Refresh detection or run `/octo doctor`. If identity is still unknown, check the CLI login or AGY account. A model list alone cannot confirm authentication or quota.
- **Program missing?** Check the installation on the DSH host. Leave paths blank for automatic detection. Edit the command path in the selected agent’s advanced settings. For AGY, the path shortcut opens the engine’s existing `agyBin` setting.
- **What needs saving?** Agent switches, command paths, routing, write permissions and shared tools share a draft. Previews use saved settings. Reloading clears unsaved edits. Save AGY engine settings separately. **Account actions take effect immediately.** Discarding a draft cannot undo them.

#### Choose automatic routing and write permissions

In **Scenario routing → Agents in automatic routing**, check the enabled agents you want Octopus to choose from. Save to apply. Codex and AGY participate by default. OpenCode requires opt-in and a verified free keyless model. The setting is `routing.localAgents.agents.<id>.autoParticipate` for `codex`, `agy` and `opencode`.

Uncheck an agent to exclude it from automatic selection, automatic fallback and suggested scenario fills. Suggestions use the draft. You can still name the agent, choose it for a manual task or set it as a scenario primary or fallback. Saved routes and account pins stay in place. Channel priority and third-party adapter policies are unchanged.

Under **Work style**, Codex and AGY follow the global file write policy. OpenCode requires separate permission for each write mode. Switching modes grants no new permission. A previous grant applies again when its mode is selected. Uncheck it and save to revoke it even while inactive. The main session must allow writes. Code review and scouting default to read-only.

#### Using OpenCode

OpenCode starts disabled. These steps describe the current source tree. An older installation may lack some controls.

1. On the DSH host, use the [official OpenCode 2.5.1 Linux x64 executable](https://github.com/anomalyco/opencode/releases/tag/v2.5.1) with Bubblewrap and socat. Under **Agents & accounts → OpenCode**, enable it, save, then choose **Refresh detection → Models eligible for Octopus dispatch**. Leave the path blank if detected. You can start with a free keyless model without adding an account.
2. Ask “List the free keyless OpenCode models and show which can edit files.” The lead can refresh `local_agent_status`. Use the full `provider/model` ID for an exact choice. In **Scenario routing**, search by provider or model, select a primary or fallback and save. Keyless routes omit `accountId`.
3. For automatic selection, check **OpenCode** under **Scenario routing → Agents in automatic routing**, save and try `/octo preview code-review`. Only available, confirmed free keyless models qualify. Existing settings keep this off. Saved routes still take precedence.

**To use a provider you signed into in OpenCode**, open **Agents & accounts → OpenCode** as the DSH owner. The settings page and API must share an origin. You can use HTTPS or HTTP on a trusted LAN. Read the provider list, choose which providers may receive tasks and review history retention and potential charges. The official 2.5.1 Linux x64 service must be running under the same user. Sign in and switch accounts in OpenCode. Keep keys out of Octopus.

Select the exact `provider/model` for a read-only task or a saved scenario route. For example, ask “Have OpenCode review the import logic using `google-ai-plan/gemini-4-neon`” if it appears in your catalog. Automatic use of a signed-in provider requires separate consent for one provider. The free keyless switch cannot grant it. Reauthorize after the host reloads.

**To send one text request**, enable and save OpenCode first. Search the native catalog for a full `provider/model` ID. Eligible built-in Google, DeepSeek, Groq and Mistral models show **One-time text** when OpenCode manages their API keys. Review the exact text and model, then explicitly accept internal retries and potential charges before sending. OpenCode chooses the current login. It may retry up to three times. Stopping cannot recall a sent request.

One-time text sends no project files, tools or conversation history and grants no dispatch rights. Use a native task for Google AI Ultra. A Google API key with the same model name is not a substitute for a subscription.

**To edit files**, use a local session with write access to the Git repository. The current catalog must confirm a free keyless Chat Completions model with tools (`openCode.nativeChat`). Responses models do not qualify. Both write switches start off. In **Work style**, choose the global policy, check the matching permission in the OpenCode row and save.

| Goal | Policy and OpenCode switch | Result |
| --- | --- | --- |
| Review changes first | **Isolated branch (Worktree)** + **Allow native edits and local checks in managed worktrees** | Review the diff, continue in the same worktree or use **Smart merge** for review and independent checks. |
| Update the current checkout | **Direct workspace write** + **Allow validated edits to the current checkout** | The host publishes validated edits from a temporary copy as unstaged changes. Each turn needs a new task. |

Project content may reach the selected provider. Read-only requests stay read-only. See the [OpenCode guide (中文)](docs/opencode.zh.md) for sandbox requirements and recovery.

<details>
<summary>Codex accounts and legacy OpenCode bindings</summary>

- **Codex** prefers your CLI when accounts are equally suitable. For a separate ChatGPT login, enter the device code only on OpenAI’s sign-in page. Codex stores the credentials separately. Your CLI login stays unchanged. Enabled accounts can take new tasks automatically. Wait until an account is idle before editing it. Removing it deletes its local credentials and Codex sessions.
- **Can’t add a Codex account?** Keep managed storage outside project folders. When embedded AGY is enabled, the system must support Linux `bwrap` to isolate that storage. If an existing AGY session is using an unisolated environment, finish your work and close it before retrying. Using your existing Codex CLI does not require adding an account.
- **Legacy OpenCode bindings** appear under **View providers → Manage legacy bindings**, including disabled entries. They keep the original CLI and credential checks, independent of the current OpenCode sign-in. Select the exact binding and full model ID for a task or scenario. For chat, use the `accountId` from `/octo doctor`. Never paste a key into chat. A resume keeps its original binding. Disabling or removing a binding stops active turns. Removal is permanent and leaves the provider’s own configuration and login intact.
- **Paid Zen models** require explicit consent for each binding and model, up to 16 models for 24 hours with no spending cap. Each turn, including a resume, requires the exact pair or a matching saved route. You can revoke consent at any time. Unknown Zen prices block use. Legacy static providers keep their original scope and full IDs such as `studio/org/alpha`.

One isolated 2.5.1 check found 13 keyless models and 74 additional paid entries in a synthetic Zen catalog. Counts vary. The additional entries are billing candidates only for enabled legacy Zen bindings. They do not establish access, quota or current prices.

</details>

Use **Work style** for delegation, write access and effort. Set channel priority and fallback models in **Scenario routing**. This window shares a draft across the workbench, inline settings and plugin details. Authorize DSH models separately in DSH’s subagent settings.

**Fill empty scenarios** skips groups with a primary, a fallback or an incompatible effort. **Preview replacements** shows model, account and effort changes. Confirm to update the draft, then save to use the new rules.

### Step 3: Start collaborating
- **Delegate naturally in chat**: Ask your lead assistant to investigate, build, refactor, or review—it automatically routes to the best-fit local agent or DSH subagent and brings results back.
- **Dispatch directly in Workbench** to start parallel tasks and review changes. To preview local execution first, open **Scenario routing**.

**Workbench inputs.** Start, resume, enqueue and steer accept inline `images` on compatible executors. OpenCode accepts text only. Handoffs cannot carry images. Use the chat delegation tool for `image_paths` or extra `read_paths` on a supported executor. Workbench rejects both kinds of path. Start, resume and handoff accept `requireTaskReport`, `accountId` and AGY-only `approvalPolicy`, including their snake_case aliases. Resume keeps the original account and cannot relax approval. Queue actions reject these options.

<details>
<summary><strong>Migrating from legacy <code>dsh-team-router</code> or standalone <code>@morsewayne/dsh-agy-acp</code></strong></summary>

- **Upgrading from `dsh-team-router`**: Use the configuration row ID `octopus` and package name `dsh-octopus`. New runs use `~/.dsh/storages/octopus/`. History in the previous storage directory is not migrated.
- **Coexisting with `@morsewayne/dsh-agy-acp`**:
  - `dsh-octopus` includes a full embedded AGY engine and multi-account console that reuses existing accounts in `~/.dsh/agy-acp/`;
  - To switch to the single-plugin setup, disable `@morsewayne/dsh-agy-acp` before enabling `dsh-octopus`;
  - If both plugins are enabled at the same time, `dsh-octopus` automatically yields AGY provider/tool/command registrations so there are no conflicts.

</details>

---

## 🔀 Task Routing &amp; Architecture

<p align="center">
  <img src="docs/images/routing-flow.en.svg" alt="DSH Octopus routing and execution workflow diagram" width="100%" />
</p>

DSH Octopus ships with **13 built-in task categories** spanning product engineering, quality &amp; delivery, analysis &amp; communication, and general fallbacks, plus custom category extensions:

<p align="center">
  <img src="docs/images/categories-overview.en.svg" alt="Overview of 13 built-in task categories and custom templates" width="100%" />
</p>

Switch freely between **3 delegation modes** depending on how proactive you want your lead assistant to be:

<p align="center">
  <img src="docs/images/delegation-modes.en.svg" alt="Comparison of three delegation modes: Passive, Specialist-first, Orchestrator" width="100%" />
</p>

### Benchmark board and open routing

In **Dispatch Center → Scenario routing**, expand benchmarks to refresh either source manually. Each Terminal-Bench refresh resolves the current commit and reads its submission tree at that revision. The board selects leaderboard `4-1-0` from the file contents and reports submissions skipped for an unattributable agent or model. FrontierCode uses the weighted main score for each harness, model and effort on 132 tasks. Terminal-Bench costs cover the entire evaluation. FrontierCode costs are per task. [Terminal-Bench submissions](https://github.com/harbor-framework/terminal-bench/tree/main/leaderboard/submissions) · [FrontierCode data](https://cognition.com/data/frontier-code-2.0/data.json)

The host stores validated summaries and source URLs under `<stateDir>/benchmarks/`, one atomic snapshot per source. Opening the board or dispatching a task reads the cache. A failed refresh shows its error and retains the last successful snapshot, including after restart. First use starts empty. Manual imports share concurrent requests for the same source, allow up to eight concurrent submissions and time out after two minutes.

**When no model is specified** uses the saved local-first or DSH-first preference for open choices. Explicit routes and Team task ownership retain their existing dispatch boundaries. A channel change requires a confirmed pre-start exclusion. Account quota, supported effort, task capabilities and declared tools are checked at dispatch. The board previews a routine text task with the current effort policy and known grants. Filling the table edits the draft.

FrontierCode informs repository implementation work in the development group. Terminal-Bench informs terminal work in development and debugging. Review, architecture, visual and writing tasks use scenario presets. All eligible combinations with an exact suite, agent, model and actual effort match are compared, even if an earlier candidate has no score. With at least two matches, only the measured leader can move to the front: its lead over every comparator must exceed two percentage points and the sum of their reported confidence half-widths. Otherwise the preset order stands. Missing or ambiguous scores never count as zero; every candidate other than a promoted leader keeps its relative order. Capability Atlas and Artificial Analysis remain model-level references.

---

## 🛠️ Development &amp; References

### Local commands

```bash
npm install
npm run typecheck   # TypeScript typecheck
npm test            # Run unit and integration test suite
npm run build       # Build server and Web client bundles to lib/
npm run check       # Run typecheck + test + build together
```

### Architecture &amp; documentation
- [OpenCode setup, routing and write policies (中文)](docs/opencode.zh.md)
- [Architecture Overview (docs/ARCHITECTURE.md)](docs/ARCHITECTURE.md)
- [DSH Octopus Workbench Architecture (docs/architecture/dsh-octopus.md)](docs/architecture/dsh-octopus.md)
- [Cordis Patch Manifest (cordis.patch.yml)](cordis.patch.yml)

---

## 📄 License

Released under the [MIT License](LICENSE).
