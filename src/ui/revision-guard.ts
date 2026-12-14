// Reconnect invalidates the draft's connection even when no settings page is mounted.
// Only a matching host revision and routing fingerprint can release the save guard.
interface Snapshot { revisionPending: boolean; confirmedRevision?: number }

export function createRevisionGuard(
  read: () => Promise<number | undefined>,
  listen: (verify: () => void) => Array<() => void>,
) {
  let snapshot: Snapshot = { revisionPending: false };
  let generation = 0;
  let checking = false;
  let queued = false;
  let stops: Array<() => void> = [];
  const listeners = new Set<() => void>();
  function publish(next: Snapshot) {
    snapshot = next;
    for (const listener of listeners) listener();
  }
  async function verify() {
    if (!snapshot.revisionPending || !listeners.size) return;
    if (checking) { queued = true; return; }
    const current = generation;
    checking = true;
    try {
      do {
        queued = false;
        const revision = await read().catch(() => undefined);
        if (generation !== current) return;
        if (revision !== undefined && !queued) publish({ revisionPending: false, confirmedRevision: revision });
      } while (generation === current && queued && snapshot.revisionPending);
    } finally {
      if (generation === current) checking = false;
    }
  }
  return {
    getSnapshot: () => snapshot,
    reconnect() {
      generation++;
      checking = queued = false;
      publish({ revisionPending: true });
      void verify();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (listeners.size === 1) {
        stops = listen(verify);
        void verify();
      }
      return () => {
        listeners.delete(listener);
        if (!listeners.size) {
          generation++;
          checking = queued = false;
          for (const stop of stops.splice(0)) stop();
        }
      };
    },
  };
}
