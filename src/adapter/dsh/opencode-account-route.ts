import type { Context } from '@deepseek-ai/cordis';
import { z } from 'zod';
import { OPENCODE_PROVIDERS_PATH, publicSnapshot } from '../../core/opencode-providers.ts';
import { readNativeProviders } from '../engines/opencode/native-service.ts';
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

function secureListener(listener: Listener, source: URL) {
  return listener.protocol === 'https:' || (loopback(listener.host) && loopback(source.hostname));
}

// A separate Connection exact route (owner peers only). No dependencies on
// the identity store, configured CLI, probe, status cache or routing.
export function openCodeProviderRoute(getListener: () => Listener | undefined, lifetime: AbortSignal,
  read = readNativeProviders) {
  const schema = z.strictObject({ action: z.literal('readProviders'), authorize: z.literal(true) });
  let active = false;
  return accountRoute('/' + OPENCODE_PROVIDERS_PATH, schema, async (_, request) => {
    const listener = getListener();
    const source = new URL(request.headers.get('origin')!);
    if (!request.headers.get('host') || !listener?.host || !listener.port || !matchesListener(listener, source) ||
        !secureListener(listener, source)) return accountReply({ error: 'secure_transport_required' }, 403);
    const signal = AbortSignal.any([request.signal, lifetime]);
    if (active || signal.aborted) return accountReply({ error: 'service_unavailable' }, 409);
    active = true;
    try {
      const result = await read(signal);
      signal.throwIfAborted();
      return publicSnapshot(result);
    } catch { return accountReply({ error: 'service_unavailable' }, 409); }
    finally { active = false; }
  });
}

export function installOpenCodeProviders(ctx: Context, lifetime: AbortSignal) {
  ctx.inject(['connection'], child => {
    try {
      const registry = localAgentFetchRegistry(child);
      if (!registry) throw new Error();
      const scope = new AbortController();
      child.effect(() => () => scope.abort(), 'octopus.openCodeProviders');
      registry.register(openCodeProviderRoute(() => child.get('webServer', false) as Listener | undefined,
        AbortSignal.any([lifetime, scope.signal])));
    } catch { child.logger.warn('Octopus could not mount OpenCode provider viewing.'); }
  });
}

export function openCodeAccountRoute(manager: Manager, getListener: () => Listener | undefined) {
  const schema = openCodeAccountAction.or(previewLocalAction).or(z.strictObject({ action: z.literal('hasBindings') }));
  return accountRoute('/' + OPENCODE_ACCOUNTS_PATH, schema, async (action, request) => {
    const listener = getListener();
    const source = new URL(request.headers.get('origin')!);
    if (listener && !matchesListener(listener, source)) return accountReply({ error: 'forbidden' }, 403);
    // Opening the provider view only needs to know whether to offer legacy
    // management, including for disabled accounts absent from probe results.
    if (action.action === 'hasBindings')
      return { hasBindings: (await manager.manage({ action: 'list' })).length > 0 };
    const canSubmitApiKey = !!listener && secureListener(listener, source);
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
