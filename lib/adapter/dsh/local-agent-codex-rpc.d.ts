import type { LocalAgentExecutionRequest, LocalAgentExecutionResult } from './local-agent-executor.ts';
type Fields = Record<string, unknown>;
export interface CodexLiveTurnHandle {
    steer(promptText: string): Promise<boolean>;
    interrupt(): Promise<void>;
}
export interface CodexRpcExecutionRequest extends Omit<LocalAgentExecutionRequest, 'agent'> {
    agent?: 'codex';
    developerInstructions?: string;
    developerInstructionsOnResume?: string;
    policyUpdateNotice?: string;
    /** Complete replacement turn input, including history and the current request. */
    fallbackHistoryPrompt?: string;
    fastMode?: boolean;
    modelSupportsFastTier?: boolean;
    bridgeServerName?: string;
    /** Per-server config fields, e.g. { url, http_headers } or { command, args, env }. */
    bridgeServerConfig?: Fields;
    requireBridgeConnected?: boolean;
    onHandleReady?: (handle: CodexLiveTurnHandle) => void;
}
export interface CodexRpcExecutionResult extends Omit<LocalAgentExecutionResult, 'continuationMode'> {
    threadId: string;
    fastApplied: boolean;
    continuationMode: 'started' | 'resumed' | 'restarted_with_history';
}
export declare function extractCodexDefaultServiceTier(configReadResult: unknown): string | undefined;
export declare function runCodexRpcTask(req: CodexRpcExecutionRequest): Promise<CodexRpcExecutionResult>;
export {};
