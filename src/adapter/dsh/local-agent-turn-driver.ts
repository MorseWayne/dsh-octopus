import { LocalTurnFailure, type LocalPendingQuestion, type LocalTaskReport, type LocalTurnReceipt } from '../../core/local-turn-receipt.ts';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { PreparationRefused } from '../../core/dispatch-receipt.ts';
import { AccountModelUnsupportedError, DEFAULT_LOCAL_EXECUTION } from '../../core/local-agents.ts';
import { DIRECT_RESULT_PAGE_BYTES, NOTICE_INLINE_BYTES } from '../../core/local-agent-delivery.ts';
import { formatRunDuration, truncateRunText } from '../../core/local-agent-runs.ts';
import { buildHeadTailPreview, capForegroundReply, resultPage } from './coordinator-delivery.ts';
import type { LocalAgentRunTracker } from './local-agent-tracker.ts';
import type { LocalAgentTurnResult } from './local-agent-turn-history.ts';

export { resultPage };

declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    'octopus-local-result': {
      kind: 'octopus-local-result'; form: 'notice'; summary: string; runId: string; turn: number;
      terminalResult?: true;
    };
  }
}

export interface LocalExecutionPolicy {
  /** Per router instance across owners. Zero preserves unrestricted cross-session admission. */
  maxConcurrentTotal?: number;
  maxConcurrentPerSession?: number;
  wakeOnResult?: boolean;
  /** Max ms an explicit foreground call (`run_in_background: false`) waits before auto-detaching to background (default 90_000; 0 disables). */
  foregroundDetachMs?: number;
  /** Max ms of silence while waiting on the model before emitting a non-destructive stall notice (default 180_000; 0 disables). */
  modelWaitStallMs?: number;
  /** Max ms of silence while a tool is running before emitting a non-destructive stall notice (default 300_000; 0 disables). */
  toolQuietStallMs?: number;
}

export interface LocalTurnActivity {
  kind?: string;
  summary?: string;
  toolStatus?: 'running' | 'completed' | 'failed';
}

export interface CompletedLocalTurn extends Record<string, unknown> {
  status: 'completed'; runId: string; turn: number; response: string; durationMs: number;
  receipt?: LocalTurnReceipt;
  taskReport?: LocalTaskReport;
  pendingQuestion?: LocalPendingQuestion;
  policyDenials?: number;
  threadId?: string; usage?: Record<string, unknown>;
}

export const DEFAULT_FOREGROUND_DETACH_MS = 90_000;
export const DEFAULT_MODEL_WAIT_STALL_MS = 3 * 60_000;
export const DEFAULT_TOOL_QUIET_STALL_MS = 5 * 60_000;
const MAX_NOTICE_CHANGED_FILES = 32;

type ActiveTurn = {
  owner: Agent | undefined;
  runId: string;
  turn: number;
  notify: boolean;
  abort: AbortController;
  done: Promise<unknown>;
  released: boolean;
  settled: boolean;
  lastActivityAt: number;
  activeTool?: string | undefined;
  stallReported: boolean;
  stallTimer?: ReturnType<typeof setTimeout> | undefined;
  detachForeground?: (() => void) | undefined;
};

/** Owns CLI turns, not native DSH jobs. Admission and opening a tracker turn are synchronous. */
export class LocalAgentTurnDriver {
  private readonly active = new Map<string, ActiveTurn>();
  private closed = false;
  private maintenance = 0;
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

  get maxConcurrentPerSession(): number {
    return this.policy.maxConcurrentPerSession ?? DEFAULT_LOCAL_EXECUTION.maxConcurrentPerSession;
  }

  checkAdmission(owner: Agent | undefined, runId?: string): void {
    if (this.closed || (owner && !this.live(owner))) throw new PreparationRefused('Local agent owner is no longer available');
    if (runId && this.active.has(runId)) throw new PreparationRefused('Local agent run is currently active');
    const capacity = this.policy.maxConcurrentTotal;
    if (capacity && this.active.size + this.maintenance >= capacity)
      throw new PreparationRefused(`Local agent limit reached across sessions (${capacity}); finish or cancel an active turn first`);
    const limit = this.maxConcurrentPerSession;
    let running = 0;
    for (const entry of this.active.values()) {
      if (entry.owner?.id === owner?.id && ++running >= limit)
        throw new PreparationRefused(`Local agent limit reached for this session (${limit}); finish or cancel an active turn first`);
    }
  }

