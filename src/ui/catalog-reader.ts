import type { ProfileCatalog } from './activation-request.ts';

type CatalogReply = {ok: true; value: ProfileCatalog} | {ok: false; error: {message: string}};
interface Snapshot {
  catalog?: ProfileCatalog;
  error?: string;
  busy: boolean;
  revisionPending: boolean;
  confirmedRevision?: number;
}

/** One reader per client plugin instance. Refresh only while a settings view is mounted. */
export function createCatalogReader(read: () => Promise<CatalogReply>, revision: () => Promise<number | undefined>,
  listen: (refresh: () => void, verifyRevision: () => void) => Array<() => void>) {
  const listeners = new Set<() => void>();
  let stops: Array<() => void> = [];
  let generation = 0;
  let running = false;
  let queued = false;
  let snapshot: Snapshot = {busy: true, revisionPending: false};
  function publish(next: Snapshot) {
    snapshot = next;
    for (const listener of listeners) listener();
  }
  async function refresh() {
    if (running) { queued = true; return; }
    running = true;
    const current = generation;
    publish({...snapshot, busy:true});
    do {
      queued = false;
      let update: Pick<Snapshot,'catalog'|'error'>;
      try {
        const result = await read();
        update = result.ok ? {catalog:result.value} : {error:result.error.message};
      } catch (error) {
        update = {error:error instanceof Error ? error.message : String(error)};
      }
      if (generation !== current) return;
      const {error: _old, ...before} = snapshot;
      publish({...before, ...update, busy:queued});
    } while (queued && generation === current);
    if (generation === current) running = false;
  }
  let verifying = false;
  async function verifyRevision() {
    if (!snapshot.revisionPending || verifying) return;
    verifying = true;
    const current = generation;
    try {
      const confirmedRevision = await revision();
      if (current === generation && confirmedRevision !== undefined) {
        publish({...snapshot, revisionPending:false, confirmedRevision});
      }
    } catch { /* A later retry must verify the new connection before saving. */ }
    finally { if (current === generation) verifying = false; }
  }
  function retry() { void verifyRevision(); void refresh(); }
  function reconnect() {
    generation++;
    running = queued = verifying = false;
    publish({busy:true, revisionPending:true});
    if (listeners.size) retry();
  }
  return {
    getSnapshot: () => snapshot, retry, reconnect,
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (listeners.size === 1) { stops = listen(retry, verifyRevision); retry(); }
      return () => {
        listeners.delete(listener);
        if (!listeners.size) {
          for (const stop of stops) stop();
          generation++;
          running = queued = verifying = false;
          snapshot = {busy:true, revisionPending:snapshot.revisionPending};
        }
      };
    },
  };
}
