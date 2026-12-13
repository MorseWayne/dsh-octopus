import type { Context } from '@deepseek-ai/cordis';
import { OPENCODE_ACCOUNTS_PATH, OPENCODE_ACCOUNT_LIMIT, type OpenCodeAccountAction,
  type OpenCodeAccountList, type OpenCodeLocalPreview } from '../../core/local-agent-accounts.ts';
import { openCodeAccountAction, previewLocalAction, type OpenCodeAccount } from '../engines/opencode/identities.ts';
import { accountReply, accountRoute } from './account-route.ts';
import { publicPreview, publicProvider } from '../../core/opencode-local.ts';
import { localAgentFetchRegistry } from './local-agent-fetch.ts';

interface Manager {
  manage(action: OpenCodeAccountAction): Promise<OpenCodeAccount[]>;
  previewLocal?(action: Extract<OpenCodeAccountAction, { action: 'previewLocal' }>): Promise<OpenCodeLocalPreview>;
  busy(accountId: string): boolean;
  changed(): void;
}

type Listener = { protocol: string; host: string; port?: number };
const loopback = (host: string) => host === 'localhost' || host === '::1' || host === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(host);

// Connection may replace the URL with http://dsh.internal. Neither an absolute
// request target nor Origin/Forwarded headers prove that the listener uses TLS.
function matchesListener(listener: Listener, origin: URL) {
  const port = Number(origin.port || (origin.protocol === 'https:' ? 443 : 80));
  return listener.protocol === origin.protocol && (listener.port === undefined || listener.port === port);
}

export function openCodeAccountRoute(manager: Manager, getListener: () => Listener | undefined) {
  return accountRoute<OpenCodeAccountAction>('/' + OPENCODE_ACCOUNTS_PATH, openCodeAccountAction.or(previewLocalAction), async (action, request) => {
    const listener = getListener();
    const source = new URL(request.headers.get('origin')!);
    if (listener && !matchesListener(listener, source)) return accountReply({ error: 'forbidden' }, 403);
    const canSubmitApiKey = !!listener && (listener.protocol === 'https:' || (loopback(listener.host) && loopback(source.hostname)));
    if (['add', 'previewLocal', 'bindLocal', 'grantPaid'].includes(action.action) && !canSubmitApiKey)
      return accountReply({ error: 'secure_transport_required',
        message: 'Use HTTPS on the DSH listener or open DSH on a local loopback listener.' }, 403);
    if (action.action === 'previewLocal') {
      if (!manager.previewLocal) return accountReply({ error: 'account_unavailable' }, 409);
      return publicPreview(await manager.previewLocal(action));
    }
    try {
      const rows = await manager.manage(action);
      return {
        accounts: rows.map(({ accountId, label, enabled, local, paidModels }) => ({
          accountId, label, enabled, explicitOnly: true, busy: manager.busy(accountId),
          ...(local && { local: publicProvider(local) }),
          ...(!local && paidModels?.length && { paidModels: paidModels.map(({ model, expiresAt }) => ({ model, expiresAt })) }),
        })),
        limit: OPENCODE_ACCOUNT_LIMIT, canSubmitApiKey,
      } satisfies OpenCodeAccountList;
    } finally {
      // Even a failed delete may have committed a tombstone.
      if (action.action !== 'list') manager.changed();
    }
  });
}

export function installOpenCodeAccounts(ctx: Context, manager: Manager) {
  ctx.inject(['connection'], child => {
    try {
      const registry = localAgentFetchRegistry(child);
      if (!registry) throw new Error();
      registry.register(openCodeAccountRoute(manager, () => child.get('webServer', false) as Listener | undefined));
    } catch { child.logger.warn('Octopus could not mount OpenCode account management.'); }
  });
}
