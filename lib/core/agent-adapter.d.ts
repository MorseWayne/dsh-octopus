import type { LocalAgentQuotaInfo, LocalAgentSelectionMode, LocalAgentWritePolicy } from './local-agents.ts';
export declare const DELEGATED_APPROVAL_POLICIES: readonly ["auto", "review", "file-only"];
export type DelegatedApprovalPolicy = typeof DELEGATED_APPROVAL_POLICIES[number];
export declare function isDelegatedApprovalPolicy(value: unknown): value is DelegatedApprovalPolicy;
export type LocalAgentContinuationMode = 'new_thread' | 'resumed_thread' | 'restarted_with_history';
export type LocalAgentRunEvidence = {
    writeBoundary: 'read-only' | 'worktree' | 'workspace-write';
    approvalPolicy: DelegatedApprovalPolicy;
    accountId?: string;
    threadId?: string;
    continuationMode?: LocalAgentContinuationMode;
    resumedVia?: 'resume' | 'load';
    changedFiles?: string[];
};
export type AgentId = string;
export declare const AGENT_ID_PATTERN: RegExp;
export declare function isValidAgentId(value: unknown): value is AgentId;
export interface AgentCapabilityManifest {
    readonly id: AgentId;
    readonly label: string;
    readonly atlasProvider: string;
    readonly multiAccount: boolean;
    readonly quotaGranularity: 'model-group' | 'account' | 'none';
    readonly supportsStrictReadOnly: boolean;
    readonly supportsWorktreeConfinement: boolean;
    readonly supportsNativeResume: boolean;
    readonly supportsLiveSteer: boolean;
    readonly supportsMcpBridge: readonly ('http' | 'stdio')[];
}
export declare const BUILTIN_AGENT_MANIFESTS: {
    readonly codex: {
        readonly id: "codex";
        readonly label: "Codex CLI";
        readonly atlasProvider: "openai-codex";
        readonly multiAccount: false;
        readonly quotaGranularity: "account";
        readonly supportsStrictReadOnly: true;
        readonly supportsWorktreeConfinement: true;
        readonly supportsNativeResume: true;
        readonly supportsLiveSteer: true;
        readonly supportsMcpBridge: readonly ["stdio"];
    };
    readonly agy: {
        readonly id: "agy";
        readonly label: "Antigravity (AGY)";
        readonly atlasProvider: "antigravity-acp";
        readonly multiAccount: true;
        readonly quotaGranularity: "model-group";
        readonly supportsStrictReadOnly: true;
        readonly supportsWorktreeConfinement: true;
        readonly supportsNativeResume: true;
        readonly supportsLiveSteer: false;
        readonly supportsMcpBridge: readonly ["http", "stdio"];
    };
};
export type AgentQuotaHealth = 'ok' | 'warning' | 'exhausted' | 'unknown';
export interface AgentAccountStatus {
    /** Positively observed on this account. Absence is conclusive only for a complete inventory. */
    models?: readonly string[];
    modelsComplete?: boolean;
    unsupportedModels?: readonly string[];
    /** Only definitive observations. An empty array means the model accepts no effort. */
    modelEfforts?: Readonly<Record<string, readonly string[]>>;
    accountId: string;
    label?: string;
    signedIn: boolean;
    preferred?: boolean;
    quota?: LocalAgentQuotaInfo;
    quotaState?: AgentQuotaHealth;
    modelGroupQuotas?: Readonly<Record<string, AgentQuotaHealth>>;
}
export declare function inferModelQuotaGroup(modelId: string): string | undefined;
export interface TaskConstraints {
    writeMode?: LocalAgentWritePolicy;
    requiresWorktree?: boolean;
    requiresResume?: boolean;
    requiresStrictReadOnly?: boolean;
    requiresImage?: boolean;
    requiresMcpBridge?: boolean;
}
export interface RouteDecisionExplanation {
    summary: string;
    selectionMode: LocalAgentSelectionMode;
    chosen: {
        agent: AgentId;
        label: string;
        model: string;
        effort?: string;
        accountId?: string;
        quotaState: AgentQuotaHealth;
    };
    excluded: Array<{
        agent: AgentId;
        accountId?: string;
        reason: 'disabled' | 'unavailable' | 'missing-capability' | 'account-mismatch' | 'account-exhausted' | 'quota-avoided' | 'model-mismatch';
        detail: string;
    }>;
}
