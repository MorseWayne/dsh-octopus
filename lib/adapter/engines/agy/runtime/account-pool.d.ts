import { EventEmitter } from 'node:events';
import { classifyModelFamily } from '../../../../core/agy-account-routing.ts';
import type { AccountAuthStatus, AccountFailureOptions, AccountHealthSnapshot, AccountLease, AccountProfileConfig, AccountProvider, ModelFamily, ModelAccountRoutingConfig, QuotaBucketState } from '../../../../core/agy-types.ts';
import type { CredentialSlotLeaseManager } from './credential-lease.ts';
export { classifyModelFamily };
export declare const NO_ENABLED_ACCOUNTS = "\u6CA1\u6709\u5DF2\u542F\u7528\u7684 Antigravity \u8D26\u53F7\u3002\u8BF7\u6DFB\u52A0\u8D26\u53F7\u6216\u542F\u7528\u5DF2\u6709\u8D26\u53F7\u3002";
export type AccountErrorCategory = 'tos' | 'verification' | 'geo' | 'quota' | 'other';
export declare function isTosViolationError(error: unknown): boolean;
export declare function isQuotaOrRateLimitError(error: unknown): boolean;
export declare function isAuthFailureError(error: unknown): boolean;
/** Classifies an upstream/account failure by strict risk precedence: TOS > verification > geo > quota > other. */
export declare function classifyAccountError(error: unknown): AccountErrorCategory;
/** Merges `127.0.0.1,localhost,::1` into a `NO_PROXY` list without duplicating existing entries. */
export declare function mergeLoopbackNoProxy(existing: string | undefined): string;
export interface MultiAccountPoolOptions {
    modelRouting?: ModelAccountRoutingConfig | undefined;
    preferredAccountId?: string | null | undefined;
    accounts: AccountProfileConfig[];
    slotManager?: Pick<CredentialSlotLeaseManager, 'acquire'> | undefined;
    baseCooldownMs?: number;
    maxCooldownMs?: number;
    now?: () => number;
    inspectAuthStatus?: (profile: AccountProfileConfig) => AccountAuthStatus;
    onAuthObserved?: (accountId: string, state: 'verified' | 'failed') => void;
    log?: ((msg: string) => void) | undefined;
}
export declare function buildAccountEnv(profile: AccountProfileConfig): NodeJS.ProcessEnv | undefined;
/**
 * Phase 3 multi-account pool implementing `AccountProvider`.
 *
 * Features:
 * - Per-account isolated `HOME` / `XDG_*` sandbox & custom environment injection
 * - Optional cross-process credential slot lease (`CredentialSlotLeaseManager`)
 * - Dual-bucket quota tracking (5h rolling + 7d weekly) per model family
 * - Independent per-model-family cooldown & automatic 429/exhaustion failover
 * - Session-sticky account preference to preserve prompt cache hit rates
 */
export declare class MultiAccountPool extends EventEmitter implements AccountProvider {
    private readonly accounts;
    private profiles;
    private readonly quotaRestrictions;
    private readonly sessionSticky;
    private preferredAccountId;
    private modelRouting?;
    private readonly baseCooldownMs;
    private readonly maxCooldownMs;
    private readonly now;
    private readonly opts;
    constructor(opts: MultiAccountPoolOptions);
    /**
     * Hot-reloads the active account list while preserving live leases, quota buckets,
     * cooldowns, and TOS quarantine state for unchanged accounts.
     */
    syncProfiles(nextProfiles: readonly AccountProfileConfig[], notify?: boolean): void;
    private isEnabled;
    setModelRouting(routing: ModelAccountRoutingConfig | undefined): void;
    getModelRouting(): ModelAccountRoutingConfig | undefined;
    isStrictModelRoute(model: string): boolean;
    isAccountEligible(accountId: string, model?: string): boolean;
    shouldSwitchSessionAccount(currentAccountId: string, model: string, exclude?: ReadonlySet<string>): boolean;
    getPreferredAccountId(): string | null;
    setPreferredAccount(accountId: string | null): void;
    getProfile(accountId: string): AccountProfileConfig | undefined;
    acquireQuotaLease(accountId: string, signal?: AbortSignal): Promise<AccountLease & {
        requiresFileCredentialMode: boolean;
        directQuotaHome?: string;
    }>;
    /** A worktable turn never enters the scheduler's preference, sticky, or fallback paths. */
    leaseAccount(accountId: string, model: string, signal: AbortSignal): Promise<{
        release: () => Promise<void>;
        accountId: string;
        env?: NodeJS.ProcessEnv | undefined;
        requiresFileCredentialMode: boolean;
        directQuotaHome?: string;
    }>;
    getAccountEnv(accountId: string): NodeJS.ProcessEnv | undefined;
    markGeoBlocked(accountId: string, untilMs: number, reason?: string): void;
    clearGeoBlock(accountId?: string): void;
    updateQuota(accountId: string, family: ModelFamily, buckets: {
        fiveHour?: QuotaBucketState | undefined;
        sevenDay?: QuotaBucketState | undefined;
    }): void;
    clearQuotaSamples(accountId?: string): void;
    acquire(sessionKey: string, model: string | undefined, excludeAccountIds?: ReadonlySet<string>): Promise<AccountLease>;
    markAuthVerified(accountId: string): void;
    reportSuccess(accountId: string, model: string): void;
    reportFailure(accountId: string, model: string, error: unknown, options?: AccountFailureOptions): void;
    clearCooldown(accountId?: string): void;
    getAccountStates(): ReadonlyArray<Pick<AccountHealthSnapshot, 'id' | 'enabled'>>;
    getHealthSnapshots(): AccountHealthSnapshot[];
    dispose(): void;
    private getOrCreateFamily;
    /** Shared eligibility gate. Model-independent discovery ignores family-specific cooldown and quota. */
    private accountBlock;
    private effectiveRemainingQuota;
}
