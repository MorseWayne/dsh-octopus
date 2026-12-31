# Changelog

All notable changes to **dsh-octopus** are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [3.14.1] - 2026-12-31

### Upgrade guidance

**Octopus 3.14.1 requires DSH `0.4.1-alpha.1`.** Use Node.js `^24.22.3 || >=26.13.1` on Linux or WSL2.

This release supersedes `3.14.0` (not published to npm) and includes all changes from `3.14.0`.

### Fixed

- **Worktree manual discard**: Fixed false rejection of manual worktree discard when Git refreshes the `.git` pointer file timestamp during `git worktree move` (such as on Git 2.56.1), while preserving `.git` pointer content and ownership validation.

- **Fresh DSH installations**: Keep main-session tool usage available when optional worker storage is missing or starts later. Support both Cordis `4.3.1-alpha.1` and `4.3.1-alpha.2` on the same DSH release.

## [3.14.0] - 2026-12-31

> Not published to npm; superseded by `3.14.1`, which includes all changes below.

### Upgrade guidance

**Octopus 3.14.0 requires DSH `0.4.1-alpha.1`.** Use Node.js `^24.22.3 || >=26.13.1` on Linux or WSL2.

Managed worktrees now follow a unified retention window (`routing.localAgents.worktreeAutoCleanDays`, default **7 days**, `0` to disable automatic cleanup). The legacy post-merge automatic cleanup preference no longer takes effect.

### Added

- **Scenario role profiles and Mnemon memory review**: Added role definitions and scenario bindings across dispatch, resume and handoff, preserved background read-only Mnemon access through host turn holds until completion or revocation, and routed worker `memoryCandidates` to the coordinator for user-confirmed writes with UI visibility in routing and task details.
- **Two-stage force deletion for child sessions**: Added explicit two-stage deletion for eligible finished child sessions using the shared session deletion contract, with the option to keep or explicitly discard verified worktrees and branches alongside clearer confirmation and result reporting.

### Changed

- **Unified worktree retention and daily event-triggered cleanup**: Replaced periodic worktree sweeps and the legacy post-merge auto-cleanup toggle with a unified retention period (`worktreeAutoCleanDays`, default 7 days) checked at most once per day on startup or worktree creation, anchored to task completion for unchanged checkouts, merge completion for merged checkouts and directory modification time for unlinked empty checkouts.
- **Worktree removal safety rechecks**: Connected retention checks to verified merge descendants and expired delivery members, and rechecked retention grants, Git activity, concurrent edits and open file handles in visible Linux processes before removing checkouts.
- **AGY project spending-limit retry and cooldown**: Added a single automatic retry for verified initial AGY project spending rejections matched on native diagnostic fields, cooled down affected GCP projects (including during credential waits) and rotated reverse-MCP bridge authorization on retry.
- **Main-chat failed task cleanup**: Allowed dismissing failed collaboration tasks from the main-chat dock and automatically retired verified empty failures on the next user prompt.

### Fixed

- **Squash merge commit identity**: Read the target repository's effective Git `user.name` and `user.email` for squash merge candidates, verified both Author and Committer before publishing and rejected publication with clear UI feedback when Git identity is missing.

## [3.13.0] - 2026-12-30

### Upgrade guidance

**Octopus 3.13.0 requires DSH `0.4.1-alpha.1`.** Use Node.js `^24.22.3 || >=26.13.1` on Linux or WSL2.

### Changed

- Updated the DSH dependency set, Cordis and Schemastery pins for `0.4.1-alpha.1`.
- Updated the private DSH tool-registry gate and compatibility tests for the new host release.
- Verified the packed plugin against the real `0.4.1-alpha.1` host with the linked local profile.

## [3.12.0] - 2026-12-29

### Upgrade guidance

**Octopus 3.12.0 requires DSH 0.4.0-rc.1.** Use Node.js ^24.22.3 or >=26.13.1 on Linux or WSL2.

### Changed

- Added the main-chat collaboration dock, linked task inspector, completed-task recap and consistent Codex, Antigravity and OpenCode icons.
- Kept full task history in the workbench while making completion notices, delivery updates and worktree inspection summaries compact for the coordinator.
- Added risk-matrix guidance and a bounded post-result review budget. Normal cited findings can be accepted directly, while conflicts, high-risk claims and evidence gaps receive targeted spot checks.
- Added read-only analysis handoff guidance, final-answer filtering for Codex commentary, and bounded native tool output for coordinator analysis.
- Stabilized runtime memory snapshots with session-start freezing so Mnemon updates do not invalidate Codex cloud-compaction prefixes.
- Added regression coverage for main-chat transport, Claude Style rendering, delivery deltas, risk-based review guidance, analysis handoff and Codex analysis output limits.

