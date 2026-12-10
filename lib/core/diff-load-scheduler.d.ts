import type { LocalAgentDiffFile } from './local-agent-runs.ts';
export declare const INITIAL_PREFETCH_FILE_COUNT = 6;
export declare const MAX_CONCURRENT_FILE_DIFF_LOADS = 3;
export declare const MAX_AUTO_LOAD_CHANGED_LINES = 3000;
export declare const MAX_AUTO_LOAD_UNTRACKED_BYTES: number;
export declare function shouldDeferFileDiffAutoLoad(file: LocalAgentDiffFile): boolean;
interface LoadRequest {
    viewportOnly?: boolean;
    priority?: boolean;
}
export declare function createDiffLoadScheduler({ loadFile, isFileVisible, isFileExpanded, maxConcurrent }: {
    loadFile: (path: string) => Promise<void>;
    isFileVisible: (path: string) => boolean;
    isFileExpanded: (path: string) => boolean;
    maxConcurrent?: number;
}): {
    request(path: string, options?: LoadRequest): void;
    cancelViewportOnly(path: string): void;
    prune: () => void;
    reset: () => void;
    dispose(): void;
};
export {};
