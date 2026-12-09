import type { DelegatedApprovalPolicy, LocalAgentContinuationMode } from '../../core/agent-adapter.ts';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { LiveTerminalPolicy } from './agy-terminal-permission.ts';
import { type LocalAgentRunEventKind, type LocalAgentTranscriptItem } from '../../core/local-agent-runs.ts';
import type { LocalAgentId } from '../../core/local-agents.ts';
import type { AgyAcpMcpServerSpec } from './local-agent-acp.ts';
import type { CodexLiveTurnHandle } from './local-agent-codex-rpc.ts';
export interface LocalAgentStreamEvent {
    kind: LocalAgentRunEventKind;
    summary: string;
    detail?: string;
    threadId?: string;
    usage?: Record<string, unknown>;
    /** Optional rich transcript block (created or updated in place by `id`). */
    transcript?: LocalAgentTranscriptItem;
}
export interface LocalAgentBridgeBinding {
    readonly toolNames?: readonly string[];
    readonly serverName: string;
    toAcpMcpServer(options?: {
        preferHttp?: boolean;
        name?: string;
    }): AgyAcpMcpServerSpec;
    toCodexServerConfig(): Record<string, unknown>;
}
export type { LocalAgentContinuationMode } from '../../core/agent-adapter.ts';
export interface LocalAgentExecutionRequest {
    agent: LocalAgentId;
    parentAgent?: Agent;
    inWorktree?: boolean;
    approvalPolicy?: DelegatedApprovalPolicy;
    requiresStrictReadOnly?: boolean;
    accountId?: string;
    routeSummary?: string;
    /** Empty for in-process adapters without an executable. */
    command: string;
    cliModel: string;
    cliEffort?: string;
    prompt: string;
    /** Separate system/developer instructions delivered via structured protocol channels. */
    systemInstructions?: string;
    /** Policy change notice prepended on thread resume when instructions changed mid-thread. */
    policyUpdateNotice?: string;
    /** Prior session summary prefix (WITHOUT the current prompt) used if a resumed thread expired on disk. */
    fallbackHistoryContext?: string;
    /** Complete fallback prompt (including prior turn summary and current prompt) if supplied directly. */
    fallbackHistoryPrompt?: string;
    cwd: string;
    allowWrite: boolean;
    agyPermissionReview?: boolean;
    agyLiveTerminalPolicy?: LiveTerminalPolicy;
    timeoutMs: number;
    signal: AbortSignal;
    /** Optional existing CLI thread/conversation ID to continue in-place. */
    resumeThreadId?: string;
    /** 1-based turn index so resumed turns generate distinct transcript item IDs. */
    turnIndex?: number;
    /** Codex Fast Mode preference (`true` = priority, `false` = default standard speed, `undefined` = inherit). */
    fastMode?: boolean;
    /** Whether the selected Codex model advertises the `priority` service tier. */
    modelSupportsFastTier?: boolean;
    /** Optional per-turn DSH loopback MCP capability bridge. */
    capabilityBridge?: LocalAgentBridgeBinding;
    /** Optional live turn control handle (Codex `turn/steer` / `turn/interrupt`). */
    onLiveControl?: (control: CodexLiveTurnHandle | undefined) => void;
    onEvent?: (event: LocalAgentStreamEvent) => void;
}
export interface LocalAgentExecutionResult {
    response: string;
    durationMs: number;
    threadId?: string;
    usage?: Record<string, unknown>;
    continuationMode?: LocalAgentContinuationMode;
    resumedVia?: 'resume' | 'load';
    fastApplied?: boolean;
    systemDelivery?: 'meta_append' | 'prompt_prefix' | 'developer_instructions';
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
/** Compatibility entry point for the built-in structured executors. */
export declare function runStructuredLocalAgentTask(request: LocalAgentExecutionRequest): Promise<LocalAgentExecutionResult>;
