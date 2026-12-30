import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { UserMessage } from '@deepseek-ai/dsh-llm';
import { isLocalAgentRunLive } from '../../core/local-agent-runs.ts';
import type { LocalAgentRunTracker } from './local-agent-tracker.ts';

interface GoalStateLike {
  readonly phase?: string;
  readonly activation?: string;
}

interface GoalsServiceLike {
  get?(agent: Agent): GoalStateLike | undefined;
}

const STEP_SNAPSHOT_KINDS = new Set(['runtime-context', 'time-context', 'ptc-mode', 'tool-registry']);

function isWakeableInboxMessage(message: UserMessage): boolean {
  const source = message.source as { kind?: string; form?: string } | undefined;
  if (!source) return true;
  if (source.form === 'snapshot') return false;
  return !STEP_SNAPSHOT_KINDS.has(source.kind ?? '');
}

function hasArmedActiveGoal(ctx: Context, agent: Agent): boolean {
  const goals = (ctx as unknown as { get(name: string): unknown }).get('goals') as GoalsServiceLike | undefined;
  const state = goals?.get?.(agent);
  return state?.phase === 'active' && state?.activation === 'armed';
}

function hasLiveBackgroundRuns(tracker: LocalAgentRunTracker, sessionId: string): boolean {
  return tracker.list(sessionId).some(run => run.background && isLocalAgentRunLive(run.phase));
}

function hasInput(agent: Agent): boolean {
  return agent.inbox.nextTurn.length > 0 || agent.inbox.nextStep.some(isWakeableInboxMessage);
}

async function waitForInputOrStop(ctx: Context, owner: Agent, stop: AbortSignal) {
  if (stop.aborted || hasInput(owner)) return;
  const wake = Promise.withResolvers<void>();
  const done = () => wake.resolve();
  const off = ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    if (agent === owner && (owner.inbox.nextTurn.length > 0 || isWakeableInboxMessage(message))) done();
  });
  stop.addEventListener('abort', done, { once: true });
  try {
    if (!stop.aborted && !hasInput(owner)) await wake.promise;
  } finally {
    stop.removeEventListener('abort', done);
    off();
  }
}

/** A Worker runs outside DSH. Mnemon releases the owner's View at turn/end.
 * Subscribe before asynchronous checkout/bridge setup, then narrow the wait to
 * the actual read grant. Never delay another turn, a user message, or teardown. */
export function holdMnemonTurn(ctx: Context, owner: Agent, run: AbortSignal, lifetime: AbortSignal) {
  const boundary = ctx.agents?.turnBoundaryOf?.(owner.session);
  if (!boundary || boundary.openTurnStartSeq === null) return;
  const { lastTurn } = boundary;
  const released = new AbortController();
  const release = () => released.abort();
  let grant: AbortSignal | undefined;
  const off = ctx.on('agent/turn-stopping', async ({ agent, turn, signal }) => {
    if (agent !== owner || turn !== lastTurn || released.signal.aborted) return;
    await waitForInputOrStop(ctx, owner, AbortSignal.any([signal, run, lifetime, released.signal]));
  }, { prepend: true });
  return {
    isCurrent() {
      const current = ctx.agents.turnBoundaryOf(owner.session);
      return current.lastTurn === lastTurn && current.openTurnStartSeq !== null;
    },
    bind(signal: AbortSignal | undefined) {
      if (!signal || signal.aborted) return release();
      grant = signal;
      grant.addEventListener('abort', release, { once: true });
    },
    [Symbol.dispose]() {
      grant?.removeEventListener('abort', release);
      release();
      off();
    },
  };
}

/**
 * Holds a Goal-mode turn boundary ONLY while:
 * 1. An armed active Goal owns this live root agent,
 * 2. One or more background local agent turns are still running for this session, and
 * 3. No user/IM/skill/notice message is waiting in either inbox queue.
 *
 * Outside Goal mode only a turn-scoped Mnemon reader can request its own wait.
 */
export function installGoalTurnHold(
  ctx: Context,
  tracker: LocalAgentRunTracker,
  isLiveRoot: (agent: Agent) => boolean,
  lifetime: AbortSignal,
): () => void {
  return ctx.on('agent/turn-stopping', async ({ agent, signal }) => {
    if (!agent || !isLiveRoot(agent) || signal.aborted || lifetime.aborted) return;
    if (!hasArmedActiveGoal(ctx, agent)) return;
    if (hasInput(agent)) return;
    if (!hasLiveBackgroundRuns(tracker, String(agent.id))) return;

    const settled = new AbortController();
    const offTracker = tracker.subscribe(change => {
      if (change.sessionId && change.sessionId !== String(agent.id)) return;
      if (!hasLiveBackgroundRuns(tracker, String(agent.id))) settled.abort();
    });
    try {
      if (!hasArmedActiveGoal(ctx, agent) || !hasLiveBackgroundRuns(tracker, String(agent.id))) return;
      await waitForInputOrStop(ctx, agent, AbortSignal.any([signal, lifetime, settled.signal]));
    } finally {
      offTracker();
    }
  }, { prepend: true });
}
