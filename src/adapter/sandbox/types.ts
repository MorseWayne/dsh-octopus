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
  agyStorageDir?: string | undefined;
  hostHome?: string | undefined;
  activeAccountHome?: string | undefined;
  accountHomes?: readonly string[] | undefined;
  executablePath?: string | undefined;
  additionalWritableRoots?: readonly string[] | undefined;
  additionalReadRoots?: readonly string[] | undefined;
  privateTmpRoot?: string | undefined;
  /** Recursive workspace scan to mask `.env*` files as empty inside confined bwrap runs (default: false — `.env*` stays readable for local tests/builds and is remounted read-only in workspace-write mode; set true to mask empty). */
  maskWorkspaceEnv?: boolean | undefined;
  /** True when the owning DSH session explicitly grants `danger-full-access` (disables host credential/env masking while preserving write boundaries and Octopus internal multi-account isolation). */
  hostFullAccess?: boolean | undefined;
}

export interface CoordinatorBwrapMaskOptions {
  readonly stateDir?: string | undefined;
  readonly agyStorageDir?: string | undefined;
  readonly hostHome?: string | undefined;
  readonly accountHome: string;
  readonly accountHomes?: readonly string[] | undefined;
  readonly executablePath: string;
  readonly privateRoot: string;
  readonly privateTmpRoot?: string | undefined;
  readonly preMountedUnderTmp?: readonly string[] | undefined;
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
  /** Optional custom AGY storage directory (`agyAcp.storageDir`) to mask alongside default AGY roots. */
  readonly agyStorageDir?: string | undefined;
  /** All known independent managed/host account HOMEs to mask when not the active account. */
  readonly accountHomes?: readonly string[] | undefined;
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
  /** True when the owning DSH session explicitly grants `danger-full-access`. */
  readonly hostFullAccess?: boolean | undefined;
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
