import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';

/** Auto and Full Access share a sandbox mode. Only the live owner preset
 * determines which policy is in force, including on resumes and handoffs. */
export function sessionAccess(ctx: Context, owner: Agent) {
  const scope = typeof owner.ctx?.get === 'function' ? owner.ctx : ctx;
  const { session } = owner;
  const preset = (scope.get?.('permissionPresets') as { current?(s: unknown): string } | undefined)?.current?.(session);
  const policy = scope.get?.('sandboxPolicy')?.resolve({ session });
  const service = scope.get?.('approval') as { overrideOf?(s: unknown): string | undefined; config?: { policy?: string } } | undefined;
  const approval = service?.overrideOf?.(session) ?? service?.config?.policy;
  const matching = policy?.mode === 'danger-full-access' && !!session?.id && policy.sessionId === session.id;
  const auto = preset === 'auto';
  const fullAccess = matching && preset === 'danger-full-access' && approval === 'never';
  return {
    auto,
    fullAccess,
    hostShellRoot: fullAccess || (matching && auto && (approval === 'ask' || approval === 'never'))
      ? policy.workspaceRoot : undefined,
  };
}
