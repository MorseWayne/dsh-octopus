import type { AccountSource } from '../../../../core/agy-types.ts';
export interface PersistedSessionBinding {
    dshSessionKey: string;
    acpSessionId: string;
    accountId: string;
    /** Missing in legacy indexes, where `default` could also mean the automatic machine account. */
    accountSource?: AccountSource;
    cwd: string;
    policyFingerprint: string;
    appliedSystemHash?: string | null | undefined;
    appliedCompactionId?: string | null | undefined;
    title?: string | undefined;
    updatedAt: number;
}
/** A legacy `default` binding has no proven owner; neither resume nor evict it by account ID. */
export declare function matchesBindingAccount(binding: PersistedSessionBinding, accountId: string, source?: AccountSource): boolean;
export interface SessionIndexOptions {
    filePath?: string;
    maxEntries?: number;
    maxAgeMs?: number;
    now?: () => number;
    log?: ((msg: string) => void) | undefined;
}
export declare function resolveSessionIndexPath(explicitPath?: string): string;
/**
 * Lightweight, bounded, `0600` atomic session index mapping `dshSessionKey` -> `acpSessionId`
 * for native ACP `session/load` recovery across idle sweeps and restarts.
 * Never persists conversation messages, credentials, or environment variables.
 */
export declare class SessionIndex {
    readonly filePath: string;
    private readonly maxEntries;
    private readonly maxAgeMs;
    private readonly now;
    private readonly log?;
    private readonly entries;
    private loaded;
    constructor(opts?: SessionIndexOptions);
    get size(): number;
    load(): void;
    hasNativeSession(id: string): boolean;
    get(dshSessionKey: string): PersistedSessionBinding | undefined;
    upsert(binding: Omit<PersistedSessionBinding, 'updatedAt'> & {
        updatedAt?: number;
    }): void;
    updateMeta(dshSessionKey: string, patch: {
        appliedSystemHash?: string | null | undefined;
        appliedCompactionId?: string | null | undefined;
        title?: string | undefined;
        touch?: boolean;
    }): void;
    delete(dshSessionKey: string): boolean;
    deleteAccount(accountId: string, source?: AccountSource): void;
    clear(): void;
    private ensureLoaded;
    private pruneExpiredInMemory;
    private pruneAndCapInMemory;
    private flushBestEffort;
}
