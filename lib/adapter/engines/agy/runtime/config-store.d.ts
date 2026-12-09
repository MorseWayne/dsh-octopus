import type { PersistedConfigPatch } from '../../../../core/agy-types.ts';
export interface ConfigStoreOptions {
    filePath?: string;
    log?: ((msg: string) => void) | undefined;
}
export declare function resolveConfigStorePath(explicitPath?: string): string;
/**
 * Atomic, whitelist-enforced JSON persistence for user-editable runtime overrides.
 * Never persists sensitive host-only settings (`accounts`, `credentialSlotDir`, `permissionMode`).
 */
export declare class ConfigStore {
    readonly filePath: string;
    private persisted;
    private loaded;
    private readonly log?;
    constructor(opts?: ConfigStoreOptions);
    get hasPersistedOverrides(): boolean;
    load(): {
        patch: PersistedConfigPatch;
        exists: boolean;
    };
    savePatch(patch: PersistedConfigPatch): PersistedConfigPatch;
    reset(): void;
}
