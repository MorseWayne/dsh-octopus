/** One reader per client plugin instance. Editors subscribe independently and own their drafts. */
export function createCatalogReader(read, revision, listen) {
    const listeners = new Set();
    let stops = [];
    let generation = 0;
    let running = false;
    let queued = false;
    let snapshot = { busy: true, revisionPending: false };
    function publish(next) {
        snapshot = next;
        for (const listener of listeners)
            listener();
    }
    async function refresh() {
        if (running) {
            queued = true;
            return;
        }
        running = true;
        const current = generation;
        publish({ ...snapshot, busy: true });
        do {
            queued = false;
            let update;
            try {
                const result = await read();
                update = result.ok ? { catalog: result.value } : { error: result.error.message };
            }
            catch (error) {
                update = { error: error instanceof Error ? error.message : String(error) };
            }
            if (generation !== current)
                return;
            const { error: _old, ...before } = snapshot;
            publish({ ...before, ...update, busy: queued });
        } while (queued && generation === current);
        if (generation === current)
            running = false;
    }
    let verifying = false;
    async function verifyRevision() {
        if (!snapshot.revisionPending || verifying)
            return;
        verifying = true;
        const current = generation;
        try {
            const confirmedRevision = await revision();
            if (current === generation && confirmedRevision !== undefined) {
                publish({ ...snapshot, revisionPending: false, confirmedRevision });
            }
        }
        catch { /* A later retry must verify the new connection before saving. */ }
        finally {
            if (current === generation)
                verifying = false;
        }
    }
    function retry() { void verifyRevision(); void refresh(); }
    function reconnect() {
        generation++;
        running = queued = verifying = false;
        publish({ busy: true, revisionPending: true });
        retry();
    }
    return {
        getSnapshot: () => snapshot, retry,
        subscribe(listener) {
            listeners.add(listener);
            if (listeners.size === 1) {
                stops = listen(retry, reconnect, verifyRevision);
                retry();
            }
            return () => {
                listeners.delete(listener);
                if (!listeners.size) {
                    for (const stop of stops)
                        stop();
                    generation++;
                    running = queued = verifying = false;
                    snapshot = { busy: true, revisionPending: false };
                }
            };
        },
    };
}
//# sourceMappingURL=catalog-reader.js.map