## [3.11.0] - 2026-12-28

### Upgrade guidance

**Octopus 3.11.0 requires DSH `0.4.0-rc.1`.** Use Node.js `^24.22.3 || >=26.13.1` on Linux or WSL2.

Back up the plugin state before upgrading. Large transcripts can trigger a v4 manifest that older releases cannot read. Before downgrading, stop the host and use the bundled [offline conversion tool](scripts/inline-transcripts.mjs) on a separate copy. Follow the [rollback procedure](docs/architecture/dsh-octopus.md#大任务存储与回退) and keep the original intact.

### Changed

- The run list can omit event history. Long transcripts load on demand, shared readers can cancel independently, and hidden pages pause elapsed-time updates.
- Delegation selects parent messages before redaction, reads retained turns by index, and reserves room for user requests before mounted previews. Native continuation defers optional recovery evidence until the original thread is unavailable.
- Large display transcripts use a v4 manifest with a reusable block and a mutable tail. The optional `localAgentExecution.maxConcurrentTotal` caps local turns across sessions in one router.
- On supported Antigravity Neon sessions the context gauge shows an estimated compaction threshold. Details retain the reported model window.
- Sessions and Workbench now share a deletion preview. Local deletion keeps worktrees, branches and native history by default. Stop tasks separately. Review individual skips and retry unfinished native cleanup explicitly.
- Worktrees can release verified directories independently of local branches. The leftover branch list includes former team-router refs. Deletion requires a fresh merge and permission check. AI cleanup suggestions require user confirmation.
- Storage inspection accounts for cold sessions and retained resources. A missing checkout or failed Git probe can no longer silently authorize cleanup. Refresh older clients before attempting cleanup.

## [3.10.0] - 2026-12-28

### Upgrade guidance

**Octopus 3.10.0 requires DSH `0.4.0-rc.1`.** Use Node.js `^24.22.3 || >=26.13.1` on Linux or WSL2. If you use DSH `0.4.0-alpha.2`, keep Octopus `3.9.0` until you upgrade the host.

### Changed

- **Tool usage** now stores worker calls and confirmed AGY tool counts in a dedicated DSH storage domain. Older records remain readable. Reports indicate when data is incomplete.
- **Task cards** subscribe to individual runs. Updating one task no longer refreshes every card with a known run ID in that conversation.
- **Tool access** checks the selected registry and native skill mount before sharing a directory. Revoking a mounted directory grant stops the affected turn.

### Fixed

- Reusing a session ID no longer associates historical tasks with the new conversation. The workbench keeps those tasks available for review.
- Runs under review stay in the live group across snapshots and incremental updates.

## [3.9.0] - 2026-12-26

### Upgrade guidance

**This release requires DSH `0.4.0-alpha.2`.** If you use DSH `0.4.0-alpha.1`, keep Octopus `3.8.4` until you upgrade the host. Older tasks without verifiable session ownership remain available for review. Start a new task to continue work on them.

### Added
- **Workbench search** can include matching DSH conversations when the host offers search. Only eligible tasks already associated with those conversations appear.
- **Recovery guidance** explains when an archived, deleted, unavailable or mismatched session blocks a task from continuing.

### Changed
- **Tool usage reports** reuse verified DSH checkpoints for repeated 7-day and 30-day summaries. Changed sessions, missing checkpoints and detail pages use exact reads.
- **Workspace integration** reports active background work even while the lead is idle. Stopping a session cancels its work, pauses queued follow-ups and revokes shared tools.

### Fixed
- **Session ownership** now survives restarts. Reusing a session ID or changing storage cannot silently reconnect a task to an unrelated conversation or native thread.
- **Late results** no longer wake a stopped session or restart pending handoffs. Octopus releases its own handles and preserves independent task history and unmerged worktrees.

## [3.8.4] - 2026-12-24

### Changed
- **AGY delegation** uses in-memory DSH child sessions for permission checks. Tool and thinking transcript entries now have size limits. Full turn answers remain available separately.
- **Storage maintenance** removes expired AGY account backups and abandoned manual login directories after seven days by default. Orphaned worktree markers and legacy ownership files have a one-hour grace period.

### Fixed
- **AGY account isolation** keeps host execution hooks, permission overrides and Google Cloud settings out of isolated accounts while preserving account-owned CLI credentials.
- **AGY errors and usage** recognize HTTP failures in executor warnings, exclude account probes without a model from failure counts and group Helium usage with Gemini Pro.
- **Worktree cleanup** records why a merged checkout was retained, including when authorization fails before cleanup starts. The reason survives restarts and clears after a successful retry.

## [3.8.3] - 2026-12-24

### Fixed
- **Release lockfile & DSH `0.4.0-alpha.1` compatibility probe** restores missing cross-platform optional dependency entries in `package-lock.json` and aligns `scripts/test-host-compat.mjs` with DSH 0.4 `remote:*` client service keys (superseding unpublished `3.8.2`).

## [3.8.2] - 2026-12-24

### Added
- **Analytics Dashboard** adds a core analytics engine, persisted ledger store, authenticated `GET` endpoint, and a Workbench Analytics tab with pure SVG charts and theme-aware styling.

### Changed
- **DSH `0.4.0-alpha.1` compatibility** updates host peer dependencies, bridge tool bindings, delivery projection re-anchoring, document tool classification, official AGY `auto-review` auxiliary model integration, PTC SDK parsing, multi-directory read-only AGY delegation, and UI host primitives.
- **Live capability routing** removes the static capability atlas, hardcoded model ranking, and auto-recommendation buttons; unconfigured scenarios fall back to participating executors' live default models, and `imageInput` is reported directly by adapters.
- **Default delegation category** now falls back to neutral `unspecified` when `category` is omitted on a fresh `local_agent_delegate` call, and the tool schema guides callers to choose an explicit category matching task intent.

### Fixed
- **Scenario routing visibility** surfaces active category overrides on parent group rows and the collapsible details summary, shows each category's ID and parent group, and adds one-click override clearing.
- **Codex external read roots** now reflect live Linux `bwrap` confinement dynamically in both CLI and managed account adapter manifests and probe results, removing the internal-only mount bypass.

## [3.8.1] - 2026-12-21

### Added
- **AGY account diagnostics** show each account’s models and reasoning levels in a compact table. Check one account without changing the preferred account, closing active sessions, or sending an inference request. Failed checks flag stale results and suggest next steps.
- **AGY CLI version checks** compare the configured executable with the official release for the host platform. Checking does not install an update.

### Fixed
- **AGY model discovery** now combines models and reasoning levels from eligible accounts. The preferred account affects routing, not which models appear in the menu. The model refresh button now calls the correct endpoint.
- **Main chat and delegated tasks** use account-specific capabilities and respect strict bindings. An explicit model or reasoning level must be confirmed before a prompt is sent.

## [3.8.0] - 2026-12-21

### Breaking / Tool Contract Changes
- **`local_agent_result`** with no arguments now lists only active or unresolved tasks in the current session. To list retained history, including cold storage, pass `include_history: true`. This excludes manually archived tasks. Pass `include_archived: true` to list all retained tasks in the session, including manual archives. It overrides `include_history`.

### Changed
- **Workbench** opens on **Current** for running and queued tasks, unanswered questions, results awaiting the coordinator, and pending reviews or merges. **All** shows recent unarchived tasks, including closed ones.
- **Result acknowledgement** applies to one turn at a time. Once the coordinator acknowledges a result, the task leaves **Current** if nothing else needs attention. Opening a card does not acknowledge a result, and acknowledgement neither approves nor merges changes.
- **Chat tool cards** summarize routine calls and keep failures, policy denials, unanswered questions and pending reviews visible even when collapsed. Expand each card for details.

### Fixed
- **Clear completed tasks** in Workbench now skips archived tasks and tasks that still need attention, including unacknowledged results and unmerged worktrees. The server rechecks each task before bulk deletion.

## [3.7.2] - 2026-12-21

### Fixed
- **DSH plugin child sessions** can inherit the Coordinator preset while keeping their own persona and restricted tools. Coordinator authority stays with the root session. Children using `antigravity-acp` are rejected before model invocation.
- **AGY enterprise OAuth** follows the authentication methods advertised by ACP and verifies isolated account credentials before native session restoration.
- **AGY quota checks** prefer non-interactive `agy usage` on supported CLI versions. Terminal quota warnings now fail the turn, while quoted warnings remain ordinary text.
- **Codex dispatch** checks that the required MCP bridge is ready before submitting a prompt, including on resumed threads.
- **Managed Codex** distinguishes sign-out, quota exhaustion, bridge failures, transport errors and timeouts without exposing raw diagnostics or replaying submitted prompts.

## [3.7.1] - 2026-12-20

### Changed
- The **task and delivery dock** in the chat composer now starts collapsed to one row showing the pending count. Updates leave it collapsed.
- **Expanded records** show each group’s latest update, task start and end times, and the actual merge time in the browser’s local time zone. Missing times are never inferred.

## [3.7.0] - 2026-12-20

### Changed
- **Delegated context** keeps essential instructions together and gives workers controlled, read-only access to explicitly attached briefs and prior results. References point to the selected versions even if newer ones become available.
- **Recovery and handoff** carry forward confirmed follow-ups and respect revoked access to materials. Older tasks may need the original thread or fresh instructions.

### Fixed
- **Multiple browser tabs** can now share an event stream, reducing stalls when browsers reach their HTTP/1.1 connection limit.
- **Queued follow-ups** now pause when delivery status is `unknown`, reducing the risk of duplicate instructions.

## [3.6.0] - 2026-12-19

### Breaking / Tool Contract Changes
- **Two-step discard** in `local_agent_worktree` starts with a preview. Even with `ok: true`, `confirmationRequired: true` means nothing was deleted. Only after explicit user confirmation, repeat `discard` with the exact returned `members`. This removes the branch and checkout, including ignored and untracked files.
- **HTTP discard** requires authenticated, same-origin requests. Send `runId` with the preview’s `turn` and `token` to confirm. When deleting a run with `discardWorktree: true`, pass the preview’s `pin` object or receive HTTP 409. Ordinary run deletion keeps the worktree.
- **Cached approvals** for manual merges and storage cleanup may expire on upgrade. Refresh any pending previews before proceeding.

### Added
- **Grouped delivery** lets you set `delivery_group` when delegating or group existing tasks in chat. Review the combined diff and confirm one local squash commit per repository.
- **Conflict checks** with `local_agent_worktree` use the new `preflight` action to inspect selected worktrees without committing. Conflicts stay visible during unrelated work.
- **Verify together** requires separate confirmation and runs a local agent on the combined candidate in an isolated checkout. This may incur model costs. Verify again if the candidate or target changes.
- **Delivery history** keeps the diff, verification report and task history together for each published batch, even after cleanup.

### Changed
- **Interrupted tasks** can resume in place or move to another agent with their edits and delivery group intact.
- **Verification cleanup** reclaims only unchanged checkouts that match the published result and have a completed report. Octopus explains why it retains other checkouts.
- **On-demand updates** reach the owning assistant at its next step without waking the model just to sync delivery status.

## [3.5.1] - 2026-12-19

### Changed
- **AGY tool history** now records new calls as `octopus_agy_tool` with the `octopus:agy:` ID prefix. Older `agy_acp_tool` and `agyacp:` records remain readable.
- **Plugin Market listings** now have dedicated English and Chinese descriptions and illustrations. Both READMEs focus on getting started and link to separate in-depth guides.

### Fixed
- **Worktree merges** now pipe Git pack output directly to unpack and check both exit statuses to avoid a race during object transfer.
- **Storage cleanup** now finishes removing superseded shards before an asynchronous save completes.
- **DSH profile switching** now targets the `octopus` settings ID and preserves custom settings. The switcher’s YAML parser is now a declared development dependency.
- **AGY account protection** now covers both current and legacy account paths. Octopus prefers the new AGY environment variables and still accepts the legacy names.
- **Client handshakes and diagnostics** now use the package identity. The AGY provider and console show the same display name.

## [3.5.0] - 2026-12-19

### Added
- **Unified coordinator tool display across DSH and AGY**: Added `routing.toolExposure` (`mode: 'adaptive' | 'native'`, optional `scope: 'coordinators'`, and exact-name `direct` / `deferred` overrides outside the dispatch digest), `coordinator-exposure.ts` / `octopus_show_tools` with a 16 KiB soft budget for native coordinators, `tool-management.ts` for read-only unified inventory and same-origin `POST /api/octopus/host-tools?exposure=…` previews, and the `ToolExposure` / `ToolDisplaySummary` UI with sortable columns, DSH/AGY previews, conflict alerts, and pre-save budget checks.
- **AGY MCP declaration preflight, publication tracking & connection reuse**: Added `display.ts` (`planCoordinatorBridge` / `previewCoordinatorBridge`), `SchemaBudgetExceeded`, and `onPublished` reporting after `tools/list` finishes; tracked `declarationSignature` in `AcpSessionPool` so direct-declaration changes replace only idle connections while lazy-index updates reuse the prompt update path.
- **Tool usage statistics & declaration change history**: Added `tool-usage.ts` (core and DSH adapter) using `sessionData` / `sessionQuery` incremental aggregation and ignorable `plugin:octopus/worker-usage` events (metadata only, without arguments or results), alongside last declaration-change summaries and replay markers.

### Changed
- **Open coordinator plugin/MCP boundaries & plan-mode scoping**: Switched Coordinator from a fixed allowlist to a denylist in `src/core/coordinator.ts` (keeping native subagents, independent workflows, terminal control, and native worktree management restricted), narrowed active/pending plan mode to `isCoordinatorPlanningTool`, and verified `originatingStep` ownership on dispatch.
- **Cross-root shared-tool catalog & live grant evidence**: Aggregated shareable host tools across root sessions (`installedHostToolsCatalog`), recorded `sharedHostTools` at turn start under route details, and added same-workspace session navigation (`canOpen` / `open`) and activity tracking in `preset-session.ts`.

### Fixed
- **Strict read-only isolation & step-identity revocation**: Restricted `constraints.requiresStrictReadOnly` to permitted built-in read-only helpers/skills and Mnemon read-only tools (blocking opted-in third-party tools from strict read-only turns), and bound AGY permission checks to the tool-definition identity captured in the current step so same-name replacements cannot inherit approvals.

## [3.4.0] - 2026-12-19

### Added
- **Unshackled Coordinator & atomic worktree actions**: Enabled Coordinator direct edit tools (`write` / `edit` / `apply_patch`), added atomic `merge` and `discard` actions to `local_agent_worktree`, made `category` and `description` optional on `local_agent_delegate`, and promoted whitelisted host bridge tools to flat eager exposure.
- **Session context projection & bidirectional child interaction**: Added redacted main-session context projection (`session-overview.md`) alongside bidirectional `ask_coordinator` / ACP `interaction_*` wakeup notices and native thread continuation via `resume_run_id`.

### Changed
- **Generic ACP OpenCode & simplified routing**: Moved OpenCode integration onto the generic ACP adapter while preserving existing route preferences, and removed online benchmark collection and active AGY egress probes.
- **Aligned live DSH Auto & delegated permissions**: Honored live DSH `permissionPresets` (`auto` vs `danger-full-access`) for coordinator shell access and delegated turns, defaulted `writePolicy` to `worktree` (narrowing automatically in read-only/plan sessions), preserved host credential masks without misclassifying `auto` as `hostFullAccess`, and allowed read-only binding of workspace `.env*` and non-sensitive local paths.
- **Confinement & Codex / AGY runtime hardening**: Decoupled host trust mode from delegated write boundaries, enabled native Codex auto-review under confinement with warm AGY auto-review helper connection pooling, kept AGY shell helpers in per-process tmpfs even when the host account lacks a bin directory, and distinguished slow account checks from confirmed sign-outs.

### Fixed
- **Crash recovery & sandbox mask hardening**: Fixed run crash recovery and worktree state maintenance (`local-agent-tracker` / `local-agent-worktree-maintenance`), and hardened `bwrap` masks and path policies for home-directory coordination isolation.
- **AGY interrupted shell-receipt recovery & host spill sanitization**: Added live step-chain verification (`createShellReceiptRecovery`) to recover completed `bash` / `pwsh` receipts without re-executing commands after an AGY connection drop, retained bounded receipt summaries in cold-bind conversation digests, and generalized `sanitizeHostSpill` to redact both `dsh-spill-*` and `dsh-subprocess-*` external host paths.

## [3.3.2] - 2026-12-18

### Changed
- **AGY reverse-MCP eager loading & direct tool invocation**: Attached `_meta: { 'antigravity/alwaysLoad': true }` to every tool returned by `ReverseMcpBridge` `tools/list`, injected `_meta.antigravity.eagerMcpServers: ['dsh-tools']` into `AcpSessionPool` `sessionNew` / `sessionResume` / `sessionLoad` when `dsh-tools` is configured, unified `dsh_discover_tools` `invokeVia` to `mcp_dsh-tools_<name>`, and updated Coordinator AGY prompt/policy guidance so AGY main chat calls declared `mcp_dsh-tools_<tool>` directly (falling back to `call_mcp_tool` on `dsh-tools` only if proxied by the host).

## [3.3.1] - 2026-12-18

### Fixed
- **AGY personal OAuth sign-in & session recovery**: Restored the personal OAuth sign-in flow in `AgyAccountsTab` (private login snapshots, loginId-scoped submit/cancel, atomic pending login for adding personal accounts), added `GET /accounts/login/active` for authenticated active session recovery while keeping SSE `activeLogin` redacted, retired terminal sessions cleanly, and added copyable `manualCommand` enterprise login instructions with enterprise re-login routed to `manual-login/prepare`.
- **AGY OAuth popup, URL extraction & panel requests**: Hardened OAuth popup navigation by navigating pre-opened popups before clearing `opener` with `window.open` fallback and a readonly authorization URL box, required trailing whitespace and stripped OSC escape sequences when extracting Google OAuth URLs from chunked `agy acp --login` stdout, and added `same-origin` credentials, `no-store` cache, and `<base href>` relative URL resolution for AGY panel/store requests.
- **Coordinator & AGY reverse-MCP diagnostics**: Updated `local_agent_delegate` to reject unknown/disallowed fields with explicit rejected field names and allowed/required field guidance (distinguishing fresh delegation vs resume), added native tool `parameters` schema fallback, expanded `dsh_discover_tools` to inspect any bridged tool (direct or on-demand), appended required/field hints and `dsh_discover_tools` pointers on `invalid arguments` errors, and sanitized host-layer `dsh-spill-*` external paths in coordinator mode.

## [3.3.0] - 2026-12-18

### Added
- **Workbench on-demand full-output loading**: Added `GET /api/octopus/runs?runId=...&turn=...&include=result` backed by `tracker.turnResult(runId, turn, includeArchived)`, progressive expansion for huge outputs (`>200,000` chars, initial `64,000` shown), expired/error retry states, paged char/offset UI badges, and full-output preference in `commitHandoff`.
- **Byte-bounded `local_agent_brief(read)` pagination & snapshot fitting**: Added `formatBriefPage` for exact UTF-8 byte-bounded brief reads, `capForegroundReply` for metadata-preserving foreground reply capping, and progressive in-flight snapshot budget fitting in `formatLiveResult`.

### Changed
- **DSH `0.3.0-rc.4` host compatibility**: Updated `engines.dsh`, `peerDependencies`, `devDependencies`, `VERIFIED_DSH`, `cordis` (`~4.2.1`), `schemastery` (`~3.20.1`), and `cosmokit` (`1.10.1`) for DSH `0.3.0-rc.4`, and excluded the `computer-use` skill and `cua` / `cua_run_code` tools from Octopus Coordinator presets and prompt governance.
- **Linux-only platform declaration**: Declared `"os": ["linux"]` in `package.json` and documented Linux-only host support (native Windows and macOS unsupported; Windows users should run DSH in WSL2) across package metadata, marketplace locales, detail pages, and bilingual READMEs.
- **AGY reverse-MCP budget alignment**: Lowered AGY reverse-MCP inline and pagination budgets below the AGY CLI ~10 KiB spill threshold (`LOCAL_AGENT_MCP_INLINE_BYTES = 9,600 B`, `AGY_RESULT_PAGE_BYTES = 8,192 B`, `AGY_WORKTREE_PAGE_BYTES = 8,192 B`, `AGY_MCP_READ_INLINE_BYTES = 9,000 B`, `AGY_MCP_READ_HISTORY_INLINE_BYTES = 9,000 B`).

### Security
- **ACP answer cap & linear-time URL redaction**: Enforced a 1 MiB answer truncation cap (`MAX_ANSWER_CHARS`) in the ACP turn runner and replaced regex userinfo matching with linear-time O(N) RFC 3986 URL credential redaction (`redactUrlCredentials`).

## [3.2.0] - 2026-12-17

### Breaking / Tool Contract Changes
- **Retired `local_agent_wait`**: Removed `local_agent_wait` and cross-module AGY wait coupling. Ordinary chats now yield cleanly to idle and resume automatically via `wakeOnResult`, while Goal mode holds turns through a dedicated `agent/turn-stopping` hook.
- **Unified local-agent tool contracts**: Cleaned up `local_agent_delegate`, `local_agent_result`, `local_agent_worktree`, `local_agent_status`, and `local_agent_cancel` schemas — removing retired fields, standardizing `run_id` / `account_id`, supporting optional `turn`, batch `runs` / `paths`, `view: full | summary | content | tail`, and `delivery: steer | queue`.

### Added
- **Progressive-disclosure session context plane**: Added `local_agent_brief`, `context_from_runs`, `focus_files`, and automatic `approved-plan.md` archival so delegated agents receive scoped context without bloating coordinator prompts.
- **Coordinator search and unmerged worktree inspection**: Enabled targeted coordinator workspace lookup (`glob` / `grep`) and read-only review directly inside active unmerged worktrees via `inspect_run_id`.
- **Unified delivery budget policy**: Introduced `src/core/local-agent-delivery.ts` as the single source of truth for reverse-MCP, coordinator, direct, and completion-notice inline budgets, alongside structured overflow summaries, cold-storage readback, and updated tool views.
- **AGY account verification & quota UI**: Added quota progress bars and reset-time displays in the AGY Accounts tab, with live `authVerification` tracking and refreshed account/status callbacks.

### Changed
- **Shared `AgentConfinement` for AGY delegation**: Consolidated AGY delegated sandboxing onto the shared `AgentConfinement` service with live host sandbox resolution and cross-platform protected credential-store overlap validation.
- **Single-source credential & read-only policy rules**: Centralized AGY credential environment definitions, store path derivation, and `read-only` mode `additionalWritableRoots` stripping.
- **Lazy budget-bounded batch review pagination**: Separated pagination from `rootReviewDiff` into `withRootReviewBatch` and `reviewBatchPage`, validating all requested paths upfront while lazily reading patches only within the active page budget (including terminal-page byte-budget enforcement).

### Fixed
- **Capability bridge skill & tool filtering**: Excluded host-disallowed native skill names from the bridged skill catalog (`nativeSkillExcludedNames`) and bounded lazy tool list summaries (`lazyToolNames`).
- **AGY authentication status consistency**: Unified `isAgyAccountAuthenticated` across account routing and executor diagnostics, cleared stale `lastError` upon verified authentication, and reset verification state on auth failures.

---

For earlier releases (`v3.1.0` and prior), see the [GitHub tags](https://github.com/MorseWayne/dsh-octopus/tags).

[3.8.1]: https://github.com/MorseWayne/dsh-octopus/compare/v3.8.0...v3.8.1
[3.8.0]: https://github.com/MorseWayne/dsh-octopus/compare/v3.7.2...v3.8.0
[3.7.2]: https://github.com/MorseWayne/dsh-octopus/compare/v3.7.1...v3.7.2
[3.7.1]: https://github.com/MorseWayne/dsh-octopus/compare/v3.7.0...v3.7.1
[3.7.0]: https://github.com/MorseWayne/dsh-octopus/compare/v3.6.0...v3.7.0
[3.6.0]: https://github.com/MorseWayne/dsh-octopus/compare/v3.5.1...v3.6.0
[3.5.1]: https://github.com/MorseWayne/dsh-octopus/compare/v3.5.0...v3.5.1
[3.5.0]: https://github.com/MorseWayne/dsh-octopus/compare/v3.4.0...v3.5.0
[3.4.0]: https://github.com/MorseWayne/dsh-octopus/compare/v3.3.2...v3.4.0
[3.3.2]: https://github.com/MorseWayne/dsh-octopus/compare/v3.3.1...v3.3.2
[3.3.1]: https://github.com/MorseWayne/dsh-octopus/compare/v3.3.0...v3.3.1
[3.3.0]: https://github.com/MorseWayne/dsh-octopus/compare/v3.2.0...v3.3.0
[3.2.0]: https://github.com/MorseWayne/dsh-octopus/compare/v3.1.0...v3.2.0
