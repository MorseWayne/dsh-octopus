import { type LocalAgentRunEventKind, type LocalAgentTranscriptItem } from '../../core/local-agent-runs.ts';
import type { LocalAgentId } from '../../core/local-agents.ts';
export interface LocalAgentStreamEvent {
    kind: LocalAgentRunEventKind;
    summary: string;
    detail?: string;
    threadId?: string;
    usage?: Record<string, unknown>;
    /** Optional rich transcript block (created or updated in place by `id`). */
    transcript?: LocalAgentTranscriptItem;
}
export interface LocalAgentExecutionRequest {
    agent: LocalAgentId;
    command: string;
    cliModel: string;
    cliEffort?: string;
    prompt: string;
    cwd: string;
    allowWrite: boolean;
    timeoutMs: number;
    signal: AbortSignal;
    /** Optional existing CLI thread/conversation ID to continue in-place. */
    resumeThreadId?: string;
    /** 1-based turn index so resumed turns generate distinct transcript item IDs. */
    turnIndex?: number;
    onEvent?: (event: LocalAgentStreamEvent) => void;
}
export interface LocalAgentExecutionResult {
    response: string;
    durationMs: number;
    threadId?: string;
    usage?: Record<string, unknown>;
}
export declare function buildCodexExecArgs(request: Pick<LocalAgentExecutionRequest, 'cliModel' | 'cliEffort' | 'allowWrite' | 'cwd' | 'resumeThreadId'>): string[];
export declare function buildAgyReadOnlySettings(): Record<string, unknown>;
export declare function buildAgyStreamInput(prompt: string): string;
export declare function buildAgyPrintArgs(request: Pick<LocalAgentExecutionRequest, 'cliModel' | 'cliEffort' | 'allowWrite' | 'resumeThreadId'> & {
    prompt?: string;
}): string[];
export declare function parseCodexStreamLine(rawLine: string): LocalAgentStreamEvent | undefined;
export interface AgyStreamParserState {
    buffersByStep: Map<number, string>;
    thinkingByStep: Map<number, string>;
    lastMessageEmitAt: number;
}
export declare function createAgyStreamParserState(): AgyStreamParserState;
export declare function parseAgyStreamLine(rawLine: string, state: AgyStreamParserState): LocalAgentStreamEvent | undefined;
interface ParsedOutput {
    response?: string;
    threadId?: string;
    usage?: Record<string, unknown>;
    error?: string;
}
export declare function parseCodexExecJsonl(stdout: string): ParsedOutput;
export declare function parseAgyJsonOutput(stdout: string): ParsedOutput;
export declare function runLocalAgentTask(request: LocalAgentExecutionRequest): Promise<LocalAgentExecutionResult>;
export {};
