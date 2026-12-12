import type { Context } from '@deepseek-ai/cordis';
import { isLocalAgentRunLive } from '../../core/local-agent-runs.ts';
import { effectiveLocalAgentsConfig } from '../../core/local-agents.ts';
import type { RoutingConfig } from '../../core/routing-policy.ts';
import type { LocalAgentTools } from './local-agent-tools.ts';

export function installOctopusCommand(
  ctx: Context,
  tools: LocalAgentTools,
  config: () => RoutingConfig,
  agyStatus: () => string,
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
      async handler(invocation?: { rawInput?: string; signal?: AbortSignal }) {
        const [command, category] = (invocation?.rawInput?.trim() || 'status').split(/\s+/);
        const runs = tools.tracker.list();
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
          const result = await tools.previewRoute(category ? { category } : {});
          return {
            kind: 'success',
            text: result.ok
              ? [
                  result.selection.explanation.summary,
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
        const statuses = await tools.discovery.probeAll(local, {
          forceRefresh: command === 'doctor',
          ...(invocation?.signal ? { signal: invocation.signal } : {}),
        });
        const lines = statuses.map((s) =>
          [
            s.label,
            !s.enabled ? 'disabled' : s.available ? 'ready' : s.error || 'unavailable',
            ...(s.id === 'opencode' && s.available ? [
              'read-only text, explicit routes only',
              s.manifest?.supportsNativeResume ? 'native resume advertised' : 'native resume unavailable',
              s.verifiedMcpBridge ? 'HTTP tools/list verified, authorize each turn' : 'HTTP tools/list unverified',
            ] : []),
            ...(s.accounts?.map(
              (a) => a.accountId + ' (' + (a.signedIn === undefined ? 'login unverified' : a.signedIn ? (a.quotaState ?? 'unknown quota') : 'signed out') + ')',
            ) ?? []),
          ].join(' · '),
        );
        return {
          kind: 'success',
          text: [
            'DSH Octopus · ' +
              (routing.smart ? 'smart' : 'fixed') +
              ' · ' +
              local.priority,
            ...lines,
            runs.filter((r) => isLocalAgentRunLive(r.phase)).length + ' active / ' + runs.length + ' recent',
            command === 'doctor' ? agyStatus() : 'Open Octopus in the left sidebar.',
          ].join('\n'),
        };
      },
    });
  });
}
