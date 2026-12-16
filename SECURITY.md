# Security Model & Confinement Boundaries

DSH Octopus delegates tasks to local coding agent CLIs (**Codex**, **Antigravity / AGY**, and **OpenCode**) on the user's machine.

## Threat Model

Local agent CLIs installed by the user are treated as **trusted executables that may be influenced by untrusted prompt injection or repository content**. Confinement is designed to contain accidental or prompt-injected workspace escapes, credential exposure, and irreversible external side effects—**not** to defend against a malicious host process, local root attacker, or compromised user-installed binaries.

Security enforcement is converged onto a **single OS-level confinement layer** (`src/adapter/sandbox/`), complemented by a **thin, protocol-level delegated policy** (`src/adapter/acp/delegated-policy.ts`) and **host-side MCP tool gating**.

---

## Enforced Security Boundaries (S1–S5)

### S1. Filesystem Write Boundary & Safe Worktree Commit
- **Read-Only Turns (`read-only`)**: The workspace is mounted read-only inside Linux `bwrap` (`AgentConfinement`) or the CLI's native read-only sandbox (Codex). Engine-specific state paths (e.g., OpenCode's session database under `$XDG_DATA_HOME/opencode`) are explicitly whitelisted outside the workspace root.
- **Worktree Turns (`worktree` / `workspace-write`)**: The child agent may write only inside its isolated worktree (or explicitly permitted workspace root).
- **Safe Linked-Worktree `.git` Policy (`safe-commit`, Option A)**: When running inside a linked `octopus/*` Git worktree under Linux `bwrap`, `<main>/.git` is mounted **read-only** first, and **only** the minimal paths needed for local commits on the worktree's own branch are selectively bound writable:
  - `<main>/.git/worktrees/<self>`
  - `<main>/.git/objects`
  - `<main>/.git/refs/heads/octopus`
  - `<main>/.git/logs/refs/heads/octopus`
  - `<worktree>/.git` (the pointer file), `<main>/.git/config`, `<main>/.git/hooks`, `<main>/.git/HEAD`, `<main>/.git/index`, `<main>/.git/packed-refs`, and non-`octopus/*` refs (such as `refs/heads/main`) remain **kernel-locked read-only** (`EROFS`), preventing hook injection, config tampering, or mutating the user's primary branch while allowing normal `git add` / `git commit` inside the worktree.

### S2. Host Credential & Secret Masking
- Linux `bwrap` confinement masks sensitive host directories and files (`~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.docker`, Octopus `codex-accounts` stores, `.env*`, and private key files) with read-only empty `tmpfs` or `/dev/null` binds before executing child agent processes.
- Additional read roots (`additionalReadRoots` / `read_paths`) are canonicalized and rejected if they resolve inside any protected store or sensitive segment.

### S3. Host-Side MCP Tool Bridge Gating
- Host-executed MCP tools bypass the child's OS sandbox by design because they run in the DSH host process.
- Octopus enforces per-turn tool allowlists (`host-tool-policy.ts`), restricts read-only turns to read-only tools, and revokes bridge authority immediately on turn completion, cancellation, or abort.

### S4. No Unsandboxed Escalation & Thin External Redlines
- Delegated turns reject requests to escalate outside the sandbox (`danger-full-access`, unsandboxed execution).
- `src/adapter/acp/delegated-policy.ts` enforces semantic redlines that OS filesystem sandboxes cannot express: blocking remote Git mutations (`git push`, force-push, remote writes), destructive history resets (`git reset --hard`), credential exfiltration commands, privilege escalation (`sudo`, `su`, `doas`, `chmod +s`), and out-of-workspace path mutations.
- When a tool call is denied, the ACP host replies with `reject_once` so the agent can recover cleanly rather than aborting the entire turn.
- Delegated approval policies are consolidated to `auto` and `file-only` (legacy `review` configurations conservatively map to `file-only`).

### S5. Account & Session Isolation
- Managed account stores (`codex-accounts`, AGY account credentials, OpenCode native login) are isolated from sibling child processes and cannot be read via explicit `read_paths` or `image_paths`.
- Child session cancellation responds only to workspace root changes or session disposal—not unrelated UI approval-preset toggles in the parent session.

---

## Explicit Non-Goals

To avoid brittle over-engineering and false positives, Octopus intentionally does **not** attempt the following:

1. **No Binary ELF SHA-256 Pinning**: CLI compatibility is checked via semantic version floors (e.g., OpenCode `>= 2.0.0`), allowing routine CLI minor/patch upgrades without breaking execution.
2. **No Static Shell Command AST Whitelists**: Application-layer allowlists for normal developer commands (`pnpm`, `vitest`, `tsc`, `rg`, `git`, pipes) are intentionally avoided; OS confinement enforces workspace boundaries so normal engineering workflows work reliably.
3. **No In-Process Host Self-Defense**: Octopus trusts the DSH host process and same-user runtime; it does not treat sibling host modules as adversarial attackers.
4. **No Built-in VM/Container Runtime or Egress HTTP Proxy (V1)**: Confinement relies on OS-native sandboxing (`bwrap` on Linux / CLI native sandboxes). Outbound network egress filtering is outside V1 scope.
