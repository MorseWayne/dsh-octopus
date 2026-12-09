import type { StatusSnapshot } from '../../core/agy-types.ts';
export interface SnapshotState {
    status: StatusSnapshot | null;
    stream: 'connecting' | 'offline' | 'live';
    failed: boolean;
}
export declare const initialSnapshot: SnapshotState;
type StatusEvent = {
    type: 'initial' | 'sse' | 'action';
    value: StatusSnapshot;
} | {
    type: 'readFailed' | 'disconnect';
};
export declare function reduceSnapshot(state: SnapshotState, event: StatusEvent): SnapshotState;
export declare function snapshotNotice(state: Pick<SnapshotState, 'status' | 'stream'>): string;
export {};