  // Cleanup reviews have their own volatile tracker but share this router's capacity.
  reserveMaintenance() {
    this.checkAdmission(undefined);
    this.maintenance++;
    return { [Symbol.dispose]: () => { this.maintenance--; } };
  }

  launch(owner: Agent | undefined, runId: string, turn: number, notify: boolean,
    work: (signal: AbortSignal) => Promise<CompletedLocalTurn>, foreground?: AbortSignal, dispose?: () => Promise<void>, session?: AbortSignal) {
    if (!this.tracker.isLiveTurn(runId, turn) || this.active.has(runId))
      throw new PreparationRefused('Local turn is stale or already launched');
    this.checkAdmission(owner, runId);
    const abort = new AbortController();
    const onForegroundAbort = () => abort.abort(foreground?.reason ?? new Error('Foreground caller cancelled'));
    if (foreground) {
      if (foreground.aborted) {
        onForegroundAbort();
      } else {
        foreground.addEventListener('abort', onForegroundAbort, { once: true });
      }
    }
    const detachForeground = () => {
      if (foreground) foreground.removeEventListener('abort', onForegroundAbort);
    };
    const entry: ActiveTurn = {
      owner,
      runId,
      turn,
      notify,
      abort,
      done: Promise.resolve(),
      released: false,
      settled: false,
      lastActivityAt: Date.now(),
      stallReported: false,
      detachForeground,
    };
    const stop = () => {
      entry.released = true;
      this.clearStallTimer(entry);
      abort.abort(session?.reason);
    };
    session?.addEventListener('abort', stop, { once: true });
    if (session?.aborted) stop();
    this.active.set(runId, entry);
    this.tracker.setCancel(runId, reason => abort.abort(new Error(reason ?? 'Stopped')));
    if (notify) this.armStallTimer(entry);
    // Defer work until the handle and the teardown promise are both installed.
    const done = Promise.resolve().then(async () => {
      let payload: CompletedLocalTurn;
      try {
        // A pre-opened view belongs to the turn, including cancellation before work starts.
        try {
          abort.signal.throwIfAborted();
          payload = await work(abort.signal);
        } finally {
          if (dispose) await dispose();
        }
        abort.signal.throwIfAborted();
      } catch (err) {
        entry.settled = true;
        this.clearStallTimer(entry);
        const cause = abort.signal.aborted ? abort.signal.reason : err;
        const message = cause instanceof Error ? cause.message : String(cause);
        const source = abort.signal.aborted ? 'host_cancel' : err instanceof LocalTurnFailure ? err.source : 'host';
        const saved = this.tracker.finish(runId, {
          notify: entry.notify,
          source,
          ...(!abort.signal.aborted && (err instanceof LocalTurnFailure || err instanceof AccountModelUnsupportedError)
            && err.code && { code: err.code }),
          ...(err instanceof LocalTurnFailure ? { policyDenials: err.policyDenials } : {}),
          phase: source === 'host_cancel' || source === 'peer_cancel' ? 'killed' : 'failed', error: message, phaseDetail: truncateRunText(message, 180),
        }, turn);
        if (entry.notify && saved) this.deliver(entry, saved);
        if (saved) {
          const TerminalError = err instanceof PreparationRefused ? PreparationRefused : Error;
          const terminal = new TerminalError(JSON.stringify(saved), { cause: err });
          if (cause instanceof Error) terminal.name = cause.name;
          throw terminal;
        }
        throw err;
      }
      entry.settled = true;
      this.clearStallTimer(entry);
      const saved = this.tracker.finish(runId, {
        notify: entry.notify,
        phase: 'completed', phaseDetail: `Turn ${turn} completed in ${formatRunDuration(payload.durationMs)}`,
        durationMs: payload.durationMs, response: payload.response,
        ...(payload.pendingQuestion ? { pendingQuestion: payload.pendingQuestion } : {}),
        ...(payload.policyDenials ? { policyDenials: payload.policyDenials } : {}),
        ...(payload.threadId ? { threadId: payload.threadId } : {}), ...(payload.usage ? { usage: payload.usage } : {}),
      }, turn);
      if (entry.notify && saved) this.deliver(entry, saved);
      if (!saved || saved.status !== 'completed') throw new Error(JSON.stringify(saved ?? { runId, turn, error: 'Stale completion' }));
      // Only Octopus stores delegated counters. Foreground callers receive
      // the same usage-free result boundary as background notices.
      delete payload.usage;
      if (saved.taskReport) payload.taskReport = saved.taskReport;
      if (saved.pendingQuestion) {
        payload.pendingQuestion = saved.pendingQuestion;
        payload.needsCoordinatorReply = true;
        payload.replyWith = { tool: 'local_agent_delegate', resume_run_id: runId, prompt: '<answer>' };
      }
      if (saved.receipt) payload.receipt = saved.receipt;
      if (saved.persistenceWarning) payload.persistenceWarning = saved.persistenceWarning;
      // Cap inline foreground responses to the direct result page budget measuring the full
      // serialized JSON payload so metadata + response never exceed DIRECT_RESULT_PAGE_BYTES;
      // callers read remaining pages via local_agent_result.
      if (Buffer.byteLength(JSON.stringify(payload), 'utf8') > DIRECT_RESULT_PAGE_BYTES) {
        return capForegroundReply(payload, DIRECT_RESULT_PAGE_BYTES, {
          saved,
          keepExtraFields: true,
        }) as CompletedLocalTurn;
      }
      return payload;
    }).finally(() => {
      entry.settled = true;
      session?.removeEventListener('abort', stop);
      entry.detachForeground?.();
      entry.detachForeground = undefined;
      this.clearStallTimer(entry);
      if (this.active.get(runId) === entry) this.active.delete(runId);
    });
    entry.done = done;
    // Foreground callers receive the rejection; detached callers receive the terminal record/notice.
    void done.catch(() => {});
    return done;
  }

