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

/**
 * Holds a Goal-mode turn boundary ONLY while:
 * 1. An armed active Goal owns this live root agent,
 * 2. One or more background local agent turns are still running for this session, and
 * 3. No user/IM/skill/notice message is waiting in either inbox queue.
 *
 * Ordinary interactive conversations are completely unaffected: their turns close cleanly
 * to `idle`, allowing natural user interjection while `wakeOnResult` resumes on settlement.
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
    if (agent.inbox.nextTurn.length > 0 || agent.inbox.nextStep.some(isWakeableInboxMessage)) return;
    if (!hasLiveBackgroundRuns(tracker, String(agent.id))) return;

    const wake = Promise.withResolvers<void>();
    const done = () => wake.resolve();
    const offInbox = ctx.on('agent/inbox/inserted', ({ agent: target, message }) => {
      if (target !== agent) return;
      if (agent.inbox.nextTurn.length > 0 || isWakeableInboxMessage(message)) done();
    });
    const offTracker = tracker.subscribe(change => {
      if (change.sessionId && change.sessionId !== String(agent.id)) return;
      if (!hasLiveBackgroundRuns(tracker, String(agent.id))) done();
    });
    const combined = AbortSignal.any([signal, lifetime]);
    combined.addEventListener('abort', done, { once: true });
    try {
      // Re-check after subscribing to close any race between check and subscribe.
      if (
        combined.aborted ||
        !hasArmedActiveGoal(ctx, agent) ||
        agent.inbox.nextTurn.length > 0 ||
        agent.inbox.nextStep.some(isWakeableInboxMessage) ||
        !hasLiveBackgroundRuns(tracker, String(agent.id))
      ) {
        return;
      }
      await wake.promise;
    } finally {
      combined.removeEventListener('abort', done);
      offTracker();
      offInbox();
    }
  }, { prepend: true });
}
