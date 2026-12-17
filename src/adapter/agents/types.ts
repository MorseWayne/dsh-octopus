import type { NativeStorage, AgentCapabilityManifest, LocalAgentEntryConfig, LocalAgentModelEntry, LocalAgentStatus } from '../../core/local-agents.ts';
import type { LocalAgentExecutionRequest, LocalAgentExecutionResult } from '../dsh/local-agent-executor.ts';

export type { LocalAgentExecutionRequest, LocalAgentExecutionResult };

export interface NativeLoginWorkspace {
  readonly path: string;
  readonly dev: bigint;
  readonly ino: bigint;
}

export interface NativeLoginIntentOptions {
  image?: boolean;
  shell?: boolean;
  projection?: boolean;
  setup?: { sharedDirs?: readonly string[]; command?: string };
  write?: boolean;
  resume?: { run: string; owner: string; turn: number; thread: string };
  skill?: boolean;
  proposal?: string;
  requireLoad?: boolean;
}

export interface NativeLoginTurnView {
  readonly write: boolean;
  readonly resume?: { readonly run: string; readonly owner: string; readonly turn: number; readonly thread: string } | undefined;
}

export interface NativeLoginIntent {
  readonly [key: symbol]: unknown;
}

export interface NativeLoginLifecycle {
  load(base: LocalAgentStatus, force: boolean, requested?: string, storage?: NativeStorage): Promise<void>;
  project(base: LocalAgentStatus, storage?: NativeStorage): LocalAgentStatus;
  forget(runId: string): void;
  previewCurrent?(row: LocalAgentModelEntry): () => boolean;
  authorizeWorkspace?(root: string, cwd: string): Promise<NativeLoginWorkspace>;
  createIntent?(
    row: LocalAgentModelEntry,
    automatic: boolean,
    workspace: NativeLoginWorkspace,
    check: () => void,
    options?: NativeLoginIntentOptions,
  ): NativeLoginIntent;
  readTurn?(request: NativeLoginIntent): NativeLoginTurnView | undefined;
}

export type NativeSessionResult = {
  name?: string;
  status?: 'unsupported' | 'already_missing' | 'skipped' | 'busy' | 'failed' | 'deleted' | 'archived';
};

export interface NativeSessionRequest {
  nativeStorage?: NativeStorage;
  inheritHostConfig?: boolean;
  cwd?: string;
  stateDir?: string;
  command: string;
  signal: AbortSignal;
  threadId: string;
  accountId?: string;
  action: 'sync' | 'rename' | 'archive' | 'restore' | 'delete';
  name?: string;
}

export interface AgentAdapter {
  manageSession?(request: NativeSessionRequest): Promise<NativeSessionResult>;
  /** Only project the current native catalog for an owner. Keep it out of the shared CLI cache. */
  readonly nativeLogin?: NativeLoginLifecycle;
  /** CLI-backed adapters require a probed executable. In-process adapters can run without one. */
  readonly requiresExecutable?: boolean;
  /** Account-backed child sessions require a live DSH root. */
  readonly requiresParent?: boolean;
  readonly manifest: AgentCapabilityManifest;
  /** The adapter can report a configured account or engine diagnostic before locating a CLI. */
  hasConfiguration?(): boolean;
  /** An explicit-only adapter can detect a conflicting pin without starting its CLI. */
  hasRoutingAccount?(accountId: string, model?: string): Promise<boolean>;
  probe(entry: LocalAgentEntryConfig, options?: { signal?: AbortSignal; nativeStorage?: NativeStorage; stateDir?: string; inheritHostConfig?: boolean; manualRefresh?: boolean }): Promise<LocalAgentStatus>;
  executeTurn(request: LocalAgentExecutionRequest): Promise<LocalAgentExecutionResult>;
}
