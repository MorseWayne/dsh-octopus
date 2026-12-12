import type { Context } from '@deepseek-ai/cordis';
import { z } from 'zod';
import { CODEX_ACCOUNTS_PATH, type CodexAccountAction } from '../../core/local-agent-accounts.ts';
import { accountIdSchema, labelSchema } from './codex-account-store.ts';
import { CodexLoginBlocked, type CodexAccounts } from './codex-accounts.ts';
import { accountReply, accountRoute } from './account-route.ts';
import { localAgentFetchRegistry } from './local-agent-fetch.ts';

const path = '/' + CODEX_ACCOUNTS_PATH;
const actionSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('list') }),
  z.strictObject({ action: z.literal('start') }),
  z.strictObject({ action: z.enum(['status', 'cancel']), operationId: z.string().regex(/^[0-9a-f]{32}$/) }),
  z.strictObject({ action: z.literal('rename'), accountId: accountIdSchema, label: labelSchema }),
  z.strictObject({ action: z.literal('setEnabled'), accountId: accountIdSchema, enabled: z.boolean() }),
  z.strictObject({ action: z.literal('remove'), accountId: accountIdSchema }),
]);

export function codexAccountRoute(manager: CodexAccounts) {
  return accountRoute<CodexAccountAction>(path, actionSchema, async (action, request) => {
    switch (action.action) {
      case 'start':
        try { return await manager.start(request.signal); }
        catch (error) {
          if (error instanceof CodexLoginBlocked) return accountReply({ error: error.code, message: error.message }, 409);
          throw error;
        }
      case 'status':
      case 'cancel': return manager.status(action.operationId, action.action === 'cancel');
      default: return manager.manage(action);
    }
  });
}

export function installCodexAccounts(ctx: Context, manager: CodexAccounts) {
  ctx.inject(['connection'], child => {
    try {
      const registry = localAgentFetchRegistry(child);
      if (!registry) throw new Error();
      // Connection owns registration disposal and checks the admitted owner Peer.
      registry.register(codexAccountRoute(manager));
      child.effect(() => () => manager.cancelLogin(), 'octopus.codexLogin');
    } catch { child.logger.warn('Octopus could not mount Codex account management.'); }
  });
}