  /** Promotes an in-flight foreground turn to background without aborting it. Returns false if already settled. */
  detach(runId: string): boolean {
    const entry = this.active.get(runId);
    if (!entry || entry.settled || entry.released || this.closed) return false;
    entry.detachForeground?.();
    entry.detachForeground = undefined;
    entry.notify = true;
    this.tracker.updateMeta(runId, { background: true });
    this.tracker.upsertTranscript(runId, {
      id: `detached-t${entry.turn}`,
      kind: 'status',
      at: Date.now(),
      title: 'Moved to background; results will arrive automatically on completion',
      tone: 'info',
    });
    this.armStallTimer(entry);
    return true;
  }

  /** Waits for a foreground turn up to `foregroundDetachMs`, auto-detaching to background if still running. */
  waitOrDetach<R>(
    runId: string,
    done: Promise<CompletedLocalTurn>,
    makeDetachedReceipt: () => R,
  ): Promise<CompletedLocalTurn | R> {
    const detachMs = this.policy.foregroundDetachMs ?? DEFAULT_FOREGROUND_DETACH_MS;
    if (detachMs <= 0) return done;
    return new Promise<CompletedLocalTurn | R>((resolve, reject) => {
      let resolved = false;
      const timer = setTimeout(() => {
        if (resolved) return;
        if (this.detach(runId)) {
          resolved = true;
          resolve(makeDetachedReceipt());
        }
      }, detachMs);
      timer.unref?.();
      done.then(
        val => {
          clearTimeout(timer);
          if (!resolved) {
            resolved = true;
            resolve(val);
          }
        },
        err => {
          clearTimeout(timer);
          if (!resolved) {
            resolved = true;
            reject(err);
          }
        },
      );
    });
  }

