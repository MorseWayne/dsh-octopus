// HTTP/1.1 shares a small connection pool across pages. Reserve one stream for
// the run list and one for the latest detail view, or AGY when no detail is open.
type StreamMode = 'stream' | 'poll' | 'hidden';
type Subscription = {
  kind: 'list' | 'detail' | 'agy';
  mode?: StreamMode;
  update: (mode: StreamMode) => void;
};

const subscriptions = new Set<Subscription>();

function reconcile(): void {
  const hidden = typeof document !== 'undefined' && document.hidden;
  const entries = [...subscriptions];
  const extra = entries.findLast(s => s.kind === 'detail') ?? entries.find(s => s.kind === 'agy');
  // Release the old stream before opening its replacement.
  const mode = hidden ? 'hidden' : 'poll';
  for (const s of entries) {
    if (!hidden && (s.kind === 'list' || s === extra)) continue;
    if (s.mode === mode || !subscriptions.has(s)) continue;
    s.mode = mode;
    s.update(mode);
  }
  if (hidden) return;
  for (const s of entries) {
    if ((s.kind !== 'list' && s !== extra) || s.mode === 'stream' || !subscriptions.has(s)) continue;
    s.mode = 'stream';
    s.update('stream');
  }
}

export function watchStreamMode(kind: Subscription['kind'], update: Subscription['update']): () => void {
  const entry = { kind, update };
  subscriptions.add(entry);
  if (subscriptions.size === 1 && typeof document !== 'undefined') {
    document.addEventListener?.('visibilitychange', reconcile);
  }
  reconcile();
  return () => {
    subscriptions.delete(entry);
    if (!subscriptions.size && typeof document !== 'undefined') {
      document.removeEventListener?.('visibilitychange', reconcile);
    }
    reconcile();
  };
}
