import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { ToolCallId } from '@deepseek-ai/dsh-llm';
import type { ToolDefinition, ToolExecution, ToolRunContext } from '@deepseek-ai/dsh-tools';
import { type ModelEvidence } from '../../core/model-evidence.ts';
import { type RoutingConfig } from '../../core/routing-policy.ts';
import { type Candidate, type Scenario } from '../../core/reviewed-routing.ts';
import { type AuthorizedRoute } from './authorization.ts';
import { type ReviewedCoverage } from './reviewed-coverage.ts';
declare module '@deepseek-ai/dsh-llm' {
    interface LlmRequestPurposeMap {
        'team-router-review': true;
    }
}
export declare const REVIEWED_TOOL = "reviewed_subagent";
export declare const SMART_TOOL = "smart_subagent";
export declare const SMART_HINT = "For plugin-managed new delegations use smart_subagent with an active category, workload and depth. Categories without a fixed model preference use the saved candidate list with required reviewer approval; categories with an explicit fixed preference honor their fixed model directly. If selection fails, report it; do not fall back to a different tool. Continue existing agents normally.";
export declare const REVIEWED_HINT = "For every new delegation call reviewed_subagent: choose an active category and structured workload/depth. Never start a child via raw subagent, fork, team_route_delegate, workflow or an adapter-native delegate. Continue existing agents normally.";
interface Access {
    config(): RoutingConfig;
    root(agent: Agent): boolean;
    teamLead(agent: Agent): boolean;
    teamTool(agent: Agent): ToolDefinition | undefined;
    checkTeamTask(agent: Agent, taskId: string, expectedRevision?: number): number;
    grants(agent: Agent): readonly AuthorizedRoute[] | null;
}
export declare function bounded<T>(signal: AbortSignal, promise: Promise<T>): Promise<T>;
declare function checkedVerdict(text: string, ranked: readonly Candidate[], category: string, scenario: Scenario): {
    candidate: Candidate;
    verdict: {
        decision: "approve";
    } | {
        decision: "switch";
        id: string;
        reason: "quality" | "cost" | "speed" | "task-fit";
    };
};
export interface ShortlistReviewOutcome {
    candidate: Candidate;
    verdict: ReturnType<typeof checkedVerdict>['verdict'];
}
/** Reuses the existing reviewer protocol to review a bounded candidate shortlist. */
export declare function reviewShortlist(ctx: Pick<Context, 'llm'>, reviewer: Readonly<{
    provider: string;
    model: string;
}>, ranked: readonly Candidate[], category: string, scenario: Scenario, priority: 'balanced' | 'quality' | 'cost' | 'speed', signal: AbortSignal): Promise<ShortlistReviewOutcome>;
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
    private readonly cards;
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
    private readonly parentSteps;
    constructor(ctx: Context, access: Access, coverage?: ReviewedCoverage, cards?: readonly ModelEvidence[]);
    private partialBatch;
    assertCoverage(agent: Agent, provider: string): void;
    install(): void;
    private rawName;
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
    run(raw: Record<string, unknown>, exec: ToolRunContext, toolName?: typeof REVIEWED_TOOL | typeof SMART_TOOL): Promise<{
        selectedTarget: {
            mode: "explicit";
            provider: string;
            model: string;
            reasoningEffort?: string;
        };
        activation: {
            [key: string]: import("@deepseek-ai/dsh-util-values").JsonValue;
        };
        review: {
            evidenceVersion: string;
            category: string;
            scenario: {
                focus: "none" | "verification" | "explanation" | "debugging" | "interaction" | "creative-direction" | "cross-module" | "data-contract" | "discovery";
                workload: "general" | "repository-code" | "terminal" | "visual" | "prose";
                depth: "routine" | "complex";
                image: boolean;
                minContextTokens: number;
            };
            priority: "balanced" | "quality" | "cost" | "speed";
            reviewer: null;
            mode: string;
            pool: string;
            selection: string;
            qualified: number;
            reviewedCandidates: number;
            nomination: string;
            decision: {
                decision: string;
            };
            selected: string;
        };
        status: "accepted";
        name: string;
        nextAction: "Continue independent work; if only waiting, end the turn for automatic delivery.";
    } | {
        selectedTarget: {
            mode: "explicit";
            provider: string;
            model: string;
            reasoningEffort?: string;
        };
        activation: {
            [key: string]: import("@deepseek-ai/dsh-util-values").JsonValue;
        };
        review: {
            mode: string;
            pool: string;
            selection: string;
            qualified: number;
            reviewedCandidates: number;
            nomination: string;
            decision: {
                decision: "approve";
            } | {
                decision: "switch";
                id: string;
                reason: "quality" | "cost" | "speed" | "task-fit";
            } | {
                decision: "not-configured";
            };
            selected: string;
            nominationReason: {
                taskEvidence: string;
                categoryPrior: boolean;
                qualityBand: string;
                peerOrder: string;
                costBasis: string;
                durationBasis: string;
            };
            reviewer?: {
                provider: string;
                model: string;
            } | null;
            evidenceVersion: string;
            category: string;
            scenario: {
                focus: "none" | "verification" | "explanation" | "debugging" | "interaction" | "creative-direction" | "cross-module" | "data-contract" | "discovery";
                workload: "general" | "repository-code" | "terminal" | "visual" | "prose";
                depth: "routine" | "complex";
                image: boolean;
                minContextTokens: number;
            };
            priority: "balanced" | "quality" | "cost" | "speed";
        };
        status: "accepted";
        name: string;
        nextAction: "Continue independent work; if only waiting, end the turn for automatic delivery.";
    }>;
    private prepareAndSubmit;
}
export {};
