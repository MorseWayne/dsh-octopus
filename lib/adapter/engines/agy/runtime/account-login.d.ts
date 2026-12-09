import { type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import type { AccountAuthMethod, AccountLoginSessionSnapshot } from '../../../../core/agy-types.ts';
import { type SpawnEnterprisePty } from './enterprise-pty-login.ts';
export declare class AccountLoginError extends Error {
    readonly status: number;
    constructor(message: string, status?: number);
}
export interface StartAccountLoginParams {
    authMethod?: AccountAuthMethod | undefined;
    gcpProjectId?: string | undefined;
    gcpLocation?: string | undefined;
    isEnterpriseReady?: () => boolean;
    getEnterpriseBinding?: () => {
        gcpProjectId?: string | undefined;
        gcpLocation?: string | undefined;
    } | undefined;
    watchEnterpriseReady?: (onChange: () => void) => () => void;
    accountId: string;
    accountLabel: string;
    /** True when this OAuth flow is directly adding a brand-new isolated account without a pre-filled form. */
    isNewAccount?: boolean | undefined;
    /** Redacted proxy URL shown in the login wizard, when configured. */
    proxyDisplay?: string | undefined;
    bin: string;
    env?: NodeJS.ProcessEnv | undefined;
    cwd: string;
    /**
     * Optional hook executed right after `agy acp --login` exits 0, before reporting success.
     * Used by new-account OAuth login to auto-detect the signed-in Google email and commit the account atomically.
     */
    onBeforeSuccess?: (ctx: {
        outputLog: string;
        gcpProjectId?: string | undefined;
        gcpLocation?: string | undefined;
    }) => Promise<{
        accountId: string;
        accountLabel: string;
    } | void> | {
        accountId: string;
        accountLabel: string;
    } | void;
    /** Optional cleanup hook run when an uncommitted login is cancelled, expired, failed, replaced, or disposed. */
    onCleanup?: () => void;
}
export interface AccountLoginManagerOptions {
    spawnEnterprisePtyFn?: SpawnEnterprisePty;
    /** Test seam for spawning `agy acp --login`. */
    spawnFn?: (bin: string, args: string[], opts: {
        cwd: string;
        env: NodeJS.ProcessEnv;
    }) => ChildProcess;
    onLoginSuccess?: (accountId: string) => void | Promise<void>;
    now?: () => number;
    idleExpiryMs?: number;
    startTimeoutMs?: number;
    exchangeTimeoutMs?: number;
    codeSubmitDelayMs?: number | undefined;
    log?: ((msg: string) => void) | undefined;
}
/**
 * Orchestrates interactive `agy acp --login` OAuth sessions for in-panel Google sign-in.
 * Extracts the official Google OAuth URL from stdout, accepts the pasted authorization code
 * (or callback URL) via stdin, and tears down idle or cancelled subprocesses deterministically.
 */
export declare class AccountLoginManager extends EventEmitter {
    private active;
    private readonly now;
    private readonly idleExpiryMs;
    private readonly startTimeoutMs;
    private readonly exchangeTimeoutMs;
    private readonly opts;
    constructor(opts?: AccountLoginManagerOptions);
    private enterprise?;
    private last?;
    getActiveSnapshot(): AccountLoginSessionSnapshot | null;
    getPublicSnapshot(): AccountLoginSessionSnapshot | null;
    getPrivateSnapshot(loginId: string): AccountLoginSessionSnapshot | null;
    submitStep(loginId: string, step: Record<string, unknown>): Promise<AccountLoginSessionSnapshot>;
    startLogin(params: StartAccountLoginParams): Promise<AccountLoginSessionSnapshot>;
    submitCode(loginId: string, rawCode: string, stepVersion?: number): Promise<AccountLoginSessionSnapshot>;
    private finalizeSuccess;
    cancelLogin(loginId?: string): void;
    dispose(): void;
}
