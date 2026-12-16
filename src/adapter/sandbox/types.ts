export type ConfinementMode = 'read-only' | 'workspace-write';

export type GitWritePolicy = 'safe-commit' | 'read-only';

export type ConfinementBackend = 'bwrap' | 'seatbelt' | 'landlock' | 'windows-acl';

export interface HostSandboxPolicy {
  readonly sessionId: string;
  readonly mode: ConfinementMode;
  readonly workspaceRoot: string;
  readonly additionalWritableRoots?: readonly string[];
}

export interface HostSandboxConfine {
  confine(
    argv: readonly string[],
    policy: HostSandboxPolicy,
    signal?: AbortSignal,
  ): Promise<{ argv: string[]; enforcement: string }>;
}

export interface DelegatedBwrapMaskOptions {
  workspaceRoot: string;
  mode: 'read-only' | 'workspace-write' | 'danger-full-access';
  stateDir?: string | undefined;
  hostHome?: string | undefined;
  activeAccountHome?: string | undefined;
  executablePath?: string | undefined;
  additionalWritableRoots?: readonly string[] | undefined;
  additionalReadRoots?: readonly string[] | undefined;
  privateTmpRoot?: string | undefined;
  /** Recursive workspace scan to mask `.env*` files inside confined bwrap runs (default: true; set false to opt out). */
  maskWorkspaceEnv?: boolean | undefined;
}

export interface ConfinementSpec {
  readonly sessionId: string;
  readonly mode: ConfinementMode;
  readonly workspaceRoot: string;
  /** Extra writable roots owned by the engine (e.g. AGY profile state or OpenCode data dir). */
  readonly engineWritableRoots?: readonly string[] | undefined;
  /** Extra canonical read-only paths outside workspaceRoot (e.g. explicit read_paths / skills). */
  readonly additionalReadRoots?: readonly string[] | undefined;
  /** Current engine account HOME/data root kept visible while masking sibling accounts. */
  readonly activeAccountHome?: string | undefined;
  /** Resolved CLI executable path kept visible inside private /tmp setups. */
  readonly executablePath?: string | undefined;
  /** Octopus state directory used to mask sibling managed account stores (e.g. codex-accounts). */
  readonly stateDir?: string | undefined;
  /** Override host HOME for testing. */
  readonly hostHome?: string | undefined;
  /**
   * Git metadata write policy in `workspace-write` mode.
   * - `'safe-commit'` (default): allows local commits on isolated `octopus/*` linked worktree
   *   branches while keeping `<worktree>/.git`, `<main>/.git/config`, `hooks/`, `HEAD`, `index`,
   *   `packed-refs`, and `refs/heads/main` strictly read-only.
   * - `'read-only'`: keeps all `.git` metadata read-only.
   */
  readonly gitWritePolicy?: GitWritePolicy | undefined;
  /** Reserved for future egress proxy integration; V1 supports `'inherit'` and `'none'` (Linux bwrap). */
  readonly network?: 'inherit' | 'none' | undefined;
}

export interface ConfinedLaunch {
  readonly argv: string[];
  readonly cwd: string;
  readonly backend: ConfinementBackend;
  readonly enforcement: 'full' | 'partial';
}

export interface AgentConfinement {
  canConfine(): boolean;
  prepare(
    command: readonly string[],
    spec: ConfinementSpec,
    signal?: AbortSignal,
  ): Promise<ConfinedLaunch>;
}
