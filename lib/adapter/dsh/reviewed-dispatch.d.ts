import type { LocalAgentPreviewRequest, LocalAgentPreviewSelection } from '../../core/local-agent-runs.ts';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { ToolCallId } from '@deepseek-ai/dsh-llm';
import type { ToolDefinition, ToolExecution, ToolRunContext } from '@deepseek-ai/dsh-tools';
import { type RoutingConfig } from '../../core/routing-policy.ts';
import { type AuthorizedRoute } from './authorization.ts';
import { type ReviewedCoverage } from './reviewed-coverage.ts';
declare module '@deepseek-ai/dsh-llm' {
    interface LlmRequestPurposeMap {
        'team-router-review': true;
    }
}
export declare const REVIEWED_TOOL = "reviewed_subagent";
export declare const SMART_TOOL = "smart_subagent";
type ManagedEntry = typeof SMART_TOOL | typeof REVIEWED_TOOL | 'team_route_delegate';
export declare const SMART_HINT = "For new delegations use smart_subagent with an active category. The scenario primary and fallback are checked in order. Effort follows task difficulty unless explicitly set.";
interface Access {
    previewLocal?(req: LocalAgentPreviewRequest, signal: AbortSignal): Promise<{
        ok: true;
        selection: LocalAgentPreviewSelection;
    } | {
        ok: false;
        error: string;
        reason?: 'effort-profile';
    }>;
    config(): RoutingConfig;
    root(agent: Agent): boolean;
    teamLead(agent: Agent): boolean;
    teamTool(agent: Agent): ToolDefinition | undefined;
    checkTeamTask(agent: Agent, taskId: string, expectedRevision?: number): number;
    grants(agent: Agent): readonly AuthorizedRoute[] | null;
}
export declare function bounded<T>(signal: AbortSignal, promise: Promise<T>): Promise<T>;
export interface ReviewerProbeResult {
    /** prepareCall returned the requested single-use call, not proof of upstream delivery. */
    prepared: boolean;
    /** Entered the Host's prepared stream method, not confirmation of a provider receipt or billing. */
    streamInvoked: boolean;
    /** Saw nonempty Host text/reasoning content before termination, not proof of a remote response or valid verdict. */
    responseObserved: boolean;
    outcome: 'approved' | 'abstained' | 'invalid-response' | 'prepare-failed' | 'stream-failed' | 'cancelled' | 'timeout';
}
/** One fixed-data diagnostic, not dispatch, authorization, transport attestation or an agent tool.
 * The host action must authorize and check the exact route before calling. alpha.4 exposes no
 * per-call retry knob; this single prepared stream never enters agent-loop request recovery. */
export declare function runReviewerProbe(ctx: Pick<Context, 'llm'>, target: Readonly<{
    provider: string;
    model: string;
}>, signal: AbortSignal): Promise<ReviewerProbeResult>;
/** @internal Alpha.3's log has a call id but no execution token. Bind the two once,
 * synchronously, within the exact step that recorded the call. */
export declare class NativeOuterStep {
    readonly turn: number;
    readonly step: number;
    readonly seq: number;
    private readonly calls;
    constructor(turn: number, step: number, seq: number);
    record(call: {
        turn: number;
        step: number;
        callId: ToolCallId;
        name: string;
        arguments: string;
    }): void;
    close(id: ToolCallId): void;
    claim(exec: Pick<ToolExecution, 'callId' | 'name' | 'arguments' | 'token' | 'toolStep'>): boolean;
    holds(exec: Pick<ToolExecution, 'callId' | 'token' | 'toolStep'>): boolean;
}
/** The model-visible wrapper cannot edit original calls. It mints one short-lived non-model-chosen
 * native call id, which only one matching pipeline invocation can consume. No admission replay. */
