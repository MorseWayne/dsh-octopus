import type { LocalAgentId, LocalAgentStatus } from '../../core/local-agents.ts';
import type { AgentAdapter } from './types.ts';
export declare function candidateBinaryPaths(id: LocalAgentId, env?: NodeJS.ProcessEnv): string[];
export declare function resolveLocalAgentCommand(id: LocalAgentId, configuredCommand?: string, env?: NodeJS.ProcessEnv): {
    command?: string;
    error?: string;
};
export declare function envWithBinaryDir(command: string, baseEnv?: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
export declare function envForLocalAgent(id: LocalAgentId, command: string, baseEnv?: NodeJS.ProcessEnv): NodeJS.ProcessEnv;
type ProbeOutput = Pick<LocalAgentStatus, 'models' | 'signedIn' | 'quota' | 'defaultServiceTier' | 'error'>;
export declare function cliProbe(id: string, label: string, probeModels: (command: string, signal?: AbortSignal) => Promise<ProbeOutput>): AgentAdapter['probe'];
export {};