  /** Records live activity from a running CLI turn, resetting the stall watchdog. */
  noteActivity(runId: string, activity?: LocalTurnActivity): void {
    const entry = this.active.get(runId);
    if (!entry || entry.settled) return;
    const prevLimit = this.stallLimitMs(entry);
    entry.lastActivityAt = Date.now();
    if (activity?.kind === 'tool') {
      if (activity.toolStatus === 'running') {
        entry.activeTool = activity.summary ? truncateRunText(activity.summary, 140) : 'tool';
      } else if (activity.toolStatus === 'completed' || activity.toolStatus === 'failed') {
        entry.activeTool = undefined;
      }
    } else if (activity?.kind === 'phase') {
      entry.activeTool = undefined;
    }
    const resumedFromStall = entry.stallReported;
    if (entry.stallReported) {
      entry.stallReported = false;
      this.tracker.upsertTranscript(runId, {
        id: `stall-t${entry.turn}`,
        kind: 'status',
        at: entry.lastActivityAt,
        title: 'Activity resumed',
        tone: 'info',
      });
    }
    const nextLimit = this.stallLimitMs(entry);
    // Avoid clearing/re-creating the timer on every streamed delta: onStallTimeout
    // already checks `elapsed < limit` and re-arms lazily when the deadline arrives.
    if (entry.notify && (resumedFromStall || entry.stallTimer === undefined || nextLimit < prevLimit)) {
      this.armStallTimer(entry);
    }
  }

  private stallLimitMs(entry: ActiveTurn): number {
    return entry.activeTool
      ? (this.policy.toolQuietStallMs ?? DEFAULT_TOOL_QUIET_STALL_MS)
      : (this.policy.modelWaitStallMs ?? DEFAULT_MODEL_WAIT_STALL_MS);
  }

  private clearStallTimer(entry: ActiveTurn): void {
    if (entry.stallTimer !== undefined) {
      clearTimeout(entry.stallTimer);
      entry.stallTimer = undefined;
    }
  }

  private armStallTimer(entry: ActiveTurn): void {
    this.clearStallTimer(entry);
    if (this.closed || entry.settled || entry.released || !entry.notify || entry.stallReported) return;
    const limit = this.stallLimitMs(entry);
    if (limit <= 0) return;
    const elapsed = Date.now() - entry.lastActivityAt;
    const delay = Math.max(0, limit - elapsed);
    const timer = setTimeout(() => {
      entry.stallTimer = undefined;
      this.onStallTimeout(entry);
    }, delay);
    timer.unref?.();
    entry.stallTimer = timer;
  }

  private onStallTimeout(entry: ActiveTurn): void {
    if (this.closed || entry.settled || entry.released || !entry.notify || entry.stallReported) return;
    if (this.active.get(entry.runId) !== entry) return;
    const limit = this.stallLimitMs(entry);
    if (limit <= 0) return;
    const elapsed = Date.now() - entry.lastActivityAt;
    if (elapsed < limit) {
      this.armStallTimer(entry);
      return;
    }
    entry.stallReported = true;
    const kind = entry.activeTool ? 'tool-quiet' : 'waiting';
    const silentSeconds = Math.max(1, Math.round(elapsed / 1000));
    const durationText = formatRunDuration(elapsed);
    const title = entry.activeTool
      ? `No output from ${entry.activeTool} for ${durationText} (still running)`
      : `No new output for ${durationText} (still running)`;
    const detail = 'Nothing was stopped; waiting for progress or explicit cancellation.';
    this.tracker.appendEvent(entry.runId, 'phase', title, detail);
    this.tracker.upsertTranscript(entry.runId, {
      id: `stall-t${entry.turn}`,
      kind: 'status',
      at: Date.now(),
      title,
      detail,
      tone: 'warning',
    });
    this.deliverStall(entry, kind, silentSeconds, durationText);
  }

  private deliverStall(
    entry: ActiveTurn,
    kind: 'waiting' | 'tool-quiet',
    silentSeconds: number,
    durationText: string,
  ): void {
    if (this.closed || entry.released || !entry.owner || !this.live(entry.owner)) return;
    const { runId, turn, activeTool } = entry;
    const summary = `Local agent ${runId}, turn ${turn}: stalled (${kind}, ${durationText} quiet)`;
    const detail = activeTool
      ? `Local agent ${runId} (turn ${turn}) has shown no output from ${activeTool} for ${durationText}. It is still running; nothing was stopped. Use local_agent_result to inspect or local_agent_cancel to stop it.`
      : `Local agent ${runId} (turn ${turn}) has made no new progress for ${durationText}. It is still running; nothing was stopped. Use local_agent_result to inspect or local_agent_cancel to stop it.`;
    const message = createUserMessage({
      content: [{
        type: 'text',
        text: JSON.stringify({
          type: 'stall',
          runId,
          turn,
          status: 'running',
          kind,
          silentSeconds,
          ...(activeTool ? { tool: activeTool } : {}),
          message: detail,
        }),
      }],
      source: { kind: 'octopus-local-result', form: 'notice', summary, runId, turn },
    });
    try {
      this.notify(entry.owner, message);
    } catch { this.warn(`${summary}; could not enqueue stall notice.`); }
  }

