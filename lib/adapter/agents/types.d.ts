import type { AgentCapabilityManifest, LocalAgentEntryConfig, LocalAgentStatus } from '../../core/local-agents.ts';
import type { LocalAgentExecutionRequest, LocalAgentExecutionResult } from '../dsh/local-agent-executor.ts';
export type { LocalAgentExecutionRequest, LocalAgentExecutionResult };
export interface AgentAdapter {
    readonly manifest: AgentCapabilityManifest;
    /** The adapter can report a configured account or engine diagnostic before locating a CLI. */
    hasConfiguration?(): boolean;
    probe(entry: LocalAgentEntryConfig, options?: {
        signal?: AbortSignal;
    }): Promise<LocalAgentStatus>;
    executeTurn(request: LocalAgentExecutionRequest): Promise<LocalAgentExecutionResult>;
}
