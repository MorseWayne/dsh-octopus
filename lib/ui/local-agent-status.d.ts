import { type LocalAgentStatus } from '../core/local-agents.ts';
export interface LocalAgentStatusFetchResult {
    ok: boolean;
    agents: LocalAgentStatus[];
    error?: string;
}
export declare function localAgentStatusUrl(baseURI: string, pageOrigin: string, refresh?: boolean): URL | undefined;
export declare function fetchLocalAgentStatuses(options?: {
    refresh?: boolean;
    signal?: AbortSignal;
    environment?: {
        baseURI: string;
        pageOrigin: string;
        fetch: typeof globalThis.fetch;
    };
}): Promise<LocalAgentStatusFetchResult>;