  private notify(owner: Agent, message: ReturnType<typeof createUserMessage>): void {
    const wake = this.policy.wakeOnResult ?? DEFAULT_LOCAL_EXECUTION.wakeOnResult;
    if (owner.status === 'idle' && wake) owner.followup(message);
    else {
      owner.inject(message);
      if (wake) owner.wake?.();
    }
  }

  private deliver(entry: ActiveTurn, result: LocalAgentTurnResult): void {
    if (this.closed || entry.released || !entry.owner || !this.live(entry.owner)) return;
    const { runId, turn, status, persistenceWarning } = result;
    const run = this.tracker.get(runId, false);
    const body = result.response ?? result.error ?? '';
    const totalChars = body.length;
    const totalBytes = Buffer.byteLength(body, 'utf8');
    const inline = totalBytes <= NOTICE_INLINE_BYTES;
    const allFiles = result.evidence?.changedFiles;
    const changedFiles = allFiles?.length ? allFiles.slice(0, MAX_NOTICE_CHANGED_FILES) : undefined;
    const changedFilesCount = allFiles && allFiles.length > MAX_NOTICE_CHANGED_FILES ? allFiles.length : undefined;
    const summary = result.pendingQuestion
      ? `Local agent ${runId}, turn ${turn}: awaiting coordinator reply — ${truncateRunText(result.pendingQuestion.question, 96)}`
      : `Local agent ${runId}, turn ${turn}: ${status}${result.receipt ? `, delivery ${result.receipt.delivery}, acceptance ${result.receipt.acceptance}` : ''}`;
    const message = createUserMessage({
      content: [{
        type: 'text',
        text: JSON.stringify({
          type: result.pendingQuestion ? 'question' : 'result',
          runId,
          turn,
          status,
          ...(run?.deliveryGroup && { deliveryGroup: run.deliveryGroup }),
          ...(run?.turns === turn && run.worktree && status !== 'completed' && {
            recovery: { worktree: run.worktree.status, canResume: run.canResume,
              ...(run.worktree.handedOffToRunId && { ownerRunId: run.worktree.handedOffToRunId }),
              ...(run.canResume && status === 'failed' && { resume_run_id: runId }),
              changesKnown: !!allFiles && !result.evidence?.changedFilesTruncated },
          }),
          ...(result.pendingQuestion ? {
            needsCoordinatorReply: true,
            pendingQuestion: result.pendingQuestion,
            replyWith: { tool: 'local_agent_delegate', resume_run_id: runId, prompt: '<answer>' },
          } : {}),
          ...(result.receipt ? { receipt: result.receipt } : {}),
          ...(result.taskReport ? { taskReport: result.taskReport } : {}),
          ...(changedFiles ? { changedFiles } : {}),
          ...(changedFilesCount !== undefined ? { changedFilesCount } : {}),
          ...(inline
            ? { body }
            : {
                totalChars,
                totalBytes,
                preview: buildHeadTailPreview(body),
                readWith: { tool: 'local_agent_result', run_id: runId, turn },
              }),
          ...(persistenceWarning ? { persistenceWarning } : {}),
        }),
      }],
      source: { kind: 'octopus-local-result', form: 'notice', summary, runId, turn,
        ...(!result.pendingQuestion && status !== 'killed' && { terminalResult: true as const }) },
    });
    try {
      this.notify(entry.owner, message);
    } catch { this.warn(`${summary}; could not enqueue notice. The saved turn can still be read.`); }
  }

  release(owner: Agent): void {
    for (const entry of this.active.values()) if (entry.owner === owner) {
      entry.released = true;
      this.clearStallTimer(entry);
      entry.abort.abort(new Error('Local agent owner disposed'));
    }
  }

  async dispose(): Promise<void> {
    this.closed = true;
    const pending = [...this.active.values()];
    for (const entry of pending) {
      this.clearStallTimer(entry);
      entry.abort.abort(new Error('Octopus unloaded'));
    }
    await Promise.allSettled(pending.map(entry => entry.done));
  }
}
