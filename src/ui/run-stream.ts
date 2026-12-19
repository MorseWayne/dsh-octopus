import type { LocalAgentRunSnapshot } from '../core/local-agent-runs.ts';

export interface SseCallbacks {
  onEvent: (event: string, data: unknown) => void;
  onActivity?: () => void;
  onNotFound?: () => void;
  onError?: (err: string) => void;
}

export async function readSse(
  request: () => Promise<Response | undefined>,
  signal: AbortSignal,
  callbacks: SseCallbacks,
): Promise<'not_found' | 'ended' | 'error'> {
  try {
    const res = await request();
    if (!res) return 'error';
    if (res.status === 404) {
      callbacks.onNotFound?.();
      return 'not_found';
    }
    if (!res.ok || !res.body) {
      callbacks.onError?.(`HTTP ${res.status}`);
      return 'error';
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let currentEvent = 'message';
    let dataLines: string[] = [];

    const dispatchBlock = () => {
      if (dataLines.length === 0) {
        currentEvent = 'message';
        return;
      }
      const rawData = dataLines.join('\n');
      const evtName = currentEvent;
      currentEvent = 'message';
      dataLines = [];
      let data: unknown;
      try { data = JSON.parse(rawData); }
      catch { data = rawData; }
      callbacks.onEvent(evtName, data);
    };

    try {
      while (!signal.aborted) {
        const { value, done } = await reader.read();
        if (done) break;
        callbacks.onActivity?.();
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          if (line === '') {
            dispatchBlock();
          } else if (line.startsWith(':')) {
            // heartbeat comment
          } else if (line.startsWith('event:')) {
            currentEvent = line.slice(6).trim() || 'message';
          } else if (line.startsWith('data:')) {
            const rest = line.slice(5);
            dataLines.push(rest.startsWith(' ') ? rest.slice(1) : rest);
          }
        }
      }
    } finally {
      try { await reader.cancel(); } catch { /* ignore */ }
    }
    return 'ended';
  } catch (err) {
    if (signal.aborted) return 'ended';
    callbacks.onError?.(err instanceof Error ? err.message : 'stream_error');
    return 'error';
  }
}

function sortRunsLikeServer(runs: LocalAgentRunSnapshot[]): LocalAgentRunSnapshot[] {
  return [...runs].sort((a, b) => {
    const aLive = a.phase === 'selecting' || a.phase === 'running';
    const bLive = b.phase === 'selecting' || b.phase === 'running';
    if (aLive !== bLive) return aLive ? -1 : 1;
    const diff = aLive
      ? b.startedAt - a.startedAt
      : (b.finishedAt ?? b.startedAt) - (a.finishedAt ?? a.startedAt);
    return diff || a.runId.localeCompare(b.runId);
  });
}

// The worker and each page reduce deltas identically. Only new subscribers
// receive the complete list, subsequent messages carry individual changes.
export function reduceRunList(
  prev: readonly LocalAgentRunSnapshot[], event: string, data: unknown,
): readonly LocalAgentRunSnapshot[] | undefined {
  const row = data as { runs?: LocalAgentRunSnapshot[]; run?: LocalAgentRunSnapshot; runId?: string } | null;
  if (event === 'snapshot' && Array.isArray(row?.runs)) return row.runs;
  if (event === 'delete' && typeof row?.runId === 'string') {
    return prev.filter(r => r.runId !== row.runId);
  }
  const next = row?.run;
  if ((event === 'upsert' || event === 'update') && next && typeof next.runId === 'string') {
    const idx = prev.findIndex(r => r.runId === next.runId);
    return sortRunsLikeServer(idx < 0 ? [next, ...prev] : prev.map((r, i) => i === idx ? next : r));
  }
}
