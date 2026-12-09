import { type AccountVerificationKind } from '../../../../core/agy-account-verification.ts';
import type { AccountAuthMethod, AccountQuotaGroup, ModelFamily, QuotaBucketState } from '../../../../core/agy-types.ts';
import { fetchViaEnvProxy } from './egress-guard.ts';
export declare const BUSINESS_QUOTA_UNAVAILABLE = "\u4F01\u4E1A\u53F7\u4E0D\u9002\u7528\u4E2A\u4EBA\u914D\u989D\u76F4\u67E5";
export declare class AccountQuotaError extends Error {
    readonly status: number;
    readonly verificationKind: AccountVerificationKind | undefined;
    constructor(message: string, status?: number, verificationKind?: AccountVerificationKind);
}
/**
 * Untouched full-quota summary buckets report a rolling full-window reset timestamp (`now + window`).
 * Drop that placeholder so the UI does not show a fake countdown for an unused pool.
 */
export declare function filterUntouchedResetAt(fraction: number, resetAt: number | undefined, windowKey: 'fiveHour' | 'sevenDay', requestedAtMs: number, hasDescription?: boolean): number | undefined;
/** Only a usage command result is authoritative, never a token count, diagnostic or model reply. */
export declare function parseQuotaOutput(stdout: string, requestedAtMs?: number): AccountQuotaGroup[];
/** Parses `v1internal:retrieveUserQuotaSummary` response into `AccountQuotaGroup[]`. */
export declare function parseDirectQuotaSummary(payload: unknown, requestedAtMs?: number): AccountQuotaGroup[];
/** Parses fallback `v1internal:fetchAvailableModels` response into `AccountQuotaGroup[]`. */
export declare function parseDirectModelsQuota(payload: unknown): AccountQuotaGroup[];
/**
 * Fast, zero-subprocess quota probe using locally stored OAuth credentials over the account's
 * configured proxy environment. Returns `null` when unavailable/expired so callers fall back
 * cleanly to the read-only sandboxed `agy -p /usage` helper.
 */
export declare function readDirectAccountQuota(env: NodeJS.ProcessEnv | undefined, signal: AbortSignal, opts?: {
    authMethod?: AccountAuthMethod | undefined;
    accountHome?: string;
    fetcher?: typeof fetchViaEnvProxy;
}): Promise<AccountQuotaGroup[] | null>;
export declare function requireFileCredentialMode(argv: string[], env: NodeJS.ProcessEnv | undefined, cwd: string, signal: AbortSignal): Promise<void>;
export declare function readCliVersion(argv: string[], env: NodeJS.ProcessEnv | undefined, cwd: string, signal: AbortSignal): Promise<{
    version: string | null;
    supportsFileCredentials: boolean;
    summary: string;
}>;
export declare function readAccountQuota(argv: string[], env: NodeJS.ProcessEnv | undefined, cwd: string, signal: AbortSignal): Promise<AccountQuotaGroup[]>;
/**
 * Maps upstream CLI quota groups onto `MultiAccountPool` model families.
 * Explicit family/general pools take precedence over dedicated variant sub-pools (e.g. `Gemini 4 Argon`),
 * preventing a single exhausted experimental variant from falsely exhausting the whole `gemini-pro` family.
 */
export declare function mapQuotaGroupsToFamilies(groups: readonly AccountQuotaGroup[]): Partial<Record<ModelFamily, {
    fiveHour?: QuotaBucketState | undefined;
    sevenDay?: QuotaBucketState | undefined;
}>>;
