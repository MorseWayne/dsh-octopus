import type { AccountAuthMethod, AccountAuthMetadata, AccountVerificationStatus, AccountAuthStatus, AccountProfileConfig, ManagedAccountRecord } from '../../../../core/agy-types.ts';
import { fetchViaEnvProxy } from './egress-guard.ts';
/** Sentinel value that instructs `agy` >= 1.5 to use isolated file-backed OAuth tokens instead of the shared OS keyring. */
export declare const MANAGED_ACCOUNT_SSH_SENTINEL = "127.0.0.1 0 127.0.0.1 0";
export declare class AccountStoreError extends Error {
    readonly status: number;
    constructor(message: string, status?: number);
}
export interface AccountStoreOptions {
    filePath?: string;
    accountsRootDir?: string;
    log?: ((msg: string) => void) | undefined;
}
interface PendingAccountOptions {
    targetAccountId?: string | undefined;
    authMethod?: AccountAuthMethod | undefined;
    gcpProjectId?: string | undefined;
    gcpLocation?: string | undefined;
    label?: string | undefined;
    pendingId: string;
    email?: string | undefined;
    name?: string;
    proxyUrl?: string | undefined;
    reservedHostIds?: ReadonlySet<string>;
}
export declare function resolveAccountStorePath(explicitPath?: string): string;
export declare function resolveManagedAccountsRootDir(explicitRoot?: string, storeFilePath?: string): string;
/**
 * Inspects whether a given account HOME has a valid local OAuth token file written by `agy`.
 * Never returns or logs token material — only reports boolean login readiness.
 */
export declare function hasLocalOAuthTokenFile(accountHome: string, expected?: AccountAuthMethod): boolean;
export declare function readAccountAuthFromHome(home: string, expected?: AccountAuthMethod): AccountAuthMetadata & {
    email?: string | undefined;
    authStatus: AccountAuthStatus;
};
export declare function inspectAccountAuthStatus(profile: AccountProfileConfig): AccountAuthStatus;
export interface DetectedGoogleIdentity {
    email?: string | undefined;
    name?: string;
}
/**
 * Best-effort detection of the signed-in Google account's email / display name from an isolated
 * account HOME after `agy acp --login` completes. Never logs or returns raw OAuth tokens and never throws.
 */
export declare function detectAccountIdentityFromHome(accountHome: string, opts?: {
    env?: NodeJS.ProcessEnv | undefined;
    outputText?: string;
    fetcher?: typeof fetchViaEnvProxy;
}): Promise<DetectedGoogleIdentity>;
/**
 * Atomic, 0600-protected JSON persistence for console-managed isolated multi-account profiles.
 * Managed account homes are strictly confined under `<accountsRootDir>/<accountId>`.
 */
export declare class AccountStore {
    readonly filePath: string;
    readonly accountsRootDir: string;
    private accounts;
    private preferredAccountId;
    private loaded;
    private readonly log?;
    constructor(opts?: AccountStoreOptions);
    load(hostAccountIds?: ReadonlySet<string>): {
        accounts: ManagedAccountRecord[];
    };
    private ensureLoaded;
    private persist;
    listManaged(): ManagedAccountRecord[];
    getPreferredAccountId(): string | null;
    setPreferredAccount(accountId: string | null, validIds?: ReadonlySet<string>): string | null;
    resolveManagedAccountHome(id: string): string;
    ensureManagedAccountHome(id: string): string;
    resolvePendingAccountHome(pendingId: string): string;
    /** Fresh empty cwd: never load project-local CLI rules, or carry a helper's files into a committed HOME. */
    createLoginWorkspace(): {
        cwd: string;
        cleanup: () => void;
    };
    preparePendingAccountHome(pendingId: string): string;
    private prepareOAuthHome;
    cleanupPendingAccountHome(pendingId: string): void;
    private cleanupStalePendingHomes;
    /**
     * Commits a successfully signed-in pending isolated HOME into a first-class managed account.
     * Automatically derives label & unique ID from the detected Google email/name (or sequential fallback).
     */
    commitPendingAccount(opts: PendingAccountOptions): ManagedAccountRecord;
    private guardTargetRevision;
    /** Stage native auth settings and bind the proof to the credential actually committed.
     * Nothing in the target HOME or manifest is changed across the await. */
    verifyAndCommitPendingEnterprise<T>(opts: PendingAccountOptions, signal: AbortSignal, verify: (pendingHome: string, signal: AbortSignal) => Promise<T>): Promise<{
        account: ManagedAccountRecord;
        catalog: Awaited<T>;
    }>;
    private pendingTarget;
    private commitPending;
    private mergedAuthSettings;
    private writeBusinessSettings;
    setAuthVerification(id: string, authVerification: AccountVerificationStatus): void;
    prepareManualEnterpriseLogin(opts: {
        accountId?: string | undefined;
        label?: string | undefined;
        proxyUrl?: string | undefined;
        gcpProjectId?: string | undefined;
        gcpLocation?: string | undefined;
        bin?: string;
        reservedHostIds?: ReadonlySet<string>;
    }): {
        accountId: string;
        manualCommand: string;
    };
    hasManualPendingLogin(id: string): boolean;
    syncManagedAccountAuthFromDisk(id: string, includeManualPending?: boolean): ManagedAccountRecord;
    addAccount(body: Record<string, unknown>, reservedHostIds?: ReadonlySet<string>): ManagedAccountRecord;
    updateAccount(body: Record<string, unknown>): ManagedAccountRecord;
    removeAccount(accountId: string, opts?: {
        purgeData?: boolean;
    }): boolean;
    toAccountProfile(rec: ManagedAccountRecord): AccountProfileConfig;
    /**
     * Merges read-only host config accounts and console-managed isolated accounts
     * into the effective profile list consumed by `MultiAccountPool`.
     */
    buildEffectiveProfiles(hostAccounts?: readonly AccountProfileConfig[]): AccountProfileConfig[];
}
export {};
