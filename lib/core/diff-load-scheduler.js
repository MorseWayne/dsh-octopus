export const INITIAL_PREFETCH_FILE_COUNT = 6;
export const MAX_CONCURRENT_FILE_DIFF_LOADS = 3;
export const MAX_AUTO_LOAD_CHANGED_LINES = 3_000;
export const MAX_AUTO_LOAD_UNTRACKED_BYTES = 256 * 1024;
export function shouldDeferFileDiffAutoLoad(file) {
    return !file.binary && (file.additions + file.deletions > MAX_AUTO_LOAD_CHANGED_LINES
        || (file.sizeBytes ?? 0) > MAX_AUTO_LOAD_UNTRACKED_BYTES);
}
export function createDiffLoadScheduler({ loadFile, isFileVisible, isFileExpanded, maxConcurrent = MAX_CONCURRENT_FILE_DIFF_LOADS }) {
    const queue = new Map();
    const active = new Set();
    let disposed = false;
    let generation = 0;
    let inFlight = 0;
    function prune() {
        for (const [path, request] of queue) {
            if (request.viewportOnly && (!isFileVisible(path) || !isFileExpanded(path)))
                queue.delete(path);
        }
    }
    function drain() {
        prune();
        while (!disposed && queue.size && inFlight < maxConcurrent) {
            const path = [...queue].find(([, req]) => req.priority)?.[0] ?? queue.keys().next().value;
            queue.delete(path);
            active.add(path);
            inFlight++;
            const started = generation;
            void (async () => {
                try {
                    await loadFile(path);
                }
                catch { /* File state carries the error and allows an explicit retry. */ }
                finally {
                    if (started === generation)
                        active.delete(path);
                    inFlight--;
                    drain();
                }
            })();
        }
    }
    function reset() {
        generation++;
        queue.clear();
        active.clear();
    }
    return {
        request(path, options = {}) {
            if (disposed || active.has(path))
                return;
            const previous = queue.get(path);
            queue.set(path, {
                priority: !!(previous?.priority || options.priority || !options.viewportOnly),
                viewportOnly: !!options.viewportOnly && (!previous || !!previous.viewportOnly),
            });
            drain();
        },
        cancelViewportOnly(path) {
            if (queue.get(path)?.viewportOnly)
                queue.delete(path);
        },
        prune,
        reset,
        dispose() { disposed = true; reset(); },
    };
}
//# sourceMappingURL=diff-load-scheduler.js.map