import type { AgentCapabilityManifest, LocalAgentEntryConfig, LocalAgentStatus } from '../../core/local-agents.ts';
import type { LocalAgentExecutionRequest, LocalAgentExecutionResult } from '../dsh/local-agent-executor.ts';

export type { LocalAgentExecutionRequest, LocalAgentExecutionResult };
export interface NativeSessionRequest {
  command: string;
  signal: AbortSignal;
  threadId: string;
  accountId?: string;
  action: 'sync' | 'rename' | 'archive' | 'restore';
  name: string;
}

export interface AgentAdapter {
  manageSession?(request: NativeSessionRequest): Promise<{ name?: string }>;
  /** Only project the current native catalog for an owner. Keep it out of the shared CLI cache. */
  readonly nativeLogin?: Pick<import('../engines/opencode/native-login.ts').NativeLogin, 'load' | 'project' | 'forget'>;
  /** CLI-backed adapters require a probed executable. In-process adapters can run without one. */
  readonly requiresExecutable?: boolean;
  /** Account-backed child sessions require a live DSH root. */
  readonly requiresParent?: boolean;
  readonly manifest: AgentCapabilityManifest;
  /** The adapter can report a configured account or engine diagnostic before locating a CLI. */
  hasConfiguration?(): boolean;
  /** An explicit-only adapter can detect a conflicting pin without starting its CLI. */
  hasRoutingAccount?(accountId: string, model?: string): Promise<boolean>;
  probe(entry: LocalAgentEntryConfig, options?: { signal?: AbortSignal }): Promise<LocalAgentStatus>;
  executeTurn(request: LocalAgentExecutionRequest): Promise<LocalAgentExecutionResult>;
}
