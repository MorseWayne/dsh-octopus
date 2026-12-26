/** Use the caller's scoped DSH stream. The workbench only needs session IDs,
 * never search excerpts, prompts or tool arguments. */
type Frame = { type: 'matches'; items: readonly { sessionId: string }[] }
  | { type: 'done'; available: boolean; complete: boolean; hasMore: boolean };

export type HostSearch = (request: {
  query: string; archived: 'include'; expanded?: boolean; continuation?: boolean; seen?: string[];
}, signal: AbortSignal) => AsyncIterable<Frame>;

export async function matchingOwners(search: HostSearch, text: string, signal: AbortSignal) {
  const query = text.trim();
  if (!query || query.length > 500) throw new Error('Invalid session query');
  const ids = new Set<string>();
  for (let page = 0; page < 10; page++) {
    signal.throwIfAborted();
    const before = ids.size;
    let more = false;
    const frames = search({ query, archived: 'include',
      ...(page ? { continuation: true, expanded: true, seen: [...ids] } : {}) }, signal);
    for await (const frame of frames) {
      signal.throwIfAborted();
      if (frame.type === 'matches') {
        for (const item of frame.items) ids.add(item.sessionId);
        continue;
      }
      if (!frame.available) throw new Error('Session search unavailable');
      if (!frame.hasMore) return { ids, complete: frame.complete };
      more = true;
      break;
    }
    // Missing terminal frames and repeated pages cannot establish completeness.
    if (!more || ids.size === before) break;
  }
  return { ids, complete: false };
}
