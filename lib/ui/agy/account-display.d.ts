import { type AccountAuthMethod, type AccountEgressSnapshot, type AccountHealthSnapshot, type AccountQuotaSample, type GeoFenceMode, type QuotaBucketState, type StatusSnapshot } from '../../core/agy-types.ts';
export declare function sessionAccountLabel(accountId: string, accounts: Pick<AccountHealthSnapshot, 'id' | 'label'>[]): string;
export declare function activeCooldowns(families: AccountHealthSnapshot['families'], now: number): {
    family: string;
    until: number;
}[];
export declare function bucketDisplay(bucket: QuotaBucketState | undefined, now: number): string;
/** Only local rendering wakes at expiry; timers never request upstream data. */
export declare function nextAccountExpiry(account: AccountHealthSnapshot, now: number): number | undefined;
export type AccountActionKind = 'refresh' | 'clear' | 'egress';
export interface EgressBadgeDisplay {
    label: string;
    tone: 'success' | 'error' | 'warn' | 'idle';
}
export interface LowQuotaWarningItem {
    group: string;
    windowLabel: '5 小时' | '7 天';
    remainingFraction: number;
    exhausted: boolean;
}
export declare function lowQuotaWarnings(quota: AccountQuotaSample | undefined, now: number, threshold?: number): LowQuotaWarningItem[];
export declare function formatEgressProbeSource(probeSource: string | null | undefined): string | null;
export declare function formatEgressBadge(egress: AccountEgressSnapshot | undefined, mode?: GeoFenceMode): EgressBadgeDisplay;
export declare function isBusinessAccount(account: Pick<AccountHealthSnapshot, 'authMethod'>): boolean;
export interface AccountBadgeDisplay {
    label: string;
    tone: 'info' | 'neutral' | 'success' | 'warn';
    title?: string | undefined;
}
export declare function formatAuthMethodBadge(account: Pick<AccountHealthSnapshot, 'authMethod'>): AccountBadgeDisplay | null;
export declare function formatAuthVerificationBadge(account: Pick<AccountHealthSnapshot, 'authMethod' | 'authVerification'>): AccountBadgeDisplay | null;
export declare function formatEnterpriseMetaParts(account: Pick<AccountHealthSnapshot, 'gcpProjectId' | 'gcpLocation' | 'tierDisplayName' | 'userTier'>): string[];
export declare function formatAccountAuthOutcome(account: AccountHealthSnapshot | undefined, fallbackLabel: string, opts?: {
    isNewAccount?: boolean | undefined;
    authMethod?: AccountAuthMethod | undefined;
    isRefresh?: boolean;
}): string;
/**
 * Maps an account's last error into a safe, locally authored Chinese summary.
 * Never echoes arbitrary upstream error strings into the DOM.
 */
export declare function summarizeAccountLastError(account: Pick<AccountHealthSnapshot, 'enabled' | 'tosBlocked' | 'verificationRequired' | 'lastError'>): string | null;
export declare const AUTO_QUOTA_TTL_MS: number;
export declare const AUTO_QUOTA_RETRY_COOLDOWN_MS = 60000;
/** Whether opening the Accounts panel should lazily fetch/refresh this account's quota sample. */
export declare function shouldAutoFetchQuota(account: AccountHealthSnapshot, now: number, agyFound?: boolean, ttlMs?: number): boolean;
export declare function requestAccountAction(action: AccountActionKind, accountId: string, request?: typeof fetch, opts?: {
    maxAgeMs?: number;
}): Promise<StatusSnapshot>;
export declare function requestAllAccountsEgressCheck(request?: typeof fetch): Promise<StatusSnapshot>;
