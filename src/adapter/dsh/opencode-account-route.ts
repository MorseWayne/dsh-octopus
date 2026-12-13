import type { Context } from '@deepseek-ai/cordis';
import { z } from 'zod';
import { OPENCODE_PROVIDERS_PATH, publicSnapshot } from '../../core/opencode-providers.ts';
import { nativeTextModel, nativeNonce, nativePromptLimit, safeNativeText } from '../../core/opencode-native-text.ts';
import { createNativeProviderActions, readNativeProviders } from '../engines/opencode/native-service.ts';
import { OPENCODE_ACCOUNTS_PATH, OPENCODE_ACCOUNT_LIMIT, type OpenCodeAccountAction,
  type OpenCodeAccountList } from '../../core/local-agent-accounts.ts';
import { openCodeAccountAction, type OpenCodeAccount } from '../engines/opencode/identities.ts';
import { accountReply, accountRoute, sameOrigin } from './account-route.ts';
import { publicProvider } from '../../core/opencode-local.ts';
import { isOpenCodeStateDirectoryError } from '../../core/opencode.ts';
import { localAgentFetchRegistry } from './local-agent-fetch.ts';
import { loginProvider, OPENCODE_LOGIN_PATH } from '../../core/opencode-login.ts';
import type { NativeLogin } from '../engines/opencode/native-login.ts';

interface Manager {
  manage(action: OpenCodeAccountAction): Promise<OpenCodeAccount[]>;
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

// Connection authenticates the owner and handles proxies and external ports.
// The listener checks above apply only to legacy bindings.
export function sameOriginLoginWorkbench(request: Request | undefined, path: string) {
  if (!request || request.method !== 'POST' || request.signal.aborted || !request.headers.get('host')) return false;
  const url = new URL(request.url);
  return url.href === url.origin + '/' + path && sameOrigin(request, url) &&
    /^application\/json(?:;\s*charset=utf-8)?$/i.test(request.headers.get('content-type') ?? '');
}

const serviceUnavailable = (error: unknown) =>
  accountReply({ error: isOpenCodeStateDirectoryError(error) ? 'opencode_state_directory' : 'service_unavailable' }, 409);

const provider = z.string().refine(loginProvider);
const loginAction = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('status') }),
  z.strictObject({ action: z.literal('canResume'), runId: z.string().regex(/^lar-[0-9a-f]{12}$/), turn: z.number().int().positive() }),
  z.strictObject({ action: z.literal('revoke') }),
  z.strictObject({ action: z.literal('refresh') }),
  z.strictObject({ action: z.literal('enable'), providers: z.array(provider).min(1).max(32),
    acceptNativeHistory: z.literal(true), acceptNativeConfig: z.literal(true),
    acceptChargesAndRetries: z.literal(true), automaticProvider: provider.optional() }),
]);

export function openCodeLoginRoute(lifetime: AbortSignal, login: NativeLogin) {
  lifetime.addEventListener('abort', login.revoke, { once: true });
  const current = () => !lifetime.aborted;
  let pending = false;
  return accountRoute('/' + OPENCODE_LOGIN_PATH, loginAction, async (action, request) => {
    if (!request.headers.get('host') || !current()) return accountReply({ error: 'forbidden' }, 403);
    if (action.action === 'canResume') return { available: login.canResume(action.runId, action.turn) };
    if (action.action === 'revoke') login.revoke();
    if (action.action === 'status' || action.action === 'revoke') return login.status();
    if (pending) return accountReply({ error: 'service_unavailable' }, 409);
    pending = true;
    try {
      const signal = AbortSignal.any([request.signal, lifetime]);
      if (action.action === 'refresh') return await login.refresh(signal);
      const { providers, automaticProvider } = action;
      if (new Set(providers).size !== providers.length || (automaticProvider && !providers.includes(automaticProvider)))
        return accountReply({ error: 'invalid_request' }, 400);
      return await login.refresh(signal, { current, providers, ...(automaticProvider && { automaticProvider }) });
    } catch (error) { return serviceUnavailable(error); }
    finally { pending = false; }
  }, { limit: 4096, allow: action => action.action === 'enable' });
}

const textFields = {
  model: z.string().refine(ref => !!nativeTextModel(ref)),
  prompt: z.string().refine(value => safeNativeText(value, nativePromptLimit)),
};
const providerAction = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('readProviders'), authorize: z.literal(true) }),
  z.strictObject({ action: z.literal('prepareText'), review: z.literal(true), offer: z.string().regex(nativeNonce), ...textFields }),
  z.strictObject({ action: z.literal('sendText'), ticket: z.string().regex(nativeNonce), ...textFields,
    confirmSend: z.literal(true), allowRetries: z.literal(true), acceptMultipleCharges: z.literal(true) }),
]);

