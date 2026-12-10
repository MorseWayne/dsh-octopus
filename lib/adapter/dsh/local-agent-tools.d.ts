import { AgentAdapterRegistry, type AdapterOptions } from '../agents/registry.ts';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { type ToolCallView, type ToolResult, type ToolResultView } from '@deepseek-ai/dsh-tools';
import { type LocalAgentPreviewRequest, type LocalAgentStartRequest, type LocalAgentPreviewSelection, type LocalAgentRunSnapshot, type WorktreeCleanupResult, type WorktreeStorageSnapshot } from '../../core/local-agent-runs.ts';
import { type HostToolCatalogItem, type LocalAgentId, type LocalAgentsConfig } from '../../core/local-agents.ts';
import { type RoutingConfig } from '../../core/routing-policy.ts';
import { LocalAgentDiscovery } from './local-agent-discovery.ts';
import { type LocalAgentExecutionRequest, type LocalAgentExecutionResult } from './local-agent-executor.ts';
import { type LocalExecutionPolicy } from './local-agent-turn-driver.ts';
import { LocalAgentRunTracker, type LocalAgentHandoffRequest, type LocalAgentQueueRequest, type LocalAgentResumeOptions, type LocalAgentRouteActions } from './local-agent-tracker.ts';
import { type WorktreeReconcileOutcome } from './local-agent-worktree.ts';
import type { ReviewedCoverage } from './reviewed-coverage.ts';
export declare const LOCAL_AGENT_DELEGATE_TOOL = "local_agent_delegate";
export declare const LOCAL_AGENT_STATUS_TOOL = "local_agent_status";
export declare const LOCAL_AGENT_RESULT_TOOL = "local_agent_result";
export declare const LOCAL_AGENT_CANCEL_TOOL = "local_agent_cancel";
export declare const LOCAL_AGENT_WORKTREE_TOOL = "local_agent_worktree";
export type LocalAgentRunner = (request: LocalAgentExecutionRequest) => Promise<LocalAgentExecutionResult>;
interface LocalAgentAccess {
    config(): RoutingConfig;
    root(agent: Agent): boolean;
}
export declare function presentLocalAgentStatusCall(args: unknown): ToolCallView;
export declare function presentLocalAgentStatusResult(_args: unknown, result: ToolResult): ToolResultView | undefined;
export declare function presentLocalAgentDelegateCall(args: unknown): ToolCallView;
export declare function presentLocalAgentDelegateResult(args: unknown, result: ToolResult): ToolResultView | undefined;
export declare class LocalAgentTools {
    private readonly ctx;
    private readonly access;
    readonly adapterRegistry: AgentAdapterRegistry;
    readonly discovery: LocalAgentDiscovery;
    readonly tracker: LocalAgentRunTracker;
    private readonly runner;
    private readonly worktreeBaseDir;
    private readonly registry;
    private readonly lifetime;
    private readonly driver;
    private readonly coverage;
    private readonly pendingSteers;
    private readonly uiRootHandles;
    private readonly liveControls;
    private readonly pendingReconcileTimers;
    private readonly reconcilingRuns;
    private startupReconcileTimer;
    private periodicReconcileTimer;
    constructor(ctx: Context, access: LocalAgentAccess, dependencies?: AdapterOptions & {
        stateDir?: string;
        discovery?: LocalAgentDiscovery;
        runner?: LocalAgentRunner;
        tracker?: LocalAgentRunTracker;
        policy?: LocalExecutionPolicy;
        coverage?: ReviewedCoverage;
    });
    listShareableHostTools(preferredOwner?: Agent): HostToolCatalogItem[];
    private agyTerminalOptions;
    private runFreshTurn;
    private runTurn;
    private resolveCodexFastOptions;
    private withTurnCapabilityBridge;
    private launchManagedTurn;
    private afterTurnSettled;
    private executeResumedTurn;
    /** Resume an existing run asynchronously (used by the interactive right-sidebar UI composer). */
    resumeRunFromUi(runId: string, prompt: string, options?: LocalAgentResumeOptions): Promise<{
        ok: true;
        runId: string;
        turn: number;
    } | {
        ok: false;
        status: number;
        error: string;
    }>;
    queueActionFromUi(runId: string, req: LocalAgentQueueRequest): Promise<{
        ok: true;
        runId: string;
        queued?: number;
        steered?: boolean;
        turn?: number;
    } | {
        ok: false;
        status: number;
        error: string;
    }>;
    handoffRunFromUi(sourceRunId: string, req: LocalAgentHandoffRequest): Promise<{
        ok: true;
        runId: string;
        turn: number;
    } | {
        ok: false;
        status: number;
        error: string;
    }>;
    private prepareRoute;
    previewRoute(args: LocalAgentPreviewRequest, signal?: AbortSignal): Promise<{
        ok: true;
        selection: LocalAgentPreviewSelection;
    } | {
        reason?: "effort-profile";
        ok: false;
        refused: true;
        error: string;
        selection?: never;
    }>;
    startRunFromUi(req: LocalAgentStartRequest): Promise<{
        ok: true;
        runId: string;
        turn: number;
        status?: never;
        error?: never;
    } | {
        ok: false;
        status: number;
        error: string;
        runId?: never;
        turn?: never;
    }>;
    private startPreparedTurn;
    routeActions(): LocalAgentRouteActions;
    private readAutoCleanDays;
    private scheduleRunWorktreeReconcile;
    private reconcileEvictedWorktree;
    private applyReconcileOutcome;
    reconcileSingleRun(runId: string, options?: {
        autoClean?: boolean;
    }): Promise<{
        ok: true;
        outcome?: WorktreeReconcileOutcome;
        cleaned: boolean;
        run?: LocalAgentRunSnapshot;
    } | {
        ok: false;
        status: number;
        error: string;
    }>;
    private markCleanedRunInTracker;
    inspectWorktrees(): Promise<WorktreeStorageSnapshot>;
    reconcileWorktrees(options?: {
        runId?: string;
        autoClean?: boolean;
    }): Promise<{
        ok: true;
        reconciled: number;
        cleaned: string[];
        snapshot: WorktreeStorageSnapshot;
    } | {
        ok: false;
        status: number;
        error: string;
    }>;
    cleanupWorktreesAction(options: {
        mode: 'safe';
    } | {
        mode: 'selected';
        ids: string[];
    }): Promise<WorktreeCleanupResult & {
        status?: number;
    }>;
    runScheduledWorktreeMaintenance(now?: number): Promise<{
        reconciled: number;
        cleaned: string[];
    }>;
    stopMaintenanceTimers(): void;
    private mergeWorktreeForRun;
    private discardWorktreeForRun;
    activeAgents(): LocalAgentId[];
    localConfig(): LocalAgentsConfig;
    forget(agent: Agent): void;
    refresh(agent: Agent): void;
    install(): void;
}
export {};
