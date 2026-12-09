import { type LiveTerminalPolicy } from './agy-terminal-permission.ts';
import type { LocalAgentStreamEvent } from './local-agent-executor.ts';
export type AgyAcpMcpServerSpec = {
    name: string;
    command: string;
    args: string[];
    env: Array<{
        name: string;
        value: string;
    }>;
} | {
    type: 'http';
    name: string;
    url: string;
    headers: Array<{
        name: string;
        value: string;
    }>;
};
export interface AgyAcpTurnRequest {
    command: string;
    cliModel: string;
    cliEffort?: string;
    prompt: string;
    systemInstructions?: string;
    fallbackHistoryPrompt?: string;
    cwd: string;
    allowWrite: boolean;
    agyPermissionReview?: boolean;
    agyLiveTerminalPolicy?: LiveTerminalPolicy;
    timeoutMs: number;
    signal: AbortSignal;
    resumeThreadId?: string;
    turnIndex?: number;
    mcpServers?: readonly AgyAcpMcpServerSpec[];
    resolveMcpServers?: (caps: {
        mcpHttp: boolean;
    }) => readonly AgyAcpMcpServerSpec[] | Promise<readonly AgyAcpMcpServerSpec[]>;
    bridgeServerName?: string;
    extraArgs?: readonly string[];
    onEvent?: (event: LocalAgentStreamEvent) => void;
}
export interface AgyAcpTurnResult {
    response: string;
    durationMs: number;
    threadId?: string;
    usage?: Record<string, unknown>;
    continuationMode: 'new_thread' | 'resumed_thread' | 'restarted_with_history';
    systemDelivery?: 'meta_append' | 'prompt_prefix';
}
type Policy = Pick<AgyAcpTurnRequest, 'allowWrite' | 'cwd' | 'bridgeServerName'>;
type Decision = {
    outcome: {
        outcome: 'selected';
        optionId: string;
    } | {
        outcome: 'cancelled';
    };
};
export declare function evaluateAgyPermissionRequest(params: unknown, policy: Policy): Decision;
export declare function runAgyAcpTurn(request: AgyAcpTurnRequest): Promise<AgyAcpTurnResult>;
export {};
