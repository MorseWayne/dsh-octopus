![DSH Octopus — One Coordinator. Many Local Agents. Zero Chaos.](docs/images/hero-banner.en.svg)

<p align="center">
  <strong>English</strong> · <a href="README.zh.md">简体中文</a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/dsh-octopus"><img src="https://img.shields.io/npm/v/dsh-octopus?style=flat-square&color=547DAE&label=npm" alt="npm version" /></a>
  <a href="https://github.com/MorseWayne/dsh-octopus/tree/v3.13.0"><img src="https://img.shields.io/badge/release-v3.13.0-3B8276?style=flat-square" alt="Release v3.13.0" /></a>
  <img src="https://img.shields.io/badge/DSH-0.4.1--alpha.1-6E9B90?style=flat-square" alt="DSH 0.4.1-alpha.1" />
  <img src="https://img.shields.io/badge/Node.js-24.22.3%2B%20%7C%2026.13.1%2B-6374A8?style=flat-square" alt="Node.js 24.22.3–24.x or ≥26.13.1" />
  <img src="https://img.shields.io/badge/platform-Linux%20only-8C5A5A?style=flat-square" alt="Linux only" />
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-7889B6?style=flat-square" alt="MIT License" /></a>
</p>

**Turn DeepSeek Harness (DSH) into a multi-agent control plane — orchestrate Codex CLI, embedded Antigravity (AGY), and OpenCode across isolated Git worktrees in one web workbench.**

[Install](#install) · [Architecture](#architecture) · [Why DSH Octopus?](#why-dsh-octopus) · [Try It in 30 Seconds](#try-it-in-30-seconds) · [Docs & References](#docs--references)

---

## Install

1. **DSH Plugin Market** — Open **Plugins** in DSH, search **DSH Octopus**, and click install.
2. **npm CLI** — Install on the machine running DSH (replace `web` with your profile if needed):
   ```bash
   dsh plugin --profile web add dsh-octopus
   ```

> **Requirements:** Linux host (or WSL2) · Node.js 24.22.3–24.x or ≥26.13.1 · DSH `0.4.1-alpha.1`
>
> Use Octopus `3.9.0` with DSH `0.4.0-alpha.2` or `3.8.4` with `alpha.1`. After upgrading, you can review older tasks whose original session cannot be verified. Start a new task to continue that work.

Enable the plugin, restart DSH if prompted, then open **Dispatch Center → Agents & accounts** to enable any configured local agent (`Save changes → Refresh detection`).

---

## Architecture

![DSH Octopus 4-Layer Architecture Overview](docs/images/architecture-overview.en.svg)

*Four decoupled layers connect the DSH Web Workbench, host routing and `16 KiB` tool-exposure control, `bwrap` / reverse-MCP guardrails, and isolated agent worktrees.*

---

## Why DSH Octopus?

| Pillar | What You Get |
| --- | --- |
| **Smart Multi-Agent Routing** | Dispatch across Codex CLI, embedded AGY, and OpenCode (ACP) with 13+ scenario categories, dry-run route previews, and unified DSH/AGY adaptive tool exposure (`16 KiB` soft budget). |
| **Parallel Isolated Worktrees** | Split fixes and tests into independent Git worktrees, inspect side-by-side diffs with line comments, and land verified changes in a single squash commit via **Batch merge**. |
| **Event-Driven Async Flow** | Launch parallel background runs and yield immediately without blocking chat; steer mid-run, receive `wakeOnResult` notifications, and hold **Goal** mode boundaries with zero extra rounds. |
| **Defense-in-Depth Guardrails** | Linux `bwrap` confinement, Codex native Auto-review, step-identity reverse MCP bridge checks, `requiresStrictReadOnly` filtering, and Plan-mode enforcement. |

---

## Async Coordinator Workflow

![Event-Driven Asynchronous Coordinator Workflow](docs/images/coordinator-workflow.en.svg)

*Describe a goal once: Octopus splits read-only scouts and parallel write worktrees, streams live diffs to the Workbench, and lets you squash-merge or discard atomically.*

---

## Try It in 30 Seconds

Check agent readiness and dry-run route selection without spending inference tokens:

```text
/octo status
/octo preview scout
```

Then paste this prompt into your project chat to run a zero-edit investigation:

> Use Octopus to delegate a read-only investigation (`scout`) to a local agent. Find out why requests keep retrying after a login expires. Cite files and lines, give reproduction steps, and separate evidence from hypotheses. Don't run commands or edit files.

Open **Dispatch Center → Workbench** to inspect the selected agent, tool calls, and delivery receipt. Switch from **Current** to **All** to find recent closed tasks that haven’t been archived.

---

## Follow tasks in the main chat

- Expand **Agent collaboration** above the composer and select a task. Its turn, access mode, checkout summary, recent commands and report appear on the right when available. Worker-reported test counts are labeled separately.
- Completed tasks remain available after the coordinator receives the results. When all work settles, the list folds into one line. Select **×** to hide the recap on this page or send your next message to clear it. Running tasks, questions and pending reviews stay accessible.
- **Move to sidebar** moves the list out of the composer. Select a task to return the list below the conversation and show the selected details alongside it. Narrow windows reuse a temporary tab.
- **Awaiting coordinator** means the worker asked the main assistant a question. DSH shows its own question card when it needs your input. A quiet-tool notice leaves the task running. Expand the tool group to inspect dispatches and results.
- Use **Worktrees and deliveries** for review. Resolve pending questions before starting a merge. A handoff leaves unsent messages on the original task for manual removal. Review drafts before reusing them in a different turn.

## Docs & References

| Guide | Covers |
| --- | --- |
| [Complete Technical Guide](docs/DETAIL.md) | Session modes, Auto-review, `routing.toolExposure`, shared-tool grants, agent setup, `local_agent_*` APIs, troubleshooting, and upgrades |
| [Architecture & Release Checks](docs/ARCHITECTURE.md) | Internal module boundaries, verification checklist, and release gates |
| [Security Model](SECURITY.md) | Sandbox boundaries, credential isolation, and MCP bridge trust guarantees |
| [OpenCode ACP Guide (中文)](docs/opencode.zh.md) | OpenCode ACP configuration, credentials, and migration notes |
| [Changelog](CHANGELOG.md) | Release history and [v3.13.0 highlights](CHANGELOG.md#3130---2026-12-30) |

---

<details>
<summary><strong>Contributors, source install (<code>link:$PWD</code>), dev commands &amp; quick FAQ</strong></summary>

### Install from source (unreleased tags or local development)

```bash
git clone --depth 1 --branch v3.13.0 https://github.com/MorseWayne/dsh-octopus.git
cd dsh-octopus && npm ci && npm run build
dsh plugin --profile web add "link:$PWD"
```

### Local development & test commands

```bash
npm run test:fast               # Quick unit checks
npm run test:focus -- routing   # Filter tests by name
npm run typecheck               # TypeScript check
npm run check                   # Build + full Node test suite
npm run test:ui                 # Local DSH Web + Chromium checks
```

### Quick FAQ

- **No agent ready?** Run `/octo doctor` and verify at least one agent is enabled and refreshed in **Agents & accounts**.
- **Task finished, but local checkout didn't change?** Edits land in isolated Git worktrees by default—review and confirm in **Worktrees → Batch merge**.
- **Changing default mode didn't update my current chat?** Defaults apply to new sessions; blank sessions can switch individually in **Work style**.
- **Upgrading from 2.x or standalone AGY?** Disable `@morsewayne/dsh-agy-acp` first and see the [Upgrade Notes](docs/DETAIL.md#upgrading).

</details>

[MIT License](LICENSE)
