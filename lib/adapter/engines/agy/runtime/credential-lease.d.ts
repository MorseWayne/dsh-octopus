interface LeaseHolder {
    pid: number;
    acquiredAt: number;
}
interface SlotStateFile {
    activeAccountId: string | null;
    holders: Record<string, LeaseHolder>;
    updatedAt: number;
}
export interface CredentialLeaseHandle {
    leaseId: string;
    accountId: string;
    switched: boolean;
    /** Releases the lease without blocking the event loop; returns a promise settled once persisted. */
    release: () => Promise<void>;
}
export interface CredentialSlotOptions {
    /** Directory storing `.lock` and `slot-state.json`. */
    slotDir: string;
    /** Max time to wait when another process holds the slot for a different account (default: 30s). */
    acquireTimeoutMs?: number;
    /** Stale mutex lock age after which a dead lock file is reclaimed (default: 10s). */
    staleLockMs?: number;
    /** Stale holder lease age fallback if PID liveness cannot be verified (default: 120s). */
    staleLeaseMs?: number;
    /** Optional callback invoked when the active slot switches to a different account. */
    onSwitchAccount?: (fromAccountId: string | null, toAccountId: string) => void | Promise<void>;
}
/**
 * Cross-process file-locked, reference-counted credential slot lease manager.
 *
 * Designed for shared machine credential stores (e.g., Windows Credential Manager / Keychain):
 * - Multiple DSH processes using the SAME account share the slot concurrently via ref-counting.
 * - Switching to a DIFFERENT account waits until all live holders of the previous account release.
 * - Dead process holders are automatically pruned using PID liveness checks.
 * - With `agy acp` persistent connections, callers can release the slot right after `initialize` / `session/new`.
 */
export declare class CredentialSlotLeaseManager {
    private readonly lockPath;
    private readonly statePath;
    private readonly acquireTimeoutMs;
    private readonly staleLockMs;
    private readonly staleLeaseMs;
    private readonly activeLeases;
    private readonly pendingReleases;
    private releaseDrainPromise;
    private exitHookAttached;
    private readonly onProcessExit;
    private readonly opts;
    constructor(opts: CredentialSlotOptions);
    acquire(accountId: string, signal?: AbortSignal): Promise<CredentialLeaseHandle>;
    inspect(): SlotStateFile;
    dispose(): void;
    private syncExitHook;
    /**
     * Non-blocking fast path + async contended retry.
     * Never busy-spins on the Node.js event loop when the file lock is held by another process.
     */
    private releaseLease;
    private drainPendingReleasesOnce;
    private drainPendingReleasesAsync;
    /** Single-shot non-spinning cleanup for `process.on('exit')` and `dispose()`. */
    private releaseAllSyncBestEffort;
    private withMutex;
    private tryLockSync;
    private unlockSync;
    private readState;
    private writeState;
    private pruneDeadHolders;
}
export {};
