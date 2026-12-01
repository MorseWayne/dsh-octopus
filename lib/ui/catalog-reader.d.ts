import type { ProfileCatalog } from './activation-request.ts';
type CatalogReply = {
    ok: true;
    value: ProfileCatalog;
} | {
    ok: false;
    error: {
        message: string;
    };
};
interface Snapshot {
    catalog?: ProfileCatalog;
    error?: string;
    busy: boolean;
    revisionPending: boolean;
    confirmedRevision?: number;
}
/** One reader per client plugin instance. Editors subscribe independently and own their drafts. */
export declare function createCatalogReader(read: () => Promise<CatalogReply>, revision: () => Promise<number | undefined>, listen: (refresh: () => void, reconnect: () => void, verifyRevision: () => void) => Array<() => void>): {
    getSnapshot: () => Snapshot;
    retry: () => void;
    subscribe(listener: () => void): () => void;
};
export {};
