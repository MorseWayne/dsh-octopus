import type { McpToolView } from '../../../../core/agy-mcp-step.ts';
import type { FinishReason } from '@deepseek-ai/dsh-llm';
import type { AcpToolCallContentEntry, AcpToolCallUpdate, AcpUsage, SessionUpdatePayload } from '../acp/protocol.ts';
import { type CallUsage, type CallUsageSource } from '../acp/transcript-usage.ts';
import { PromptDiagnostics } from '../acp/prompt-diagnostics.ts';
import type { McpToolResult } from '../../../../core/agy-mcp-result.ts';
export interface NormalizedLocation {
    path: string;
    line?: number;
}
export interface MergedToolCall {
    toolCallId: string;
    step: number;
    name?: string;
    kind?: string;
    title?: string | undefined;
    rawInput?: unknown;
    args?: Record<string, unknown>;
    locations?: NormalizedLocation[] | undefined;
    rawOutput?: unknown;
    content?: AcpToolCallContentEntry[];
    status: 'pending' | 'in_progress' | 'completed' | 'failed';
    settled: boolean;
    /** Counts are taken before bounded ingestion can drop array members. */
    editChunkCount?: number | undefined;
    /** Reference to the last bounded ACP diff frame, even if a later receipt contains only text. */
    diffFrame?: {
        entries: AcpToolCallContentEntry[];
        final: boolean;
        incomplete: boolean;
    };
    /** Order of the last material change to the tool outcome (not a duplicate frame). */
    outcomeOrder: number;
}
export interface ToolCompletionResult {
    tool: MergedToolCall | null;
    aborted: boolean;
    runError?: string;
}
export type DelegatedMcpResult = McpToolResult;
export interface MidTurnMessage {
    readonly key: string;
    readonly source: string;
    readonly text: string;
}
export interface PendingMcpCall {
    readonly itemIndex: number;
    readonly name: string;
    readonly args: Record<string, unknown>;
    emitted: boolean;
    settled: boolean;
    outcomeOrder: number;
    receipt?: 'success' | 'failed';
    resolve: (result: DelegatedMcpResult) => void;
    reject: (err: Error) => void;
    cleanupAbort?: (() => void) | undefined;
    /** Exists only while preparing an attachment for this exact MCP call. */
    receiptRead?: AbortController | undefined;
}
export type RunItem = {
    kind: 'update';
    update: SessionUpdatePayload;
} | {
    kind: 'mcp-call';
    call: PendingMcpCall;
} | {
    kind: 'done';
    stopReason: string;
    reason: FinishReason;
    usage?: AcpUsage | undefined;
} | {
    kind: 'error';
    error: Error;
    noAccountFailover?: boolean;
};
export declare function normalizeLocations(raw: unknown, maxItems?: number): NormalizedLocation[] | undefined;
/**
 * In-memory live recording of one `session/prompt` turn.
 *
 * Aggregates incremental `tool_call` / `tool_call_update` frames by `toolCallId`,
 * lets `AcpAdapter` cut a DSH span as soon as a tool starts, and lets `agy_acp_tool`
 * await real completion (propagating cancellation to `session/cancel`).
 */
