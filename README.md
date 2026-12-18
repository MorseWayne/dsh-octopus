# DSH Octopus

**English** · [简体中文](README.zh.md)

[![Version 3.3.2](https://img.shields.io/badge/version-3.3.2-547DAE?style=flat-square)](https://github.com/MorseWayne/dsh-octopus/tree/v3.3.2) ![DSH 0.3.0-rc.4](https://img.shields.io/badge/DSH-0.3.0--rc.4-3B8276?style=flat-square) ![Node.js 24+](https://img.shields.io/badge/Node.js-%3E%3D24-6E9B90?style=flat-square) ![Linux only](https://img.shields.io/badge/platform-Linux%20only-8C5A5A?style=flat-square) [![MIT](https://img.shields.io/badge/license-MIT-7889B6?style=flat-square)](LICENSE)

**Delegate to Codex CLI, embedded Antigravity (AGY), or OpenCode from DeepSeek Harness (DSH). Follow each task, review diffs, and merge changes in the same web interface.**

Suppose a page keeps retrying requests after a login expires. Send one agent to trace the cause without editing anything. Then split the fix and the regression tests across two Git worktrees and review the combined result. You only need one working agent to get started.

[Quick start](#quick-start) · [Choose a session mode](#choose-a-session-mode) · [Parallel edits](#parallel-edits) · [Connect an agent](#connect-an-agent) · [Troubleshooting](#troubleshooting)

> **What's new in 3.3.2:** Still targeting **DSH `0.3.0-rc.4`** on **Linux hosts only**, this release enables AGY reverse-MCP eager loading (`antigravity/alwaysLoad` and `eagerMcpServers: ['dsh-tools']`), aligns `dsh_discover_tools` `invokeVia` to `mcp_dsh-tools_<name>`, and updates AGY guidance to call declared `mcp_dsh-tools_<tool>` tools directly.

## Quick start

### 1. Install and connect one agent

This version targets **DSH `0.3.0-rc.4`**, **Node.js 24 or later**, and **Linux hosts only** (native Windows and macOS are not supported; Windows users should run DSH in WSL2). Already on 3.3.2? Skip the commands. Otherwise, run these on the Linux machine hosting DSH to install the version described here:

```bash
git clone --depth 1 --branch v3.3.2 https://github.com/MorseWayne/dsh-octopus.git
cd dsh-octopus
npm ci
npm run build
dsh plugin --profile web add "link:$PWD"
```

Replace `web` with your DSH profile and keep the linked checkout in place. See [installation and upgrades](#installation-and-upgrades) for alternatives.

Enable the plugin, restart DSH and refresh the page if prompted. Open a project. In the sidebar, go to **Dispatch Center → Agents & accounts**, enable one agent configured on the DSH host, then click **Save changes → Refresh detection**. [Setup varies by agent](#connect-an-agent); you don't need all three.

### 2. Preview who would take the task

Enter these commands one at a time in the project's main chat:

```text
/octo status
/octo preview scout
```

The first shows the current session mode and agent readiness. The second shows the selected route for a read-only investigation and why other candidates were excluded. It uses **saved settings** and does not submit a task to a model. If no agent is ready, run `/octo doctor`.

### 3. Delegate a read-only investigation

In Standard mode, try this prompt. Substitute a symptom from your own project:

> Use Octopus to delegate a read-only investigation (scout) to a local agent. Find out why requests keep retrying after a login expires. Cite files and lines, give reproduction steps, and separate evidence from hypotheses. Listing files and searching text is enough. Don't run commands or edit files.

Open **Dispatch Center → Workbench** to see which agent and model took the task, which tools ran, and what the agent delivered. `/octo runs` shows recent tasks in the current session. **A finished task isn't proof of a fix.** Check the cited code and reproduction steps first.

## Choose a session mode

| How you want to work | Mode | Who does the work |
| --- | --- | --- |
| Work directly with your assistant and bring in help when needed | **Standard** | The assistant keeps its development tools and delegates only when you ask. |
| Give the assistant a goal and let it split, assign, and review the work | **Octopus Coordinator** | The coordinator plans, spot-checks, and reviews. It delegates implementation and broad research to local agents. Direct file editing, bulk search, native subagents, workflows and `job_*` controls are unavailable. |

**Coordinator shell access.** DSH provides `bash` on Linux hosts. The coordinator may use it only for light checks, Git operations (status, commit, push, tag), builds and releases in the main workspace. It must never use shell commands to change code or bypass delegation. This usage rule is part of the coordinator instructions. DSH applies its usual sandbox and approval settings to commands.

Open **Dispatch Center → Work style → Default mode for new sessions**:

- **Try it once:** In a blank session, choose **Switch only this session to Octopus Coordinator**. This leaves the default alone.
- **Use it for new sessions:** Select **Octopus Coordinator**. DSH saves this choice immediately, without saving unrelated drafts or changing existing sessions.
- **Already sent a message?** The mode is locked. Select the default you want, then choose **Start a new session in …**. If another DSH preset is the default, Octopus displays it without replacing it.

**Octopus Coordinator** routes new `local_agent_delegate` calls by task category, difficulty, minimum required capabilities and saved rules. The model cannot pin an agent, account, model or reasoning effort. To choose the executor yourself, use **Workbench → New task** or explicitly request delegation in **Standard** mode. Enabling automatic routing alone does not trigger delegation in Standard mode.

## Parallel edits

![One chat assigns the fix and tests to separate worktrees, then reviews the combined changes before merging](docs/dispatch.svg)

Suppose the investigation found that concurrent requests each start their own token refresh. Open the Git repository in a session with write access. Choose **Work style → File write policy → Isolated branch (Worktree)** and **Save changes**.

Send this to the coordinator:

> When a login expires, concurrent requests should trigger just one refresh. Agree on the expected behavior first. Split the implementation and regression tests into two parallel worktrees. One task should only change the request logic. The other should only add tests for concurrent requests and a failed refresh. Report what changed, which checks ran, and what remains unverified. Leave both worktrees for me to review and merge.

1. **Follow the work.** Open both task cards in the Workbench. Use **Steer now** on supported runs to correct course, or **Queue** a follow-up for the next turn. **Hand off** to another agent if needed. The next agent gets editing access to an eligible worktree only if you explicitly transfer it.
2. **Review the diffs.** Each diff shows changes against that task's starting point. Leave a comment on a line, such as “If refresh fails, pending requests must also finish.” Continue with the original agent when supported. The test branch may fail without the fix, so verify both changes together.
3. **Merge the two tasks.** In **Worktrees → Batch merge**, select the repository, local target and both tasks. The selection starts empty. Choose **Review merge**, check the files and optional commit message, then confirm. For just one task, choose **Merge** on its card.

<details>
<summary>Write policies, uncommitted changes, and merge scope</summary>

- **Read-only** is the default policy. `scout` and `code-review` default to read-only. In plan mode, the coordinator can delegate only read-only research and cannot start edits or merge. Shell commands are blocked throughout plan mode, including pending entry and exit.
- **Isolated branch (Worktree)** starts from `HEAD` by default. If the fix depends on local edits, enable **Copy uncommitted changes into new worktrees** before dispatch, or commit the baseline first. You can configure shared ignored directories and setup commands. OpenCode uses read-only dependency snapshots.
- **Direct workspace write** is for eligible Standard sessions. Coordinator edits use isolated worktrees even when the global policy permits direct writes.
- A batch can include up to 100 eligible worktrees from sessions you control. One repository (the same Git common directory) and one local branch make one group. Each group produces **one squash commit**. Submit other groups separately. Conflicts, overlapping local edits, partial staging or changed snapshots block the whole group before the branch moves.
- Check the suggested branch. Octopus looks for a local branch matching the cached `origin/HEAD`, then an unambiguous `main` or `master`. You can select another existing local branch. Octopus excludes its work branches and never fetches, switches branches or pushes during a merge.
- Ordinary and native OpenCode worktrees use the same manual flow. Single-file proposals are review or discard only. The merge runs Git safety checks without calling models or running project scripts. Run tests separately. If the reply is lost, choose **Check merge result**. Check the target history and use **Refresh & reconcile** in Worktrees. Recovery can finish a recorded checkout sync only after verifying publication. It never resubmits the commit.
- **Automatically clean up worktrees after future manual merges** is off by default. Change it in Work style or the success dialog. It saves immediately, independently of other edits and storage cleanup. Cleanup checks the batch receipt, target commit and source state. Changed or unverifiable worktrees stay in place. Retry only retained items. Inspect partial cleanup in task history.

</details>

## Connect an agent

Open **Dispatch Center → Agents & accounts**. “Local” means the machine running DSH, which may differ from the computer running your browser. Octopus dispatches to local coding agents. DSH manages its own native subagents and Teams separately.

| Agent | Setup | What to know |
| --- | --- | --- |
| **Codex CLI** | Keep your CLI login or custom provider. Add separate ChatGPT accounts under **Manage accounts**. | When accounts are equally suitable, Octopus prefers your CLI login. Enter device codes only on the OpenAI sign-in page. Removing a managed account deletes its local credentials and Codex sessions. |
| **Embedded Antigravity (AGY)** | Sign in under **Manage accounts** and check the 5-hour and 7-day quota windows by model group. | AGY can run a delegated task or provide the main chat model. Using AGY as coordinator has additional requirements below. |
| **OpenCode** | Install the official Linux x64 CLI **2.5.0** or **2.5.1** and sign in to OpenCode as the DSH user. DSH starts a private local service on demand and stops it after 60 seconds of inactivity. Owners can **View providers** before enabling and saving dispatch. | Use a full `provider/model` ID. Similar model names can represent different accounts or billing arrangements. Only signed-in models are supported, not anonymous catalogs or legacy bindings. |

### OpenCode: project search versus shared DSH tools

- **Explore code.** Use `requiresDirectoryListing` to list files or `requiresWorkspaceSearch` to find literal text. Neither requires a shell or shared DSH tools.
- **Run read-only commands.** Request `requiresShell: true` for this turn. The signed-in model must support workspace tools, the CLI must support HTTP MCP, and the host must pass a live isolation probe. With turn authorization, OpenCode provides `/bin/sh` with `cat`, `ls`, `find`, `grep`, `sed`, `head`, `tail`, `wc` and `sort`. Commands see only a filtered read-only project snapshot and private scratch space, with no network, Git metadata or installed dependencies. They never fall back to the host shell.
- **Share DSH resources.** In a **Standard** main session, name OpenCode and its model to request `sharedContext: true` for approved skills, Mnemon resources and allowlisted MCP tools or `skillName` for one text skill. An eligible read-only task already bound to OpenCode can also request sharing on resume via `constraints.requiresMcpBridge`, including in Coordinator mode. Each turn needs approval. Request the read-only shell in a separate turn. External MCP calls require separate confirmation.
- **Images and proposals.** You can paste images into **Workbench → New task**. The coordinator can pass generic `image_paths`. To send an approved project PNG specifically to OpenCode or request a single-file proposal with `editPaths`, name OpenCode in a **Standard** main session.

See the [OpenCode guide and troubleshooting table (中文)](docs/opencode.zh.md). A real task may send prompts, source excerpts, images, or tool results to the selected provider and consume quota or incur charges. An offline command sandbox does not mean the model runs offline.

### AGY: main chat versus delegated tasks

- **As coordinator:** Enable embedded AGY and go to **Manage accounts → Bridge configuration → Reverse MCP bridge for AGY main chat**. You also need Linux `bwrap` and an isolated managed account with file-backed credentials. Octopus does not fall back to unrestricted AGY if isolation fails. Run `/octo doctor` for diagnostics.
- **Host shell through AGY.** AGY calls `mcp_dsh-tools_dsh_discover_tools` to inspect the shell declared for the current step and `mcp_dsh-tools_dsh_call_tool` to invoke it. It uses `call_mcp_tool` on `dsh-tools` only if the host proxies these tools. DSH enforces the same plan mode guard. AGY native commands, direct edits, native subagents and other MCP servers stay disabled.
- **As a worker:** Configure DSH tools for Codex and AGY under **Agents & accounts → Shared tools**. Grants are scoped to the turn. Saving a narrower policy blocks revoked calls and withholds outstanding results.
- **Wrong account or catalog?** Sign in again on the intended account card and verify the Google email on the authorization page. To refresh models, expand **Bridge configuration** and use the refresh button in the model and reasoning section. Refreshing does not switch identities.

<a name="固定规则智能选模与旧版强制复核"></a>

## Scenario routing and sessions

**Set a route.** In **Scenario routing**, choose a primary, fallback and reasoning effort for a category. For example, set a signed-in OpenCode model as the primary for `scout` and Codex as its fallback. If a required shell probe fails or the task needs extra `read_paths`, the router checks whether the fallback qualifies.

**Choose participants.** Codex and AGY participate in automatic routing by default. OpenCode is opt-in. An unchecked agent can still be selected in Standard mode, the Workbench or a saved rule. Click **Save changes** for agent switches, write policy, sharing and routes. Account actions take effect immediately. AGY engine settings save separately.

**Preview a route.** Use **Scenario routing → Preview local execution** or `/octo preview debugging` to check saved settings without running inference. Capabilities, available accounts, quotas and effort levels can affect selection. After a failure, check the original receipt. A fallback rule never replays a submitted request.

**Inspect a dispatch.** The task shows the initial dispatch source, selection method and reasons for excluding candidates. Missing evidence on older records appears as unknown. Workbench statistics count each retained, recent, unarchived `runId` once across sessions. Resumes and handoffs are counted separately. Maintenance tasks are excluded.

**Return to a task.** In **Sessions**, search by project, agent, title, model or ID. Select a title to open its history. Restore archived sessions before resuming. **Worktrees** shows pending changes and cleanup status. Deleting a session removes its Octopus history and attachments. By default, Octopus also tries to archive the linked Codex thread or delete the linked OpenCode or AGY session. You can override this in the Sessions confirmation dialog. Review any worktree removal warnings before confirming.

<details>
<summary>Categories, benchmarks, and session retention</summary>

- Octopus includes 13 task categories and supports custom ones. **Fill empty scenarios** preserves existing selections. **Preview replacements** shows changes before you apply them to the draft and save.
- [FrontierCode](https://cognition.com/data/frontier-code-2.0/data.json) informs repository implementation tasks. [Terminal-Bench](https://github.com/harbor-framework/terminal-bench/tree/main/leaderboard/submissions) informs terminal tasks in development and debugging. Manual refresh updates a local cache. Only a clear lead among comparable combinations changes automatic ranking. Missing scores never count as zero. See the [source audit (中文)](docs/benchmark-source-audit.zh.md).
- In **Agents & accounts → Session Storage & Native Cleanup**, choose shared or isolated storage for new Codex CLI and OpenCode sessions. Existing sessions keep their original location. Isolated homes require a separate sign-in or an API key in the environment. Shared Codex threads are automatically archived by default after a successful turn with no queued follow-ups and restored on resume.
- Codex task titles default to a 🐙 prefix, which you can change or clear in the same settings. Title sync reads an existing native title or fills a blank one. Archiving in Codex can affect child threads; restoring affects only the selected thread. AGY and OpenCode renames and archives are local to Octopus.
- With persistent storage, bound, renamed, or archived sessions beyond the 40 recent runs load on demand. Each record retains up to 32 turn results and 240 transcript items. Octopus does not scan private conversations to recover purged history.

</details>

<details>
<summary>For authors of dispatch rules and tool calls</summary>

No parameters are needed in ordinary chat. The assistant specifies requirements in `local_agent_delegate`; the adapter declares which operations it supports. For example, to list files and search their contents:

```json
{"constraints":{"writeMode":"read-only","requiresDirectoryListing":true,"requiresWorkspaceSearch":true}}
```

Add `requiresShell: true` only for commands. If you need Git history or installed dependencies to run tests, specify those needs and check the executor’s environment. Mentioning `git log` or tests in the prompt does not grant those capabilities.

Use `local_agent_status` to inspect capabilities and active session concurrency, `local_agent_result` (by `run_id`, batch `runs`, or empty args to list session runs, with optional `turn` and `view: full | summary | content | tail`) to inspect receipts and outputs, and `local_agent_cancel` (single or batch `runs`, optional `turn`) to stop tasks. After an interruption, check the original run first. Use `resume_run_id` to keep the bound agent, account and workspace (with optional `delivery: "steer" | "queue"` when the run is still active). Permissions are checked each turn. Request shell access, sharing and extra `read_paths` again as needed. Use `local_agent_worktree` (`run_id`, optional `turn`, auto-inlined small diffs, batch `paths`) to inspect worktrees and review snapshots.

**Octopus Coordinator** runs asynchronously: it launches independent background tasks in parallel, finishes any independent work, and yields immediately without blocking the session. Users can interject at any time while workers run; completion and stall notices arrive automatically and wake the session (`wakeOnResult`). In Goal mode, the host holds the turn boundary cleanly while background runs finish without consuming extra Goal rounds.

</details>

## Troubleshooting

| Symptom | First check |
| --- | --- |
| Automatic routing is on, but the assistant does the work itself | Check `/octo status`. Ask explicitly in Standard mode or start a Coordinator session for proactive delegation. |
| Changing the default didn't change my chat | Only new sessions inherit the default. You can switch a single blank session before sending its first message. |
| The CLI isn't found, or a listed model can't take the task | Run `/octo doctor`. Check the executable on the DSH host, sign-in, quota, and required tools. A catalog listing does not confirm authorization for this turn. |
| An OpenCode workspace tool failed | Check the task card's error code for an invalid request, authorization check, or execution error. Don't broaden write permissions as a first step. See the [diagnostics (中文)](docs/opencode.zh.md). |
| A task finished but the checkout looks unchanged | Check the write policy and selected local branch. Review an isolated worktree and explicitly confirm its merge. A branch without a checkout only updates its Git ref. |

## Installation and upgrades

Search for **DSH Octopus** in the plugin market and check the version and host requirements. If the target version is available on [npm](https://www.npmjs.com/package/dsh-octopus), enter `dsh-octopus@3.3.2` in **Plugins → Add plugin**, or use the command below. If the version isn't available, follow the [quick start](#quick-start) to install the Git tag rather than substituting an older `latest` release.

```bash
dsh plugin --profile web add dsh-octopus@3.3.2
```

**Upgrading:** From 2.x, check paused DSH-native routes and replace legacy OpenCode bindings with signed-in local models. Older V3 preferences are retained but no longer select the assistant's role. The former package was `dsh-team-router`; the current package is `dsh-octopus`. State defaults to `~/.dsh/storages/octopus/`, with embedded AGY under `agy-acp/`. Eligible legacy directories migrate once if the destination doesn't exist. Octopus won't merge two existing stores. To use embedded AGY, disable standalone `@morsewayne/dsh-agy-acp` first; otherwise the standalone plugin can retain control of the integration.

## Development and references

```bash
npm run test:fast                    # Quick checks
npm run test:focus -- routing        # Match test file names
npm run test:integration             # Integration suites
npm run typecheck                    # TypeScript checks
npm run check                        # Build and run all Node tests
npm run test:ui                      # Local DSH Web and Chromium checks
```

- [Delivery receipts and AGY metrics (中文)](docs/local-agent-delivery.zh.md) · [Architecture and release checks](docs/ARCHITECTURE.md) · [Workbench architecture](docs/architecture/dsh-octopus.md) · [Plugin registration](cordis.patch.yml)
- Octopus runs inside DSH. If you prefer a standalone environment, explore [Orca](https://github.com/stablyai/orca), [T3 Code](https://github.com/pingdotgg/t3code), or [Herdr](https://github.com/herdrdev/herdr).

[MIT License](LICENSE)
