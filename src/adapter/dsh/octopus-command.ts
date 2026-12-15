import type { Agent } from '@deepseek-ai/dsh-agent';
import type { Context } from '@deepseek-ai/cordis';
import { isLocalAgentRunLive } from '../../core/local-agent-runs.ts';
import { availableModelEfforts, effectiveLocalAgentsConfig,
  type LocalAgentsConfig, type LocalAgentStatus } from '../../core/local-agents.ts';
import type { RoutingConfig } from '../../core/routing-policy.ts';
import type { LocalAgentTools } from './local-agent-tools.ts';
import { sessionMode, coordinatorPlanning } from './coordinator-preset.ts';

function openCodeAccess(local: LocalAgentsConfig, status: LocalAgentStatus) {
  const mode = local.writePolicy;
  if (mode === 'read-only') return 'read-only policy';
  if (!status.models.some(m => m.openCode?.workspaceTool && availableModelEfforts(status, m)))
    return 'no eligible signed-in edit model';
  return (mode === 'worktree' ? 'worktree edits' : 'direct writes') +
    ' require a writable main session and a signed-in model with editing support';
}

export function installOctopusCommand(
  ctx: Context,
  tools: LocalAgentTools,
  config: () => RoutingConfig,
  agyStatus: () => string,
  isRoot: (agent: Agent) => boolean,
  agyBridge?: () => boolean,
) {
  ctx.inject(['commands'], (scope) => {
    const commands = scope.get('commands') as
      | { find?(agent: undefined, name: string): unknown; register(def: unknown): unknown }
      | undefined;
    if (!commands || commands.find?.(undefined, 'octo')) return;
    commands.register({
      name: 'octo',
      description: 'DSH Octopus Workbench',
      input: { hint: '[status | runs | preview [category] | doctor]' },
      async handler(invocation?: { rawInput?: string; signal?: AbortSignal; agent?: Agent }) {
        const [command, category] = (invocation?.rawInput?.trim() || 'status').split(/\s+/);
        const owner = invocation?.agent && isRoot(invocation.agent) ? invocation.agent : undefined;
        const runs = tools.tracker.list(owner?.id);
        if (command === 'runs') {
          const lines = runs
            .slice(0, 10)
            .map((r) =>
              [
                r.runId,
                r.phase,
                r.agentLabel ?? r.agent,
                r.model,
                r.accountId,
                r.evidence?.writeBoundary,
                r.evidence?.approvalPolicy,
                r.worktree?.branch,
                r.evidence?.changedFiles?.join(', '),
              ]
                .filter(Boolean)
                .join(' · '),
            );
          return { kind: 'success', text: lines.join('\n') || 'No recent runs.' };
        }
        if (command === 'preview') {
          const result = await tools.previewRoute(category ? { category } : {}, invocation?.signal, owner);
          return {
            kind: 'success',
            text: result.ok
              ? [
                  result.selection.explanation.summary,
                  ...(result.selection.agent === 'opencode' ? [result.selection.writeBoundary] : []),
                  ...result.selection.explanation.excluded.map((e) =>
                    [e.agent, e.accountId, e.detail].filter(Boolean).join(' · '),
                  ),
                ].join('\n')
              : result.error,
          };
        }
        if (command !== 'status' && command !== 'doctor')
          return { kind: 'error', text: '/octo [status | runs | preview [category] | doctor]' };
        const routing = config();
        const local = effectiveLocalAgentsConfig(routing.localAgents);
        const mode = owner && sessionMode(ctx, owner);
        const statuses = await tools.discovery.probeAll(local, {
          forceRefresh: command === 'doctor', includeNativeLogin: !!owner,
          ...(invocation?.signal ? { signal: invocation.signal } : {}),
        });
        const lines = statuses.map((s) =>
          [
            s.label,
            !s.enabled ? 'disabled' : s.available ? 'ready' : s.error || 'unavailable',
            ...(s.enabled && s.autoParticipate !== undefined ? [s.autoParticipate
              ? (s.id === 'opencode' ? 'auto routing includes signed-in models (subscription or charges may apply)' : 'auto routing enabled')
              : 'explicit routes only'] : []),
            ...(s.id === 'opencode' && s.available ? [
              openCodeAccess(local, s),
              s.manifest?.supportsNativeResume ? 'native resume available' : 'native resume unavailable',
            ] : []),
            ...(s.accounts?.map(
              (a) => a.accountId + ' (' + (a.signedIn === undefined ? 'login unverified' : a.signedIn ? (a.quotaState ?? 'unknown quota') : 'signed out') + ')',
            ) ?? []),
          ].join(' · '),
        );
        return {
          kind: 'success',
          text: [
            'DSH Octopus · local agents',
            'Session: ' + (mode ?? 'no active root') + (ctx.get('agentPresets') ? '' : ' (presets unavailable)'),
            ...(mode === 'coordinator' && owner ? [
              coordinatorPlanning(ctx, owner) ? 'Planning: read-only dispatch' : 'Edits: isolated worktrees · delivery: Smart Merge to the selected local branch',
              'Smart Merge: ' + (local.worktreeAutoAgentMerge ? 'automatic review enabled' : 'manual start required in the workbench'),
              agyBridge?.() ? 'AGY bridge enabled. Strict launch requires Linux bwrap and a managed account with file credentials.' : 'AGY Coordinator unavailable: enable embedded AGY and its MCP bridge',
            ] : []),
            ...lines,
            runs.filter((r) => isLocalAgentRunLive(r.phase)).length + ' active / ' + runs.length + ' recent',
            command === 'doctor' ? agyStatus() : 'Open Octopus in the left sidebar.',
          ].join('\n'),
        };
      },
    });
  });
}