// Connection admits only the Host owner to an exact route. Bind the review
// to this registration and the validated browser origin, never to caller-supplied IDs.
// textScope returns the current immutable saved revision while enabled, and
// undefined otherwise. Omitting it leaves the endpoint read-only.
export function openCodeProviderRoute(lifetime: AbortSignal,
  read = readNativeProviders, textScope: () => object | undefined = () => undefined) {
  const actions = createNativeProviderActions(read, textScope);
  lifetime.addEventListener('abort', actions.clear, { once: true });
  let active = false;
  return accountRoute('/' + OPENCODE_PROVIDERS_PATH, providerAction, async (action, request) => {
    if (!request.headers.get('host')) return accountReply({ error: 'forbidden' }, 403);
    const origin = request.headers.get('origin')!;
    const sameSource = () => !!request.headers.get('host') && request.headers.get('origin') === origin &&
      sameOrigin(request, new URL(request.url));
    const signal = AbortSignal.any([request.signal, lifetime]);
    if (active || signal.aborted) return accountReply({ error: 'service_unavailable' }, 409);
    active = true;
    try {
      if (action.action === 'readProviders') {
        const result = await actions.discover(origin, signal);
        signal.throwIfAborted();
        return publicSnapshot(result);
      }
      if (action.action === 'prepareText')
        return actions.prepare(origin, action) ?? accountReply({ error: 'review_required' }, 409);
      const result = await actions.send(origin, action, signal, sameSource);
      if (signal.aborted || result.error === 'outcome_unknown') return accountReply({ error: 'outcome_unknown' }, 502);
      return result.error ? accountReply({ error: result.error }, 409) : result;
    } catch (error) {
      return action.action === 'sendText' ? accountReply({ error: 'outcome_unknown' }, 502)
        : serviceUnavailable(error);
    }
    finally { active = false; }
  }, { limit: 16 * 1024, allow: action => action.action === 'prepareText' || action.action === 'sendText' });
}

export function installOpenCodeProviders(ctx: Context, lifetime: AbortSignal, textScope?: () => object | undefined, login?: NativeLogin) {
  ctx.inject(['connection'], child => {
    try {
      const registry = localAgentFetchRegistry(child);
      if (!registry) throw new Error();
      const scope = new AbortController();
      child.effect(() => () => scope.abort(), 'octopus.openCodeProviders');
      const signal = AbortSignal.any([lifetime, scope.signal]);
      registry.register(openCodeProviderRoute(signal, readNativeProviders, textScope));
      if (login) registry.register(openCodeLoginRoute(signal, login));
    } catch { child.logger.warn('Octopus could not mount OpenCode provider viewing.'); }
  });
}

export function openCodeAccountRoute(manager: Manager, getListener: () => Listener | undefined) {
  const schema = openCodeAccountAction.or(z.strictObject({ action: z.literal('hasBindings') }));
  return accountRoute('/' + OPENCODE_ACCOUNTS_PATH, schema, async (action, request) => {
    const listener = getListener();
    const source = new URL(request.headers.get('origin')!);
    if (listener && !matchesListener(listener, source)) return accountReply({ error: 'forbidden' }, 403);
    // Opening the provider view only needs to know whether to offer legacy
    // management, including for disabled accounts absent from probe results.
    if (action.action === 'hasBindings')
      return { hasBindings: (await manager.manage({ action: 'list' })).length > 0 };
    const canGrantPaid = !!listener && secureListener(listener, source);
    if (action.action === 'grantPaid' && !canGrantPaid)
      return accountReply({ error: 'secure_transport_required',
        message: 'Use HTTPS on the DSH listener or open DSH on a local loopback listener.' }, 403);
    try {
      const rows = await manager.manage(action);
      return {
        accounts: rows.map(({ accountId, label, enabled, local, paidModels }) => ({
          accountId, label, enabled, explicitOnly: true, busy: manager.busy(accountId),
          ...(local && { local: publicProvider(local) }),
          ...(!local && paidModels?.length && { paidModels: paidModels.map(({ model, expiresAt }) => ({ model, expiresAt })) }),
        })),
        limit: OPENCODE_ACCOUNT_LIMIT, canGrantPaid,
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
