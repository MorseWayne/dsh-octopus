import { type AgentAccountStatus, type AgentCapabilityManifest, type AgentQuotaHealth, type RouteDecisionExplanation, type TaskConstraints } from './agent-adapter.ts';
export * from './agent-adapter.ts';
import { type LocalAgentHostCapabilitiesConfig } from './host-tool-policy.ts';
import { type ModelEvidence, type PublicModelBenchmark } from './model-evidence.ts';
import { type Candidate, type RankingPolicy, type Scenario } from './reviewed-routing.ts';
export * from './host-tool-policy.ts';
export declare const LOCAL_AGENT_IDS: readonly ["codex", "agy"];
export type LocalAgentId = string;
export type BuiltinLocalAgentId = typeof LOCAL_AGENT_IDS[number];
export declare const LOCAL_AGENT_PRIORITIES: readonly ["dsh-first", "local-first"];
export type LocalAgentPriority = typeof LOCAL_AGENT_PRIORITIES[number];
export declare const LOCAL_AGENT_WRITE_POLICIES: readonly ["read-only", "worktree", "workspace-write"];
export type LocalAgentWritePolicy = typeof LOCAL_AGENT_WRITE_POLICIES[number];
/** Built-in read-only categories that remain read-only under the automatic `worktree` write policy unless `worktree: true` is passed explicitly. */
export declare const LOCAL_AGENT_READ_ONLY_CATEGORIES: readonly ["code-review", "scout"];
export declare const OCTOPUS_STATUS_PATH = "api/octopus/status";
export declare const OCTOPUS_HOST_TOOLS_PATH = "api/octopus/host-tools";
export declare const LOCAL_AGENT_STATUS_PATH = "api/team-router/local-agents/status";
export declare const LOCAL_AGENT_STATUS_TTL_MS: number;
export declare const LOCAL_AGENT_DEFAULT_TIMEOUT_SECONDS = 600;
export declare const LOCAL_AGENT_MIN_TIMEOUT_SECONDS = 30;
export declare const LOCAL_AGENT_MAX_TIMEOUT_SECONDS = 3600;
export declare const MAX_LOCAL_AGENT_EXCEPTIONS = 64;
export declare const MAX_WORKTREE_SHARED_DIRS = 32;
export declare const MAX_WORKTREE_SETUP_COMMAND_CHARS = 1024;
export declare const DEFAULT_WORKTREE_AUTO_CLEAN_DAYS = 7;
export declare const MIN_WORKTREE_AUTO_CLEAN_DAYS = 0;
export declare const MAX_WORKTREE_AUTO_CLEAN_DAYS = 365;
export declare const LOCAL_AGENT_LABELS: Readonly<Record<LocalAgentId, string>>;
/** Maps each local CLI agent to the closest canonical channel provider in capability-atlas / model-evidence. */
export declare const LOCAL_AGENT_ATLAS_PROVIDER: Readonly<Record<LocalAgentId, string>>;
export interface LocalAgentEntryConfig {
    enabled: boolean;
    fastMode?: boolean;
    /** Optional explicit executable path; omitted means auto-detect. */
    command?: string;
}
export interface LocalAgentException {
    agent: LocalAgentId;
    /** '*' applies to all tasks for that agent; otherwise an active category ID. */
    scope: string;
    /** Canonical model ID advertised by the local agent (e.g. gpt-6.2-astra, gemini-4-neon). */
    model: string;
    /** Optional reasoning effort level (e.g. low, medium, high, xhigh, max). */
    effort?: string;
}
export interface LocalAgentsConfig {
    /** Separate opt-in, ineffective without an executor-owned confined action. */
    agyPermissionReview?: boolean;
    hostCapabilities?: LocalAgentHostCapabilitiesConfig;
    priority: LocalAgentPriority;
    agents: Record<BuiltinLocalAgentId, LocalAgentEntryConfig> & Record<string, LocalAgentEntryConfig>;
    exceptions: LocalAgentException[];
    /** Legacy boolean kept synchronized with `writePolicy === 'workspace-write'` for backwards compatibility. */
    allowWrite: boolean;
    /** Three-tier write policy: read-only (default), automatic isolated Git worktree, or direct workspace-write. */
    writePolicy?: LocalAgentWritePolicy;
    timeoutSeconds: number;
    /** Optional repository-relative gitignored directories to symlink into new isolated worktrees (e.g. node_modules, .cache). */
    worktreeSharedDirs?: string[];
    /** Optional setup command executed inside newly created isolated worktrees. */
    worktreeSetupCommand?: string;
    /** Days before clean orphan worktree directories are automatically removed (0 disables TTL auto-cleanup; default 7). */
    worktreeAutoCleanDays?: number;
}
export interface LocalAgentModelEntry {
    id: string;
    label: string;
    efforts: string[];
    defaultEffort?: string;
    /** Adapter-defined key in the account's modelGroupQuotas. */
    quotaGroup?: string;
    serviceTiers?: string[];
    defaultServiceTier?: string;
    /** Variant IDs passed directly to CLI when the CLI encodes effort into the model flag (AGY). */
    cliModelByEffort?: Record<string, string>;
    /** Raw model ID passed to CLI when no variant mapping applies. */
    cliModel?: string;
    imageInput?: boolean;
    isDefault?: boolean;
}
export type LocalAgentQuotaStatus = 'ok' | 'warning' | 'exhausted';
export interface LocalAgentQuotaWindow {
    group?: string;
    label: string;
    usedPercent: number;
    remainingPercent: number;
    resetsAt?: number;
}
export interface LocalAgentQuotaInfo {
    status: LocalAgentQuotaStatus;
    tightestUsedPercent?: number;
    resetsAt?: number;
    planType?: string;
    creditsBalance?: string;
    ordinaryUsageAllowed?: boolean;
    windows: LocalAgentQuotaWindow[];
    probedAt: number;
}
export interface LocalAgentStatus {
    coInstallConflict?: {
        detected: true;
        owner: string;
        reason: string;
    };
    manifest?: AgentCapabilityManifest;
    atlasProvider?: string;
    accounts?: readonly AgentAccountStatus[];
    id: LocalAgentId;
    label: string;
    enabled: boolean;
    available: boolean;
    /** Positive evidence only. A timeout, protocol error or empty catalog is inconclusive. */
    unavailableReason?: 'missing-executable' | 'signed-out';
    command?: string;
    version?: string;
    signedIn?: boolean;
    error?: string;
    models: LocalAgentModelEntry[];
    defaultServiceTier?: string;
    quota?: LocalAgentQuotaInfo;
    probedAt: number;
}
export interface LocalAgentStatusResponse {
    agents: LocalAgentStatus[];
    checkedAt?: number;
    expiresAt?: number;
    fresh?: boolean;
}
export declare function localDiscoveryKey(config: LocalAgentsConfig): string;
export declare function isLocalAgentId(value: unknown): value is LocalAgentId;
export declare function formatLocalAgentLabel(id: string, fallbackLabel?: string): string;
export declare function isBuiltinLocalAgentId(value: unknown): value is BuiltinLocalAgentId;
export declare function isLocalAgentPriority(value: unknown): value is LocalAgentPriority;
export declare function isLocalAgentWritePolicy(value: unknown): value is LocalAgentWritePolicy;
export declare function effectiveLocalAgentWritePolicy(config: Pick<LocalAgentsConfig, 'writePolicy' | 'allowWrite'> | undefined): LocalAgentWritePolicy;
export declare function shouldAutoWorktree(writePolicy: LocalAgentWritePolicy, categoryId: string, explicitWorktree?: boolean): boolean;
export declare function createDefaultLocalAgentsConfig(): LocalAgentsConfig;
export declare function effectiveLocalAgentsConfig(localAgents: LocalAgentsConfig | undefined): LocalAgentsConfig;
export declare function normalizeWorktreeRelativePath(raw: string): string | undefined;
export declare function parseLocalAgentsConfig(input: unknown, basePath?: string): LocalAgentsConfig;
export declare function sortEfforts(efforts: Iterable<string>): string[];
/**
 * Parses `agy models` stdout into canonical model entries with grouped effort variants.
 * Example line: `gemini-4-neon-high\tGemini 4 Neon (High)` -> id `gemini-4-neon`, effort `high`, cliModel `gemini-4-neon-high`.
 */
