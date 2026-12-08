import { type HostToolCatalogItem } from '../core/host-tool-policy.ts';
type FetchResult = {
    ok: true;
    tools: HostToolCatalogItem[];
} | {
    ok: false;
    error: string;
};
export declare function fetchHostTools(options?: {
    signal?: AbortSignal;
    environment?: {
        baseURI: string;
        pageOrigin: string;
        fetch: typeof globalThis.fetch;
    };
}): Promise<FetchResult>;
export {};
