import type { ManualMergeResult } from '../../core/manual-merge.ts';

export type Preview = { refs: string[]; ref: string; plan?: ManualMergeResult };
type Conflict = { ref: string; failed: Extract<ManualMergeResult, {ok:false}>; versions: Map<string,string> };
type Snapshot = { key?: string; preview?: Preview; conflict?: Conflict; target: string; generation: number };

// One read per session/repository/group, even when the sidebar and dock coexist.
// A conflict is diagnostic history only. Never reuse its plan for a write.
export class DeliveryPreview {
  private snapshot: Snapshot = { target: '', generation: 0 };
  private listeners = new Set<() => void>();
  private ticket = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private requested: string | undefined;
  get = () => this.snapshot;
  get attached() { return this.listeners.size > 0; }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  private publish(next: Snapshot) {
    this.snapshot = next;
    for (const notify of this.listeners) notify();
  }
  cancel() {
    this.ticket++;
    this.requested = undefined;
    clearTimeout(this.timer);
  }
  refresh = () => {
    this.cancel();
    this.publish({ ...this.snapshot, generation: this.snapshot.generation + 1 });
  };
  select = (target: string) => {
    this.cancel();
    this.publish({ target, generation: this.snapshot.generation + 1 });
  };
  read(key: string, versions: Map<string,string>, load: () => Promise<Preview>, delay = 280) {
    if (key === this.requested) return;
    this.cancel();
    this.requested = key;
    const ticket = this.ticket;
    this.timer = setTimeout(async () => {
      const preview = await load().catch((): Preview => ({ ref: '', refs: [], plan: { ok: false, error: 'connection' } }));
      if (ticket !== this.ticket) return;
      const { plan, ref } = preview;
      let conflict = this.snapshot.conflict;
      if (ref && ref !== conflict?.ref) conflict = undefined;
      if (plan && !plan.ok && ['conflict', 'diverged'].includes(plan.error)) {
        conflict = { ref, failed: plan, versions };
      } else if (plan?.ok && plan.action === 'preflight' &&
          (!conflict?.failed.affectedRuns?.length || conflict.failed.affectedRuns.every(id => versions.has(id)))) conflict = undefined;
      this.publish({ key, preview, target: this.snapshot.target, generation: this.snapshot.generation,
        ...(conflict && { conflict }) });
    }, delay);
  }
}

const stores = new Map<string, DeliveryPreview>();
export function acquirePreview(scope: string) {
  const store = stores.get(scope) ?? new DeliveryPreview();
  stores.set(scope, store);
  return store;
}
export function releasePreview(scope: string, store: DeliveryPreview) {
  if (!store.attached && stores.get(scope) === store) {
    store.cancel();
    stores.delete(scope);
  }
}
