export declare const AGY_CLI_STORE = "antigravity-cli";
export declare class InvalidInstallationIdError extends Error {
    constructor();
}
/** Managed storage may be below the machine HOME, but must never be that HOME or its agy storage. */
export declare function assertIndependentAccountHome(home: string): void;
/** Walk without following symlink components. Linux pins each directory for dirfd-relative
 * operations; elsewhere check the physical pathname and require trusted, non-shared POSIX parents. */
export declare function withManagedDirectory<T>(root: string, directory: string, create: boolean, action: (anchored: string) => T): T | undefined;
/** Preserve existing values as opaque bytes; only synthesize the format observed in agy 1.5.17. */
export declare function readInstallationId(store: string): Buffer | undefined;
export declare function ensureInstallationId(store: string): void;
/** Pending OAuth HOME is staging only. Keep the destination account's established ID when
 * committing fresh credentials, and restore the pending marker if committing fails. */
export declare function withPreservedInstallationId<T>(store: string, accountsRoot: string, preferred: Buffer | undefined, commit: () => T): T;
