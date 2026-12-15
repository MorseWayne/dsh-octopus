# DSH Octopus

> **One brain, many tentacles — the multi-agent Dispatch Center & workbench for DeepSeek Harness (DSH).**  
> Open **Dispatch Center** in the left sidebar to coordinate **Codex CLI**, the embedded **Antigravity (AGY)** engine, and **OpenCode** in one place—or run `/octo` in any chat to check status, run diagnostics, or preview routes.

## Key Highlights

### 1. Three local engines coordinated from one brain
Stop jumping between terminals and re-explaining your repository. State the goal once in DSH and Octopus routes it to the best-fit local agent (DSH continues to manage its own subagents and Teams independently):
- **Codex CLI**: Deep refactors, complex debugging, rigorous reviews, and fast execution—keeps your local CLI login and optionally manages extra ChatGPT accounts with automatic selection.
- **Embedded AGY engine**: Frontier multi-model workflows (Gemini / Claude), UI & visual tasks, and broad discovery—includes a built-in multi-account OAuth console with 5-hour and 7-day quota tracking.
- **OpenCode (native sign-in, 2.5.0 / 2.5.1)**: Dispatches to providers already signed in on your local OpenCode service, supporting read-only review, offline isolated multi-file edits, **live turn steering**, connection health & Console usage views, and reviewed one-off text requests.

### 2. Configure rules, skills, memory, and MCP once in DSH—share on demand
No more duplicating prompts, Skills, and MCP servers across every CLI:
- **Codex & AGY**: Re-authorized at the start of every turn. Narrowing the selection or turning off sharing immediately blocks new calls and withholds pending results. Large toolsets switch automatically to lazy discovery (`dsh_discover_tools` / `dsh_call_tool`) to save context while filtering recursive delegation, duplicate file/shell tools, and memory writes.
- **OpenCode**: Supports per-turn approved `sharedContext` queries across project code, repository docs, Mnemon documents/memories, and standalone text skills; supports allowlisted DSH MCP tools with per-call approval on read-only turns, named single-turn text skill sharing (`skillName`), and approved PNG image delivery to multimodal signed-in models.

### 3. Benchmark-aware scenario routing & effort-aware account selection
- Ships with **13 built-in engineering categories** plus custom categories, **3 delegation modes** (Passive / Specialist-first / Lead coordinator), and a cached **FrontierCode & Terminal-Bench** benchmark board.
- Control exactly which agents participate in automatic routing (**Scenario routing → Agents in automatic routing**; Codex and AGY on by default, OpenCode opt-in so paid subscriptions are never used unexpectedly).
- For the same model on unpinned tasks, Octopus prefers accounts that support the scenario's saved reasoning effort and explains any fallback—testable anytime for free via `/octo preview [category]`.

### 4. Kernel-level sandboxing, dirty-workspace worktrees & owning-chat Smart Merge
- **Safe read-only defaults**: Scouting and code review default to read-only inside a Linux Bubblewrap sandbox that blocks out-of-workspace reads, `.env` secret leaks, and stray writes. Codex, AGY, and OpenCode all follow the single global write policy (read-only by default).
- **Clean parallel edits even in a dirty repo**: Isolated Git worktrees start from HEAD, optionally carry uncommitted edits, share ignored dependencies like `node_modules` via fresh read-only snapshots, and run isolated setup commands. OpenCode edits execute in offline copies with credentials strictly isolated from workspace tools.
- **Tight human-in-the-loop workflow**: Stream live SSE reasoning, tool calls, and command outputs; **Steer** live turns or **Enqueue** follow-ups; hand off tasks across agents; annotate specific diff lines to resume the exact session losslessly.
- **Owning-chat Smart Merge**: Queue completed worktrees for review right inside the owning chat—the lead verifies requirement coverage and sends concrete gaps back to the original agent (0–3 repair rounds, default 2), then validates the combined candidate in a temporary Git object store and offline Bubblewrap sandbox against pinned `main` `typecheck` / `build` / `test` scripts without touching overlapping local edits, advancing local `main` atomically only when all checks pass (never pushes remotely).

### 5. Lightweight native Web workbench built for DSH 0.3.0-rc.2
Lives right in the DSH sidebar with zero extra desktop app and zero editor lock-in, backed by native DSH session activities, slimmed schemas, and a lazy tool registry for faster startup and leaner context usage.

---

## Quick Start

1. **Check your agents**: Open **Dispatch Center → Agents & accounts**. Use **Manage accounts** for Codex or AGY. For OpenCode, sign in on the local official Linux x64 2.5.0 / 2.5.1 service, enable OpenCode, save, and use **View providers**. Run refresh or `/octo doctor` whenever status looks stale.
2. **Set work style & scenario routing**: Choose delegation mode, global write policy, reasoning effort, and worktree automation in **Work style**; configure participating agents and primary/fallback models in **Scenario routing**, save, and preview routes locally.
3. **Collaborate & merge**: Delegate naturally in chat or launch parallel tasks in **Workbench**; inspect pure baseline diffs, leave line-level feedback to iterate, and use **Smart merge** to verify and land changes cleanly on local `main`.

> Chat shortcuts: `/octo status` · `/octo runs` · `/octo preview [category]` · `/octo doctor`

---

## Safety & Operational Notes

- **Draft vs. immediate changes**: Agent switches, command paths, routing, write policy, and shared tools share one draft and apply on Save. AGY engine settings save separately. **Account actions take effect immediately** and cannot be undone by discarding a draft.
- **Local edit protection**: Ordinary merge targets the current checkout; Smart Merge targets local `main`. Both refuse to overwrite overlapping local edits (including different lines of the same file or identical untracked files)—commit, move, or `git stash` overlapping paths first while unrelated staged changes stay intact.
- **OpenCode specifics**: Signed-in models only (anonymous public models and legacy bindings are retired). Edits require a model marked **Supports edits** and a writable owning session. Single-PNG chat approval and one-off text requests require explicit confirmation; handoffs accept text only. See the [OpenCode guide (中文)](opencode.zh.md).
- **Manual check reproduction**: Run `node --experimental-strip-types scripts/check-final-code.mjs /path/to/source-snapshot /path/to/target-repository` from the plugin source directory (Smart Merge batches containing OpenCode native worktrees run in separate isolated copies without main-checkout dependencies).

## Compatibility & Defaults

- **Target host**: DSH **`0.3.0-rc.2`** on Node.js `>=24`.
- **Safe defaults**: Global write policy defaults to read-only; OpenCode automatic participation defaults to off.
- **Storage**: Config row `octopus`; run history in `~/.dsh/storages/octopus/`; embedded AGY reuses `~/.dsh/agy-acp/` (and automatically yields without conflict if standalone `@morsewayne/dsh-agy-acp` is also enabled).
