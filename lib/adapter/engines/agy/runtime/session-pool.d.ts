import { type DecidePermissionOptions, type SessionPolicy, type FilePolicy } from './permission-manager.ts';
import { EventEmitter } from 'node:events';
import { AcpClient } from '../acp/client.ts';
import type { McpToolView } from '../../../../core/agy-mcp-step.ts';
import { type AcpConfigOption, type AcpMcpServerSpec, type AcpUsage, type InitializeResult, type PromptContentBlock, type SessionNewResult, type SessionPromptResult, type SessionUpdatePayload, type RequestPermissionParams, type RequestPermissionResult } from '../acp/protocol.ts';
import { type AccountEgressSnapshot, type AccountFailureOptions, type AccountHealthSnapshot, type AccountLoginSessionSnapshot, type AccountProvider, type AcpModelOption, type EnvironmentSnapshot, type McpBridgeSnapshot, type McpToolCatalogSnapshot, type PluginConfig, type ReviewProviderOption, type StatusSnapshot } from '../../../../core/agy-types.ts';
import { type DelegatedPermissions } from './delegated-permission.ts';
import { UsageStore } from './usage-store.ts';
import { EgressGuard } from './egress-guard.ts';
import { type SessionIndex } from './session-index.ts';
import { type ModelCatalog } from './model-catalog.ts';
export interface DelegatedTurnOptions extends DelegatedPermissions {
    onSessionReady?: (sessionId: string) => void;
    timeoutMs?: number;
    validate?(): void;
    effort?: string;
    resumeThreadId?: string;
    mcpServers?: (http: boolean) => AcpMcpServerSpec[];
    onUpdate?: (update: SessionUpdatePayload) => void;
}
export declare class EgressCheckError extends Error {
    readonly status: number;
    constructor(message: string, status?: number);
}
export declare class UnsupportedModelError extends Error {
    readonly accountId: string;
    readonly model: string;
    readonly stage?: string;
    constructor(accountId: string, model: string, message?: string, stage?: string);
}
export interface ManagedAcpSession {
    models: AcpModelOption[];
    modelRoutes: ModelCatalog['routes'];
    dshSessionKey: string;
    acpSessionId: string;
    accountId: string;
    cwd: string;
    currentModel: string;
    /** Requested model ID used by account routing; upstream may expose a different canonical ID. */
    routingModel?: string;
    currentEffort: string;
    currentMode: string;
    title?: string | undefined;
    resumed?: boolean;
    resumedVia?: 'resume' | 'load';
    mcpTransport?: 'http' | 'stdio' | 'none';
    promptCapabilities?: {
        image?: boolean;
        audio?: boolean;
        embeddedContext?: boolean;
    };
    configOptions: AcpConfigOption[];
    hasMcpServers?: boolean;
    supportsSystemPromptAppend?: boolean;
    appliedSystemHash?: string | null | undefined;
    appliedCompactionId?: string | null | undefined;
    contextUsed: number | null;
    contextSize: number;
    lastActiveAt: number;
}
export interface AuxiliaryPromptParams {
    purpose?: string | undefined;
    sessionKey?: string | undefined;
    model?: string | undefined;
    effort?: string | undefined;
    /** When true and `effort` is not specified, pick the model's lowest available `thought_level`. */
    preferLowestEffort?: boolean;
    verifySelection?: boolean;
    systemPromptAppend: string;
    systemFallbackBlock: PromptContentBlock;
    prompt: PromptContentBlock[];
    signal?: AbortSignal | undefined;
    timeoutMs?: number;
    onUpdate?: (update: SessionUpdatePayload) => void;
}
type CatalogRefreshSource = 'menu' | 'request' | 'runtime' | 'retry';
export interface CallModelCapabilities {
    model: AcpModelOption;
    image: boolean;
    contextWindow?: number | undefined;
}
interface TurnPermissions {
    requests: number;
    pending: Set<string>;
    granted: Set<string>;
    interruptedBeforeGrant?: string | undefined;
}
export interface SessionPoolDeps {
    getConfig: () => PluginConfig;
    resolveBin: () => string | null;
    readPolicy: (key: string) => SessionPolicy;
    prepareArgv: (argv: string[], policy: FilePolicy, signal?: AbortSignal) => Promise<string[]>;
    onPermission?: ((req: RequestPermissionParams, key: string, signal: AbortSignal, launchPolicy: SessionPolicy, opts?: DecidePermissionOptions) => Promise<RequestPermissionResult>) | undefined;
    isMcpBridgeActive?: () => boolean;
    getMcpBridgeSnapshot?: () => McpBridgeSnapshot;
    getMcpToolCatalog?: () => McpToolCatalogSnapshot | undefined;
    getEnvironmentSnapshot?: () => EnvironmentSnapshot;
    onAccountVerification?: (accountId: string, result: 'verified' | 'local_only') => void;
    getActiveLoginSnapshot?: () => AccountLoginSessionSnapshot | null;
    listReviewProviders?: () => ReviewProviderOption[];
    onConfigPatch?: (patch: import('../../../../core/agy-types.ts').PersistedConfigPatch) => void | Promise<void>;
    onConfigReset?: () => void | Promise<void>;
    hasPersistedConfig?: () => boolean;
    onSessionClosed?: (key: string) => void;
    accountProvider?: AccountProvider;
    egressGuard?: EgressGuard;
    sessionIndex?: SessionIndex;
    usageStore?: UsageStore;
    getMcpServers?: (sessionKey: string, opts?: {
        preferHttp?: boolean;
        listMcpTools?: McpToolView | undefined;
    }) => Promise<AcpMcpServerSpec[]>;
    log?: ((msg: string) => void) | undefined;
}
/**
 * Manages persistent `agy acp` processes (one per DSH session and policy) and maps DSH session keys
 * to long-lived ACP sessions, eliminating per-turn CLI cold starts while supporting
 * multi-account isolation and failover.
 */