export declare class AcpRunRecording {
    readonly id: string;
    readonly items: RunItem[];
    readonly toolResults: Map<number, AcpToolCallUpdate>;
    private readonly toolCalls;
    private readonly preEditCalls;
    private readonly stepToToolCallId;
    private readonly emittedToolCallIds;
    private readonly mcpCalls;
    private readonly suppressedMcpToolCallIds;
    private readonly deferredNativeToolIds;
    private readonly pendingToolResults;
    private readonly seenMidTurnMessages;
    private readonly pendingMidTurnMessages;
    private waiters;
    private recovery?;
    private cancelled;
    private settled;
    private runError?;
    private cancelHandler;
    /** True when this recording delegates `dsh-tools` reverse MCP calls as native DSH tool steps. */
    delegatesMcp: boolean;
    listMcpTools?: McpToolView | undefined;
    /** Monotonic next-to-consume index into `items`, preserved across deferred native tool spans. */
    cursor: number;
    readonly diagnostics: PromptDiagnostics;
    private eventOrder;
    private conclusionOrder;
    private denialOrder;
    private readonly unobservedGrants;
    private released;
    readonly owner: string | undefined;
    private readonly preEdit;
    constructor(id?: string, owner?: string, preEdit?: (tc: AcpToolCallUpdate) => NormalizedLocation[] | undefined);
    private unansweredToolIssue;
    finishReason(stopReason: string): FinishReason;
    /** Explicitly release only after the adapter consumes (or abandons) the final span. */
    releaseRecording(): void;
    get isReleased(): boolean;
    get isCancelled(): boolean;
    get canEvict(): boolean;
    get isSettled(): boolean;
    setCancelHandler(fn: (() => void) | null): void;
    requestCancel(reason?: Error): void;
    expectToolResult(itemIndex: number): void;
    expectsToolResult(itemIndex: number): boolean;
    acknowledgeToolResults(): void;
    canResolveMcpCall(itemIndex: number): boolean;
    collectMidTurnMessages(messages: readonly MidTurnMessage[]): void;
    inheritMidTurnMessageKeys(previous: AcpRunRecording): void;
    undeliveredMidTurnMessages(): MidTurnMessage[];
    markMidTurnMessagesDelivered(): void;
    allowApprovalRecovery(toolId: string, policy: string): void;
    claimApprovalRecovery(step: number): string | undefined;
    isToolEmitted(toolCallId: string): boolean;
    markToolEmitted(toolCallId: string): void;
    getToolCall(key: string | number): MergedToolCall | undefined;
    isSuppressedMcpTool(toolCallId: string): boolean;
    hasUnsettledSuppressedMcpTool(): boolean;
    hasPendingUnemittedMcpCall(): boolean;
    deferNativeTool(toolCallId: string): void;
    takeReadyDeferredNativeTools(): MergedToolCall[];
    enqueueMcpCall(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<DelegatedMcpResult>;
    resolveMcpCall(itemIndex: number, result: DelegatedMcpResult): boolean;
    rejectMcpCall(itemIndex: number, error: Error): boolean;
    failAllPendingMcpCalls(error: Error): void;
    /** Latest known live context occupancy, retained for terminal fallback when no transcript exists. */
    contextUsed: number | undefined;
    private usageSource;
    private pendingUsage;
    private hasModelOutputSinceLastUsage;
    private spanUsageCount;
    private compacted;
    private inlineMessageAcc;
    private inlineMessageOverflow;
    private sawThoughtOrTool;
    get hasThoughtOrTool(): boolean;
    get inlineMessageText(): string | undefined;
    /** Attach agy's per-call usage source (the transcript tailer) for this run. */
    attachUsageSource(source: CallUsageSource): void;
    get hasUsageSource(): boolean;
    get consumedSpanUsageCount(): number;
    /** Pull newly completed model calls into the current DSH step; returns how many arrived. */
    flushUsage(): number;
    get hasPendingUsage(): boolean;
    /**
     * Whether a new model call is expected before this tool-call batch.
     * When a single model call streams multiple concurrent tool calls split across consecutive DSH spans,
     * subsequent spans see neither new model text/thought nor all prior tools settled, so waiting 160ms
     * polling the transcript would only burn wall-clock latency with zero new PLANNER_RESPONSE records.
     */
    expectsNewCallUsage(currentBatchToolCallIds: ReadonlySet<string>): boolean;
    /** Usage of the model calls since the previous DSH step, or null when none arrived (never re-billed). */
    consumeSpanUsage(): CallUsage | null;
    /** Release intermediate streaming frames once this run is settled and no longer active. */
    compactSettled(): void;
    pushUpdate(update: SessionUpdatePayload): number;
    finish(stopReason: string, usage?: AcpUsage, reason?: FinishReason): void;
    fail(error: Error, noAccountFailover?: boolean): void;
    waitFor(index: number, signal?: AbortSignal): Promise<RunItem | null>;
    /** Wait up to `timeoutMs` for an item at `index` to arrive; returns null immediately on timeout/settle/abort. */
    waitForWithin(index: number, timeoutMs: number, signal?: AbortSignal): Promise<RunItem | null>;
    waitForToolCompletion(key: string | number, signal?: AbortSignal): Promise<ToolCompletionResult>;
    private waitOnce;
    private waitOnceWithTimeout;
    private wakeAll;
}
export declare class AcpRunStore {
    private readonly runs;
    private readonly latestByOwner;
    private readonly superseded;
    private readonly hostTurns;
    private readonly recordingTurns;
    beginHostTurn(owner: string, turn: number): void;
    endHostTurn(owner: string, turn: number): void;
    closeOwnerTurn(owner: string): void;
    create(owner?: string, preEdit?: (tc: AcpToolCallUpdate) => NormalizedLocation[] | undefined): AcpRunRecording;
    get(runId: string): AcpRunRecording | undefined;
    getActiveForOwner(owner: string): AcpRunRecording | undefined;
    /** A finished ACP producer may still have output to drain after a tool receipt in the same DSH turn. */
    getContinuationForOwner(owner: string): AcpRunRecording | undefined;
    hasHostTurn(run: AcpRunRecording): boolean;
    cancelActiveForOwner(owner: string, reason?: Error): void;
    isLatestForOwner(run: AcpRunRecording): boolean;
    forget(runId: string): void;
}
export declare function encodeMirrorCallId(runId: string, itemIndex: number): string;
export declare function decodeMirrorCallId(callId: string): {
    runId: string;
    itemIndex: number;
} | null;