export declare class ReviewedDispatcher {
    private readonly ctx;
    private readonly access;
    private readonly coverage;
    private readonly batchErrorTypes;
    private readonly hostPipeline?;
    private readonly tickets;
    private readonly lifetime;
    private generation;
    private readonly registry;
    private nativeOuterCalls;
    private readonly nativeClaims;
    private readonly outerReceipts;
    private nativeOuterLog;
    private adapterGeneration;
    private readonly modelGenerations;
    forget(agent: Agent): void;
    refresh(agent: Agent): void;
    liveAgentTool(agent: Agent, name: string): ToolDefinition | undefined;
    private executeDelegation;
    private submitDelegation;
    constructor(ctx: Context, access: Access, coverage?: ReviewedCoverage);
    private partialBatch;
    install(): void;
    takeTeamBinding(exec: Readonly<ToolExecution>): {
        entering: () => void;
        accepted: (name: string, executionId: string, task?: {
            taskId: string;
            taskRevision: number;
        }) => void;
        failed: (error: unknown) => void;
        revalidate?: (signal: AbortSignal) => Promise<void>;
        target: {
            mode: "explicit";
            provider: string;
            model: string;
            reasoningEffort?: string;
        };
        check: () => void;
    } | undefined;
    guard(exec: Readonly<ToolExecution>): string | undefined;
    run(raw: Record<string, unknown>, exec: ToolRunContext, toolName?: ManagedEntry): Promise<{
        runId: string;
        turn: number;
        channel: string;
        explanation: {
            excluded: (string | {
                agent: import("../../index.ts").AgentId;
                accountId?: string;
                reason: "disabled" | "unavailable" | "missing-capability" | "account-mismatch" | "account-exhausted" | "quota-avoided" | "model-mismatch";
                detail: string;
            })[];
            summary: string;
            selectionMode: import("../../core/local-agents.ts").LocalAgentSelectionMode;
            chosen: {
                agent: import("../../index.ts").AgentId;
                label: string;
                model: string;
                effort?: string;
                accountId?: string;
                quotaState: import("../../index.ts").AgentQuotaHealth;
            };
        };
        activation: {
            name: string;
            executionId: string;
        };
        status: "accepted";
        name: string;
        nextAction: "Continue independent work; if only waiting, end the turn for automatic delivery.";
    } | {
        activation: {
            [key: string]: import("@deepseek-ai/dsh-util-values").JsonValue;
        };
        explanation: {
            excluded: (string | {
                agent: import("../../index.ts").AgentId;
                accountId?: string;
                reason: "disabled" | "unavailable" | "missing-capability" | "account-mismatch" | "account-exhausted" | "quota-avoided" | "model-mismatch";
                detail: string;
            })[];
            summary: string;
            selectionMode: import("../../core/local-agents.ts").LocalAgentSelectionMode;
            chosen: {
                agent: import("../../index.ts").AgentId;
                label: string;
                model: string;
                effort?: string;
                accountId?: string;
                quotaState: import("../../index.ts").AgentQuotaHealth;
            };
        };
        selectedTarget?: {
            mode: "explicit";
            provider: string;
            model: string;
            reasoningEffort?: string;
        };
        status: "accepted";
        name: string;
        nextAction: "Continue independent work; if only waiting, end the turn for automatic delivery.";
    } | {
        runId: string;
        turn: number;
        channel: string;
        explanation: {
            category: string;
            excluded: string[];
            selected: {
                mode: "explicit";
                provider: string;
                model: string;
                reasoningEffort?: string;
            };
        };
        activation: {
            name: string;
            executionId: string;
        };
        status: "accepted";
        name: string;
        nextAction: "Continue independent work; if only waiting, end the turn for automatic delivery.";
    } | {
        activation: {
            [key: string]: import("@deepseek-ai/dsh-util-values").JsonValue;
        };
        explanation: {
            category: string;
            excluded: string[];
            selected: {
                mode: "explicit";
                provider: string;
                model: string;
                reasoningEffort?: string;
            };
        };
        selectedTarget?: {
            mode: "explicit";
            provider: string;
            model: string;
            reasoningEffort?: string;
        };
        status: "accepted";
        name: string;
        nextAction: "Continue independent work; if only waiting, end the turn for automatic delivery.";
    }>;
    private prepareAndSubmit;
}
export {};
