import type { Agent } from '@deepseek-ai/dsh-agent';
import type { UserMessage } from '@deepseek-ai/dsh-llm';
import { PreparationRefused } from '../../core/dispatch-receipt.ts';
import { isLocalAgentRunLive, truncateRunText, type LocalAgentRunSnapshot } from '../../core/local-agent-runs.ts';
import type { LocalAgentRunTracker } from './local-agent-tracker.ts';

// Leave room for delivery within the embedded AGY bridge's 120s minimum deadline.
export const LOCAL_WAIT_MS = 90_000;
export const MAX_WAIT_TURNS = 16;

export function localTurnProgress(run: LocalAgentRunSnapshot) {
  const event = run.events.findLast(item => item.summary.trim());
  const brief = (text: string) => truncateRunText(text, 32);
  return {
    updatedAt: run.updatedAt,
    ...(run.phaseDetail && { phaseDetail: brief(run.phaseDetail) }),
    ...(event && { lastEvent: { at: event.at, kind: event.kind, summary: brief(event.summary) } }),
  };
}

function isUser({ source }: UserMessage) {
  const kind: string = source.kind;
  return kind === 'user' || kind === 'user-question-reply';
}

function isNotice({ source }: UserMessage) {
  const kind: string = source.kind;
  return kind === 'user-approval' || ('form' in source && (source.form === 'notice' || source.form === 'relay'));
}

/** Observe the existing delivery paths. Only the driver sends result bodies. */
export async function waitForLocalTurns(
  owner: Agent, tracker: LocalAgentRunTracker, turns: readonly { run_id: string; turn: number }[], signal: AbortSignal,
  bridge?: AbortSignal,
) {
  signal.throwIfAborted();
  const targets = new Map<string, number>();
  if (!turns.length || turns.length > MAX_WAIT_TURNS)
    throw new PreparationRefused(`Select 1–${MAX_WAIT_TURNS} background turns.`);
  for (const { run_id, turn } of turns) {
    if (run_id.length > 64 || !run_id.trim() || targets.has(run_id) || !Number.isSafeInteger(turn) || turn < 1)
      throw new PreparationRefused('Select distinct run IDs with exact positive turn numbers.');
    targets.set(run_id, turn);
  }

  const wake = Promise.withResolvers<void>();
  let interruption: 'user_input' | 'notice' | undefined;
  function observe(message: UserMessage) {
    if (isUser(message)) interruption = 'user_input';
    else if (isNotice(message)) interruption ??= 'notice';
    else return;
    wake.resolve();
  }
  const ready = new Map<string, { runId: string; turn: number; status: string }>();
  let unavailable = false;
  function check(runId: string, turn: number) {
    if (ready.has(runId)) return;
    const status = tracker.backgroundTurnPhase(owner.id, runId, turn);
    if (!status) unavailable = true;
    else if (isLocalAgentRunLive(status)) return;
    else ready.set(runId, { runId, turn, status });
    wake.resolve();
  }

  const offInbox = owner.ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    if (agent === owner) observe(message);
  });
  const offTracker = tracker.subscribe(({ runId }) => {
    const turn = targets.get(runId);
    if (turn !== undefined) check(runId, turn);
  });
  const abort = () => wake.resolve();
  signal.addEventListener('abort', abort, { once: true });
  bridge?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(wake.resolve, LOCAL_WAIT_MS);
  try {
    // Subscribe before checking both sources. Validate the entire set even if
    // an earlier member is already terminal. Never follow a resume to turn N+1.
    signal.throwIfAborted();
    if (bridge?.aborted) wake.resolve();
    for (const [id, turn] of targets) check(id, turn);
    owner.inbox.nextStep.forEach(observe);
    owner.inbox.nextTurn.forEach(observe);
    await wake.promise;
    signal.throwIfAborted();
    if (unavailable) throw new PreparationRefused('Background turn unavailable in this session. Check the receipt before continuing.');
    // A synchronous finish can also enqueue a notice. Prioritize real input
    // across both queues and leave all messages for the host to claim.
    if (interruption !== 'user_input' && ready.size) return { status: 'ready', turns: [...ready.values()] };
    if (!interruption && bridge?.aborted) return { status: 'interrupted' };
    if (!interruption) {
      const turns = [...targets].flatMap(([runId, turn]) => {
        const run = tracker.get(runId, false);
        if (!run || run.sessionId !== owner.id || !run.background || run.turns !== turn) return [];
        return [{ runId, turn, status: run.phase, progress: localTurnProgress(run) }];
      });
      return { status: 'timeout', turns };
    }
    const queued = owner.inbox.nextTurn.some(interruption === 'user_input' ? isUser : isNotice);
    return { status: interruption, ...(queued && { queued: true, message: 'Input queued for the next turn. Yield now.' }) };
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
    bridge?.removeEventListener('abort', abort);
    offTracker();
    offInbox();
  }
}