export declare class AcpSessionPool extends EventEmitter {
    private readonly clients;
    private readonly policies;
    private readonly auxiliaryTargets;
    private readonly opening;
    private readonly active;
    private readonly lifetime;
    private disposed;
    private traceSession;
    private readonly quotaSamples;
    private readonly quotaReads;
    private configQueue;
    private catalogGeneration;
    private leaseRevision;
    private readonly generations;
    private generation;
    private catalogProbe?;
    private catalogRetry?;
    private catalogRetryCount;
    private catalogSignature;
    private catalogScope;
    private catalogController;
    private catalogBackoffUntil;
    private readonly sessions;
    private readonly sessionEnvs;
    /** Effective process environment bound to this session's account (if isolated). */
    accountEnvFor(session: ManagedAcpSession): NodeJS.ProcessEnv | undefined;
    /** Where agy writes this session's per-call transcript, under the account's own HOME. */
    transcriptPaths(session: ManagedAcpSession): string[];
    private readonly sessionUnsubs;
    private readonly accountProvider;
    private readonly egressGuard;
    private readonly menuObservations;
    private readonly accountCatalogs;
    private readonly targetProbeExpiry;
    private readonly targetProbes;
    private lastError;
    private sweepTimer;
    private readonly usageStore;
    private usageTotals;
    private readonly deps;
    constructor(deps: SessionPoolDeps);
    private accountSource;
    private accountLabel;
    private findActiveGeoBlockedError;
    private recordUnsupportedModel;
    private isAccountModelKnownUnsupported;
    getAccountCatalogSnapshot(accountId: string): {
        models: string[];
        complete: boolean;
        unsupportedModels: string[];
        modelEfforts: Record<string, string[]>;
    } | undefined;
    private accountEffortSupport;
    private excludeUnsupportedAccounts;
    private acquireAccountLease;
    assertEgressAllowed(accountId: string, env: NodeJS.ProcessEnv | undefined, signal?: AbortSignal): Promise<void>;
    checkAccountEgress(accountId?: string): Promise<void>;
    onGeoPolicyChanged(): void;
    recordGeoRejection(accountId: string, env?: NodeJS.ProcessEnv, publishError?: boolean): AccountEgressSnapshot | null;
    notifyStatusChange(): void;
    reportAccountSuccess(accountId: string, model: string): void;
    reportAccountFailure(accountId: string, model: string, error: unknown, options?: AccountFailureOptions): void;
    recordAccountFailureUsage(accountId: string, model: string, error: unknown, options?: AccountFailureOptions): void;
    clearAccountCooldown(accountId?: string): void;
    getAccountHealthSnapshots(): AccountHealthSnapshot[];
    /** Observation only: never acquire a scheduler-selected fallback or change local cooldowns. */
    refreshAccountQuota(id: string, opts?: {
        maxAgeMs?: number;
        signal?: AbortSignal;
    }): Promise<void>;
    private probeAccountQuota;
    private applySampleToScheduler;
    syncQuotaSchedulingMode(): void;
    private callAccountFor;
    resolveCallModelCapabilities(model: string, signal?: AbortSignal): Promise<{
        capabilities?: CallModelCapabilities | undefined;
    } | undefined>;
    private refreshTargetCatalog;
    supportsImageInput(): boolean;
    defaultContextWindowFor(model: string): number | undefined;
    contextWindowFor(model: string): number | undefined;
    recordContextUsage(sess: ManagedAcpSession, model: string, used: number, size: number): void;
    recordTurnUsage(usage: AcpUsage | undefined, meta?: {
        accountId?: string | undefined;
        model?: string | undefined;
        countRequest?: boolean;
    }): void;
    resetUsageStats(): void;
    private runConfigOp;
    updateConfig(patch: import('../../../../core/agy-types.ts').PersistedConfigPatch): Promise<void>;
    resetConfig(): Promise<void>;
    getStatus(): StatusSnapshot;
    policy(key: string): SessionPolicy;
    owns(session: ManagedAcpSession): boolean;
    /** Do not trim history on a cold bind, a model switch, or a session without the reverse bridge. */
    hasReadHistoryBinding(key: string, model: string): boolean;
    policyChanged(key: string): void;
    recordAppliedSystemHash(session: ManagedAcpSession, hash: string): void;
    private applySessionMetadataUpdate;
    private bindPersistentSessionUpdates;
    activeSignal(key: string): AbortSignal | undefined;
    /** Pause the active ACP prompt inactivity timer while a delegated DSH tool call or approval runs. */
    pauseTurnTimer(key: string): () => void;
    beginPrompt(session: ManagedAcpSession, signal?: AbortSignal): {
        cancel: () => void;
        permissions: TurnPermissions;
        finish: () => void;
    };
    private newClient;
    getOrCreateSession(key: string, cwd: string, model?: string, exclude?: ReadonlySet<string>, systemPrompt?: {
        append: string;
        hash: string;
    }, options?: {
        forceNew?: boolean;
        checkReplacementModel?: boolean;
        effort?: string | undefined;
        listMcpTools?: McpToolView | undefined;
        compactionId?: string | null;
    }): Promise<{
        client: AcpClient;
        session: ManagedAcpSession;
        created: boolean;
    }>;
    /** Select the requested identity on the actual peer; a stale echo is not evidence of missing entitlement. */
    private selectAdvertisedModel;
    /** One named lease for the entire turn, including native resume or load. */
    runDelegatedPrompt(accountId: string, model: string, prompt: string, authority: () => SessionPolicy, parentPolicy: () => SessionPolicy, ownerSignal: AbortSignal, options?: DelegatedTurnOptions): Promise<{
        usage?: AcpUsage;
        resumedVia?: "resume" | "load";
        accountId: string;
        model: string;
        cwd: string;
        text: string;
        acpSessionId: string;
    }>;
    /**
     * Stateless, read-only, tool-free auxiliary prompt execution (e.g. `session-title`, `compaction`).
     * Never enters `this.sessions`, refuses all permissions, enforces `mode=default`, and cleans up immediately.
     */
    runAuxiliaryPrompt(params: AuxiliaryPromptParams): Promise<SessionPromptResult>;
    private reportAuxiliaryPrompt;
    private executeAuxiliaryPrompt;
    syncSessionOptions(client: AcpClient, session: ManagedAcpSession, desired: {
        model?: string | undefined;
        effort?: string | undefined;
        configuredEffort?: string;
        mode?: string;
        verifySelection?: boolean;
    }): Promise<void>;
    invalidateCatalog(): void;
    private menuAccountIds;
    private accountEligible;
    private visibleMenuObservations;
    private publicModels;
    private publishMenu;
    /** An empty inventory is a valid, stable menu, not a transient discovery failure. */
    private reconcileMenuAccounts;
    private restartCatalogProbe;
    readModelMenu(): Promise<AcpModelOption[]>;
    private runCatalogProbe;
    refreshModels(cwd?: string, signal?: AbortSignal, source?: CatalogRefreshSource): Promise<AcpModelOption[]>;
    forceRefreshModels(cwd?: string): Promise<AcpModelOption[]>;
    private finishHelperSession;
    /** Run the same confined, prompt-free native handshake for menu and staged-login probes.
     * The staged form is deliberately not associated with a scheduler account or a live catalog. */
    private readNativeCatalog;
    /** Verify only pending credentials. No retries, fallback leases, cached models or publication. */
    verifyPendingEnterprise(bin: string, cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<{
        res: SessionNewResult;
        initResult: InitializeResult;
    }>;
    publishVerifiedEnterprise(accountId: string, { res, initResult }: {
        res: SessionNewResult;
        initResult: InitializeResult;
    }): void;
    private probeMenuCatalog;
    private probeCatalog;
    workspaceChanged(key: string): void;
    invalidate(key: string, reason?: Error): void;
    private releaseLiveSession;
    isStrictModelRoute(model: string): boolean;
    enabledAccountCount(): number;
    private accountStates;
    private assertAccountEnabled;
    /** Validate inventory before any discovery or I/O, including cached session reuse. */
    assertModelAccountAvailable(model: string): void;
    /** Switch future turns without interrupting an in-flight prompt. Cold bindings are
     * resumed only after the scheduler acquires a lease for the same account. */
    switchActiveAccount(accountId: string | null): void;
    /** Retire live sessions pinned to an account without interrupting active turns (e.g. after re-login). */
    retireSessionsForAccount(accountId: string): void;
    private acquireVerificationLease;
    verifyAccountAuthAndRefreshCatalog(accountId: string): Promise<'verified' | 'local_only'>;
    /** Evict live sessions currently pinned to an account (e.g. after removal, disable, or proxy change). */
    evictSessionsForAccount(accountId: string, reason?: Error): number;
    evictSession(key: string, reason?: Error): void;
    closeSession(key: string): Promise<void>;
    resetAllSessions(): Promise<number>;
    sweepIdleSessions(): Promise<void>;
    dispose(): void;
    private captureCatalogFromSession;
    private emitStatus;
}
export declare function formatCatalogProbeError(err: unknown): string;
export {};
