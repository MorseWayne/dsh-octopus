import type { LocalAgentDetailPatch, LocalAgentRunSnapshot } from '../../../core/local-agent-runs.ts';

export type DetailCursor = { run: LocalAgentRunSnapshot; seq: number };

function upsert<T>(rows: T[], drop: number, changes: T[] | undefined, key: (row: T) => string | number) {
  if (!Number.isSafeInteger(drop) || drop < 0 || drop > rows.length) return;
  if (!changes?.length) return drop ? rows.slice(drop) : rows;
  const next = rows.slice(drop);
  const positions = new Map(next.map((item, index) => [key(item), index]));
  for (const item of changes) {
    const id = key(item);
    const index = positions.get(id) ?? next.length;
    positions.set(id, index);
    next[index] = item;
  }
  return next;
}

/** undefined means discard this connection's cursor and request a new snapshot. */
export function applyLocalAgentDetailPatch(cursor: DetailCursor, patch: LocalAgentDetailPatch): DetailCursor | undefined {
  if (!patch || !Number.isSafeInteger(patch.seq) || patch.seq !== cursor.seq + 1 ||
      !patch.base || typeof patch.base !== 'object') return;
  const run = { ...cursor.run, ...patch.base };
  for (const key of patch.unset ?? []) Reflect.deleteProperty(run, key);
  if (run.runId !== cursor.run.runId) return;
  const prev = cursor.run.transcript ?? [];
  let transcript = upsert(prev, patch.transcriptDrop ?? 0, patch.transcriptUpserts, item => item.id);
  const events = upsert(cursor.run.events, patch.eventsDrop ?? 0, patch.eventsUpserts, event => event.seq);
  if (!transcript || !events) return;
  if (patch.textDeltas?.length) {
    if (transcript === prev) transcript = prev.slice();
    for (const delta of patch.textDeltas) {
      const index = transcript.findLastIndex(item => item.id === delta.id);
      const item = transcript[index];
      // JS length is in UTF-16 code units, as is the server cursor.
      if (!item || (item.kind !== 'message' && item.kind !== 'thinking') ||
          item.text.length !== delta.offset || typeof delta.text !== 'string') return;
      transcript[index] = { ...item, text: item.text + delta.text, updatedAt: delta.updatedAt };
    }
  }
  return { run: { ...run, transcript, events }, seq: patch.seq };
}
