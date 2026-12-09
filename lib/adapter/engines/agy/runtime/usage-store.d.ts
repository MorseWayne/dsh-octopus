import type { AccountUsageSnapshot, UsageCounter } from '../../../../core/agy-types.ts';
interface Attribution {
    accountId: string;
    accountLabel?: string;
    model?: string | undefined;
    now?: number;
}
export interface UsageStoreOptions {
    filePath?: string;
    persist?: boolean;
    log?: ((msg: string) => void) | undefined;
}
export declare function resolveUsageStorePath(explicitPath?: string): string;
export declare class UsageStore {
    readonly filePath: string;
    private data;
    private dirty;
    private timer?;
    private readonly opts;
    constructor(opts?: UsageStoreOptions);
    load(): void;
    recordTurn(input: Attribution & {
        usage?: Partial<UsageCounter> | undefined;
        countRequest?: boolean;
    }): void;
    recordFailure(input: Attribution & {
        rateLimited: boolean;
    }): void;
    private record;
    private prune;
    getSnapshot(opts?: {
        now?: number;
        liveLabels?: ReadonlyMap<string, string>;
    }): AccountUsageSnapshot;
    private cancelTimer;
    private markDirty;
    private save;
    flush(): void;
    reset(now?: number): void;
    dispose(): void;
}
export {};
