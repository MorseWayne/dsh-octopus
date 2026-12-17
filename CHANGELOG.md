# Changelog

All notable changes to **dsh-octopus** are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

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

[3.2.0]: https://github.com/MorseWayne/dsh-octopus/compare/v3.1.0...v3.2.0