export declare function parseAgyModelsOutput(stdout: string): LocalAgentModelEntry[];
/** Parses `codex app-server` `model/list` JSON-RPC result into canonical model entries. */
export declare function parseCodexModelList(result: unknown): LocalAgentModelEntry[];
/**
 * Parses `agy -p /usage` TSV stdout into normalized quota windows.
 * Example line: `Gemini Models\tFive Hour Limit Remaining\t94%\t2026-12-08T07:50:18Z`
 */
export declare function parseAgyUsageOutput(stdout: string, now?: number): LocalAgentQuotaInfo | undefined;
/** Parses `codex app-server` `account/rateLimits/read` JSON-RPC result into normalized quota info. */
export declare function parseCodexRateLimits(result: unknown, now?: number): LocalAgentQuotaInfo | undefined;
export declare function localAgentQuotaTier(quota?: LocalAgentQuotaInfo): 0 | 1 | 2;
export declare function pickEffortForDepth(entry: LocalAgentModelEntry, depth: 'routine' | 'complex'): string | undefined;
export declare function resolveCliModelInvocation(entry: LocalAgentModelEntry, effort?: string): {
    cliModel: string;
    cliEffort?: string;
};
export type LocalAgentSelectionMode = 'requested-once' | 'exception-category' | 'exception-agent' | 'auto-ranked' | 'fallback-default';
export interface LocalAgentSelectionRequest {
    accountId?: string;
    constraints?: TaskConstraints;
    manifests?: Readonly<Record<string, AgentCapabilityManifest>>;
    /** Explicit local agent requested by the user/caller; omitted means auto-choose across enabled ready local agents. */
    agent?: LocalAgentId;
    /** Active category ID (builtin or custom). */
    category: string;
    /** Scenario attributes shared with smart routing. */
    scenario: Scenario;
    /** Optimization priority inherited from Routing settings. */
    priority: RankingPolicy['priority'];
    /** Optional one-time model override explicitly named by the user. */
    requestedModel?: string;
    /** Optional one-time reasoning effort override explicitly named by the user. */
    requestedEffort?: string;
}
export interface LocalAgentCandidateRef {
    chosen?: RouteDecisionExplanation['chosen'];
    agent: LocalAgentId;
    entry: LocalAgentModelEntry;
    effort?: string;
}
export interface LocalAgentSelectionResult {
    accountId?: string;
    explanation: RouteDecisionExplanation;
    agent: LocalAgentId;
    model: string;
    effort?: string;
    cliModel: string;
    cliEffort?: string;
    selectionMode: LocalAgentSelectionMode;
    candidates?: readonly Candidate[];
    candidateMap?: ReadonlyMap<string, LocalAgentCandidateRef>;
    quotaAvoidedAgents?: readonly LocalAgentId[];
}
export declare function findModelInAgent(status: LocalAgentStatus, modelQuery: string): {
    entry: LocalAgentModelEntry;
    impliedEffort?: string;
} | undefined;
type AccountChoice = {
    accountId?: string;
    quotaState: AgentQuotaHealth;
};
type Exclusion = RouteDecisionExplanation['excluded'][number];
export declare function chooseAccount(status: LocalAgentStatus, model: LocalAgentModelEntry, manifest: AgentCapabilityManifest | undefined, pin: string | undefined, requestedEffort: string | undefined, excluded: Exclusion[]): AccountChoice | undefined;
/**
 * Selects a concrete local CLI agent, model, and reasoning effort using a strict 4-tier hierarchy:
 * 1. Explicit one-time request (requestedModel / requestedEffort)
 * 2. Exact category exception rule (agent + category)
 * 3. Agent-wide exception rule (agent + '*')
 * 4. Automatic capability-library ranking (reusing smart-evidence) with deterministic fallback.
 */
export declare function selectLocalAgentTarget(config: LocalAgentsConfig, statuses: readonly LocalAgentStatus[], request: LocalAgentSelectionRequest, dependencies?: {
    cards?: readonly ModelEvidence[];
    benchmarks?: readonly PublicModelBenchmark[];
}): LocalAgentSelectionResult;
export declare function routeSummary(chosen: RouteDecisionExplanation['chosen'], mode: LocalAgentSelectionMode): string;
/** Concise write-policy summary reused across local-first guidance and reminders. */
export declare function localAgentWritePolicySummary(writePolicy: LocalAgentWritePolicy): string;
/** Concise system-prompt section emitted only when at least one enabled local CLI agent is available. */
export declare function buildLocalAgentsGuidance(config: LocalAgentsConfig, readyAgents: readonly LocalAgentId[], options?: {
    compact?: boolean;
}): string;
export declare function isKnownScope(scope: string, customIds: readonly string[]): boolean;
