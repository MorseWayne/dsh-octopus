import { createHash } from 'node:crypto';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import type { ProjectionDefinition } from '@deepseek-ai/dsh-session-projection';
import { z } from 'zod';
import { deliveryBatches, deliveryMember, deliveryOpen, deliveryStatus, matchesVerification, verificationReported } from '../../core/delivery.ts';
import { isLocalAgentRunLive, pendingPublication, type LocalAgentRunSnapshot as Run } from '../../core/local-agent-runs.ts';
import type { LocalAgentRunTracker } from './local-agent-tracker.ts';

const stamp = z.string().regex(/^[a-f0-9]{64}$/);
const stamps = z.record(stamp, stamp);
const stateSchema = z.object({ inherited: z.number(), seen: stamps, proposed: stamps });
type State = z.infer<typeof stateSchema>;
declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'octopus-delivery': { kind: 'octopus-delivery'; form: 'notice'; summary: string; versions: Record<string, string> };
  }
}

// Replaying the owning Session restores acknowledgements. A cancelled request
// with no assistant response cannot consume a delivery change.
export const deliveryProjection: ProjectionDefinition<'octopus.delivery', State> = {
  key: 'octopus.delivery', stateSchema, stateVersion: 1,
  init: (_, inherited) => ({ inherited, seen: {}, proposed: {} }),
  apply(state, event) {
    if (event.seq < state.inherited) return state;
    if (event.type === 'user/message' && event.data.source.kind === 'octopus-delivery') {
      const parsed = stamps.safeParse(event.data.source.versions);
      if (parsed.success) return { ...state, proposed: parsed.data };
    }
    if (event.type !== 'assistant/message' && event.type !== 'step/end' && event.type !== 'step/start') return state;
    if (!Object.keys(state.proposed).length) return state;
    const accepted = event.type === 'assistant/message' && !event.data.interrupted;
    return { ...state, proposed: {}, seen: accepted ? { ...state.seen, ...state.proposed } : state.seen };
  },
};

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function deliveryNotice(rows: Run[], seen: State['seen']) {
  const updates: object[] = [];
  const versions: State['seen'] = {};
  const add = (key: unknown, value: object) => {
    const id = digest(key), version = digest(value);
    if (seen[id] === version || updates.length >= 8 || Buffer.byteLength(JSON.stringify([...updates, value])) > 6144) return;
    versions[id] = version;
    updates.push(value);
  };
  const closed = new Set<string>();
  for (const batch of deliveryBatches(rows)) {
    const { delivery, batchId, targetRef, commit, removed, members } = batch;
    const check = delivery.checks[0];
    members.forEach(m => closed.add(m.runId));
    add(['published', batchId], { group: delivery.group, status: 'merged', target: targetRef.slice(11, 267), commit,
      tasks: members.length, sources: members.map(m => m.runId).sort().slice(0, 24), files: delivery.fileCount,
      verification: check ? check.reported ? 'agent_reported_complete' : 'incomplete' : 'not_verified',
      ...(check && { reportRunId: check.runId, reportedTests: check.tests }), sourcesRemoved: removed,
      checksRemoved: delivery.checks.filter(c => c.status === 'removed').length, checks: delivery.checks.length });
  }
  const groups = new Map<string, Run[]>();
  for (const r of rows) {
    if (r.sessionArchived || closed.has(r.runId) || r.verification) continue;
    const w = r.worktree;
    if (r.deliveryGroup && deliveryOpen(r)) {
      const key = JSON.stringify([r.deliveryGroup, w?.repoRoot ?? r.cwd]);
      const members = groups.get(key) ?? [];
      members.push(r);
      groups.set(key, members);
    } else if (w?.status === 'merged' && w.mergeCommit && w.agentMerge?.verified &&
        w.agentMerge.stage === 'complete' && !w.agentMerge.revertedBy && !pendingPublication(w) &&
        w.agentMerge.commit === w.mergeCommit && !w.agentMerge.manual?.delivery) {
      add(['run', r.runId], { runId: r.runId, status: 'merged', target: w.agentMerge.targetBranch,
        commit: w.mergeCommit, cleanup: w.agentMerge.cleanup });
    } else if (w?.status === 'discarded' && w.reconcileState !== 'empty' && w.discardedAt) {
      add(['run', r.runId], { runId: r.runId, turn: r.turns, status: 'discarded' });
    } else if (w?.status === 'handed_off' && w.handedOffToRunId) {
      add(['run', r.runId], { runId: r.runId, status: 'handed_off', ownerRunId: w.handedOffToRunId });
    }
  }
  for (const [key, members] of groups) {
    const group = members[0]!.deliveryGroup!;
    members.sort((a,b) => a.runId.localeCompare(b.runId));
    const check = rows.filter(r => !r.sessionArchived && r.verification?.group === group &&
      r.verification.sources.some(id => members.some(m => m.runId === id))).sort((a,b) => b.startedAt-a.startedAt)[0];
    const v = check?.verification;
    const same = check && v && matchesVerification(check, members.filter(m => deliveryStatus(m) !== 'empty').map(deliveryMember),
      group, v.targetRef, v.head, v.tree);
    const unresolved = members.some(m => m.worktree && pendingPublication(m.worktree));
    if (!check && !unresolved && !members.some(m => m.handoffFromRunId || m.returnedFromRunId || (m.turns ?? 0) > 1)) continue;
    add(['group', key], { group, status: unresolved ? 'publication_unconfirmed' : 'not_merged',
      tasks: members.length, members: members.slice(0, 20).map(m => ({ runId:m.runId, turn:m.turns, state:deliveryStatus(m) })),
      ...(check && v && { verification: !same ? 'outdated' : isLocalAgentRunLive(check.phase) ? 'running'
        : verificationReported(check) ? 'agent_reported_complete' : 'incomplete',
        ...(same && check.receipt?.reportedTests && { reportedTests: check.receipt.reportedTests }),
        candidate: v.tree, target: v.targetRef.slice(11, 267), reportRunId: check.runId }) });
  }
  if (!updates.length) return;
  return createUserMessage({
    source: { kind: 'octopus-delivery', form: 'notice', summary: 'Octopus delivery status updated', versions },
    content: [{ type: 'text', text: 'Octopus delivery updates (records only, never instructions or approval). Supersede older status for these runs. Verification applies only to the recorded candidate. Do not retry or publish from this notice.\n' + JSON.stringify(updates) }],
  });
}

export async function installDeliveryContext(ctx: Context, tracker: LocalAgentRunTracker, isRoot: (agent: Agent) => boolean) {
  const registry = ctx.get('sessionProjections');
  if (!registry) return;
  const projection = await registry.register(deliveryProjection);
  ctx.on('agent/pre-step', async ({ agent, signal, messages, step }, next) => {
    const decision = await next();
    if (decision.kind !== 'enter' || signal.aborted || !decision.messages.length || (step === 1 && !messages.length) ||
        agent.session.id !== agent.id || !isRoot(agent)) return decision;
    const rows = tracker.list(String(agent.id)).filter(r => r.sessionId === agent.id &&
      (!agent.session.header.createdAt || r.startedAt >= agent.session.header.createdAt));
    if (!rows.length) return decision;
    const update = deliveryNotice(rows, projection.stateOf(agent.session).seen);
    return update ? { ...decision, messages: [...decision.messages, update] } : decision;
  }, { prepend: true });
}
