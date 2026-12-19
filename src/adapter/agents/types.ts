import type { NativeStorage, AgentCapabilityManifest, LocalAgentEntryConfig, LocalAgentModelEntry, LocalAgentStatus } from '../../core/local-agents.ts';
import type { LocalAgentExecutionRequest, LocalAgentExecutionResult } from '../dsh/local-agent-executor.ts';

export type { LocalAgentExecutionRequest, LocalAgentExecutionResult };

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
  /** CLI-backed adapters require a probed executable. In-process adapters can run without one. */
  readonly requiresExecutable?: boolean;
  /** Account-backed child sessions require a live DSH root. */
  readonly requiresParent?: boolean;
  readonly manifest: AgentCapabilityManifest;
  /** Runtime support for internal views and skills. User read_paths still require manifest support. */
  canMountInternalReadRoots?(): boolean;
  /** The adapter can report a configured account or engine diagnostic before locating a CLI. */
  hasConfiguration?(): boolean;
  /** An explicit-only adapter can detect a conflicting pin without starting its CLI. */
  hasRoutingAccount?(accountId: string, model?: string): Promise<boolean>;
  probe(entry: LocalAgentEntryConfig, options?: { signal?: AbortSignal; nativeStorage?: NativeStorage; stateDir?: string; inheritHostConfig?: boolean; manualRefresh?: boolean }): Promise<LocalAgentStatus>;
  executeTurn(request: LocalAgentExecutionRequest): Promise<LocalAgentExecutionResult>;
}
