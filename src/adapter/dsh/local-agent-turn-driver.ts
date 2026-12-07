import type { Agent } from '@deepseek-ai/dsh-agent';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { PreparationRefused } from '../../core/dispatch-receipt.ts';
import { formatRunDuration, safeSlice, truncateRunText } from '../../core/local-agent-runs.ts';
import type { LocalAgentRunTracker, LocalAgentTurnResult } from './local-agent-tracker.ts';

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'team-router-local-result': {
      kind: 'team-router-local-result'; form: 'notice'; summary: string; runId: string; turn: number;
    };
  }
}

export interface LocalExecutionPolicy {
  maxConcurrentPerSession?: number;
  wakeOnResult?: boolean;
}

export interface CompletedLocalTurn extends Record<string, unknown> {
  status: 'completed'; runId: string; turn: number; response: string; durationMs: number;
  threadId?: string; usage?: Record<string, unknown>;
}

const INLINE_BYTES = 4096;
const RESULT_PAGE_CHARS = 12 * 1024;

/** The continuation offset is a JS string offset, never the middle of a surrogate pair. */
export function resultPage(result: LocalAgentTurnResult, offset: number) {
  const field = result.response === undefined ? 'error' : 'response';
  const body = result[field];
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > (body?.length ?? 0)) {
    throw new PreparationRefused('Invalid local result offset');
  }
  if (body === undefined) return { ...result };
  if (offset > 0 && /[\uD800-\uDBFF]/.test(body[offset - 1]!) && /[\uDC00-\uDFFF]/.test(body[offset] ?? '')) {
    throw new PreparationRefused('Invalid local result offset: use nextOffset from the previous page');
  }
  const text = safeSlice(body.slice(offset), RESULT_PAGE_CHARS);
  const next = offset + text.length;
  return { ...result, [field]: text, ...(next < body.length ? { nextOffset: next } : {}) };
}

type ActiveTurn = { owner: Agent; abort: AbortController; done: Promise<unknown>; released: boolean };

/** Owns CLI turns, not native DSH jobs. Admission and opening a tracker turn are synchronous. */
export class LocalAgentTurnDriver {
  private readonly active = new Map<string, ActiveTurn>();
  private closed = false;
  private readonly tracker: LocalAgentRunTracker;
  private readonly live: (owner: Agent) => boolean;
  private readonly policy: LocalExecutionPolicy;
  private readonly warn: (text: string) => void;

  constructor(tracker: LocalAgentRunTracker, live: (owner: Agent) => boolean, policy: LocalExecutionPolicy, warn: (text: string) => void) {
    this.tracker = tracker;
    this.live = live;
    this.policy = policy;
    this.warn = warn;
  }

  checkAdmission(owner: Agent, runId?: string): void {
    if (this.closed || !this.live(owner)) throw new PreparationRefused('Local agent owner is no longer available');
    if (runId && this.active.has(runId)) throw new PreparationRefused('Local agent run is currently active');
    const limit = this.policy.maxConcurrentPerSession ?? 10;
    if ([...this.active.values()].filter(t => t.owner.id === owner.id).length >= limit) {
      throw new PreparationRefused(`Local agent limit reached for this session (${limit}); finish or cancel an active turn first`);
    }
  }

  launch(owner: Agent, runId: string, turn: number, notify: boolean, work: (signal: AbortSignal) => Promise<CompletedLocalTurn>, foreground?: AbortSignal) {
    const abort = new AbortController();
    const signal = foreground ? AbortSignal.any([abort.signal, foreground]) : abort.signal;
    const entry: ActiveTurn = { owner, abort, released: false, done: Promise.resolve() };
    this.active.set(runId, entry);
    this.tracker.setCancel(runId, reason => abort.abort(new Error(reason ?? 'Stopped')));
    // Defer work until the handle and the teardown promise are both installed.
    const done = Promise.resolve().then(async () => {
      let payload: CompletedLocalTurn;
      try {
        signal.throwIfAborted();
        payload = await work(signal);
        signal.throwIfAborted();
      } catch (err) {
        const cause = signal.aborted ? signal.reason : err;
        const message = cause instanceof Error ? cause.message : String(cause);
        const saved = this.tracker.finish(runId, {
          phase: signal.aborted ? 'killed' : 'failed', error: message, phaseDetail: truncateRunText(message, 140),
        }, turn);
        if (notify && saved) this.deliver(entry, saved);
        throw err;
      }
      const saved = this.tracker.finish(runId, {
        phase: 'completed', phaseDetail: `Turn ${turn} completed in ${formatRunDuration(payload.durationMs)}`,
        durationMs: payload.durationMs, response: payload.response,
        ...(payload.threadId ? { threadId: payload.threadId } : {}), ...(payload.usage ? { usage: payload.usage } : {}),
      }, turn);
      if (notify && saved) this.deliver(entry, saved);
      if (saved?.persistenceWarning) payload.persistenceWarning = saved.persistenceWarning;
      return payload;
    }).finally(() => { if (this.active.get(runId) === entry) this.active.delete(runId); });
    entry.done = done;
    // Foreground callers receive the rejection; detached callers receive the terminal record/notice.
    void done.catch(() => {});
    return done;
  }

  private deliver(entry: ActiveTurn, result: LocalAgentTurnResult): void {
    if (this.closed || entry.released || !this.live(entry.owner)) return;
    const { runId, turn, status, persistenceWarning } = result;
    const body = result.response ?? result.error ?? '';
    const inline = Buffer.byteLength(body, 'utf8') <= INLINE_BYTES;
    const summary = `Local agent ${runId}, turn ${turn}: ${status}`;
    const message = createUserMessage({
      content: [{ type: 'text', text: JSON.stringify({ type: 'result', runId, turn, status,
        ...(inline ? { body } : { preview: truncateRunText(body, 400), readWith: { tool: 'local_agent_result', run_id: runId, turn } }),
        ...(persistenceWarning ? { persistenceWarning } : {}),
      }) }],
      source: { kind: 'team-router-local-result', form: 'notice', summary, runId, turn },
    });
    try {
      if (entry.owner.status === 'idle' && this.policy.wakeOnResult !== false) entry.owner.followup(message);
      else entry.owner.inject(message);
    } catch { this.warn(`${summary}; could not enqueue notice. The saved turn can still be read.`); }
  }

  release(owner: Agent): void {
    for (const entry of this.active.values()) if (entry.owner === owner) {
      entry.released = true;
      entry.abort.abort(new Error('Local agent owner disposed'));
    }
  }

  async dispose(): Promise<void> {
    this.closed = true;
    const pending = [...this.active.values()];
    for (const entry of pending) entry.abort.abort(new Error('Team Router unloaded'));
    await Promise.allSettled(pending.map(entry => entry.done));
  }
}
