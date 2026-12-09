import { type LocalAgentStatus } from '../core/local-agents.ts';
export interface LocalAgentStatusFetchResult {
    ok: boolean;
    agents: LocalAgentStatus[];
    checkedAt?: number;
    expiresAt?: number;
    fresh?: boolean;
    error?: string;
}
export declare function localAgentStatusUrl(baseURI: string, pageOrigin: string, refresh?: boolean): URL | undefined;
export declare function fetchLocalAgentStatuses(options?: {
    refresh?: boolean;
    snapshotOnly?: boolean;
    signal?: AbortSignal;
    environment?: {
        baseURI: string;
        pageOrigin: string;
        fetch: typeof globalThis.fetch;
    };
}): Promise<LocalAgentStatusFetchResult>;
type View = {
    agents?: LocalAgentStatus[];
    checkedAt?: number;
    expiresAt?: number;
    busy: boolean;
    error?: string | undefined;
};
/** In-memory projection for one saved config/host, never browser storage.
 * Unmount only unsubscribes; other tabs/consumers may still want this request. */
export declare function createStatusView(fetchStatus?: typeof fetchLocalAgentStatuses): {
    load: (refresh: boolean) => Promise<void>;
    snapshot: () => View;
    subscribe: (f: () => void) => () => void;
};
export declare function localStatusView(configKey: string): {
    load: (refresh: boolean) => Promise<void>;
    snapshot: () => View;
    subscribe: (f: () => void) => () => void;
};
export {};
