import type { StatusSnapshot } from '../../core/agy-types.ts';
import { type SnapshotState } from './snapshot-state.ts';
export interface EventSourceLike {
    addEventListener(type: string, listener: (ev: MessageEvent<string>) => void): void;
    removeEventListener(type: string, listener: (ev: MessageEvent<string>) => void): void;
    close(): void;
}
export interface StatusStoreDeps {
    fetchStatus?: () => Promise<StatusSnapshot | null>;
    createEventSource?: (url: string) => EventSourceLike | null;
    closeGraceMs?: number;
    setTimeoutFn?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
    clearTimeoutFn?: (id: ReturnType<typeof setTimeout>) => void;
}
export interface StatusStore {
    getSnapshot(): SnapshotState;
    subscribe(listener: () => void): () => void;
    applyStatus(next: StatusSnapshot): void;
    dispose(): void;
}
export declare function isValidSnapshot(v: unknown): v is StatusSnapshot;
/**
 * Shared singleton SSE + Snapshot store with ref-counted grace-period teardown.
 * Multiple UI mounts (header badge, modal, settings section, plugin row) share ONE EventSource.
 */
export declare function createStatusStore(deps?: StatusStoreDeps): StatusStore;
export declare function getSharedStatusStore(): StatusStore;
