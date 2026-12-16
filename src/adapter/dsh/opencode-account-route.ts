import { createManagedService } from '../engines/opencode/managed-service.ts';
import { resolveLocalAgentCommand } from '../agents/cli.ts';
import type { Context } from '@deepseek-ai/cordis';
import { z } from 'zod';
import { OPENCODE_PROVIDERS_PATH, publicSnapshot } from '../../core/opencode-providers.ts';
import { nativeTextModel, nativeNonce, nativePromptLimit, safeNativeText } from '../../core/opencode-native-text.ts';
import { createNativeProviderActions, readNativeProviders, type ProviderReader } from '../engines/opencode/native-service.ts';
import {
  activateOpenCodeCredential,
  cancelOpenCodeOAuth,
  completeOpenCodeOAuth,
  connectOpenCodeKey,
  listOpenCodeCredentials,
  listOpenCodeIntegrations,
  pollOpenCodeOAuth,
  removeOpenCodeCredential,
  startOpenCodeOAuth,
} from '../engines/opencode/native-auth.ts';
import { accountReply, accountRoute, sameOrigin } from './account-route.ts';
import { nativeCatalogDiagnostic, OpenCodeFailure, isServiceDiagnosticReason } from '../../core/opencode.ts';
import { localAgentFetchRegistry } from './local-agent-fetch.ts';
import { OPENCODE_LOGIN_PATH } from '../../core/opencode-login.ts';
import type { NativeLogin } from '../engines/opencode/native-login.ts';

// Connection authenticates the owner and handles proxies and external ports.
// The listener checks above apply only to legacy bindings.
export function sameOriginLoginWorkbench(request: Request | undefined, path: string) {
  if (!request || request.method !== 'POST' || request.signal.aborted || !request.headers.get('host')) return false;
  const url = new URL(request.url);
  return url.href === url.origin + '/' + path && sameOrigin(request, url) &&
    /^application\/json(?:;\s*charset=utf-8)?$/i.test(request.headers.get('content-type') ?? '');
}

function serviceUnavailable(error: unknown) {
  const code = nativeCatalogDiagnostic(error);
  const reason = error instanceof OpenCodeFailure ? error.serviceReason : undefined;
  return accountReply({ error: code ?? 'service_unavailable',
    ...(code === 'opencode_service' && isServiceDiagnosticReason(reason) && { reason }) }, 409);
}

const loginAction = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('status') }),
  z.strictObject({ action: z.literal('canResume'), runId: z.string().regex(/^lar-[0-9a-f]{12}$/), turn: z.number().int().positive() }),
  z.strictObject({ action: z.literal('refresh') }),
]);

export function openCodeLoginRoute(lifetime: AbortSignal, login: NativeLogin) {
  return accountRoute('/' + OPENCODE_LOGIN_PATH, loginAction, async (action, request) => {
    if (!request.headers.get('host') || lifetime.aborted) return accountReply({ error: 'forbidden' }, 403);
    if (action.action === 'canResume') return { available: login.canResume(action.runId, action.turn) };
    try {
      const result = await login.status(action.action === 'refresh');
      lifetime.throwIfAborted();
      request.signal.throwIfAborted();
      return result;
    } catch (error) { return serviceUnavailable(error); }
  });
}

const textFields = {
  model: z.string().refine(ref => !!nativeTextModel(ref)),
  prompt: z.string().refine(value => safeNativeText(value, nativePromptLimit)),
};
const idField = z.string().trim().min(1).max(128).regex(/^[a-zA-Z0-9][a-zA-Z0-9._:@-]{0,127}$/);
const optionalLabel = z.string().trim().max(64).optional();
const providerAction = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('readProviders') }),
  z.strictObject({ action: z.literal('readUsage') }),
  z.strictObject({ action: z.literal('listIntegrations') }),
  z.strictObject({ action: z.literal('connectKey'), integrationID: idField, key: z.string().trim().min(1).max(1024), label: optionalLabel }),
  z.strictObject({ action: z.literal('oauthStart'), integrationID: idField, methodID: z.string().trim().min(1).max(128), label: optionalLabel }),
  z.strictObject({ action: z.literal('oauthStatus'), integrationID: idField, attemptID: idField }),
  z.strictObject({ action: z.literal('oauthComplete'), integrationID: idField, attemptID: idField, code: z.string().trim().min(1).max(2048) }),
  z.strictObject({ action: z.literal('oauthCancel'), integrationID: idField, attemptID: idField }),
  z.strictObject({ action: z.literal('listCredentials') }),
  z.strictObject({ action: z.literal('activateCredential'), credentialID: idField }),
  z.strictObject({ action: z.literal('removeCredential'), credentialID: idField }),
  z.strictObject({ action: z.literal('prepareText'), review: z.literal(true), offer: z.string().regex(nativeNonce), ...textFields }),
  z.strictObject({ action: z.literal('sendText'), ticket: z.string().regex(nativeNonce), ...textFields,
    confirmSend: z.literal(true), allowRetries: z.literal(true), acceptMultipleCharges: z.literal(true) }),
]);

// Connection admits only the Host owner to an exact route. Bind the review
// to this registration and the validated browser origin, never to caller-supplied IDs.
// textScope returns the current immutable saved revision while enabled, and
// undefined otherwise. Omitting it leaves the endpoint read-only.
export function openCodeProviderRoute(lifetime: AbortSignal,
  read?: ProviderReader, textScope: () => object | undefined = () => undefined, shared?: NativeLogin['managed'],
  onAuthChanged?: () => void) {
  const managed = shared ?? createManagedService(() => resolveLocalAgentCommand('opencode').command);
  if (!shared) lifetime.addEventListener('abort', managed.dispose, { once: true });
  const actions = createNativeProviderActions(read ?? readNativeProviders(managed), textScope, managed);
  lifetime.addEventListener('abort', actions.clear, { once: true });
  let active = false;
  return accountRoute('/' + OPENCODE_PROVIDERS_PATH, providerAction, async (action, request) => {
    if (!request.headers.get('host')) return accountReply({ error: 'forbidden' }, 403);
    const origin = request.headers.get('origin')!;
    const sameSource = () => !!request.headers.get('host') && request.headers.get('origin') === origin &&
      sameOrigin(request, new URL(request.url));
    const signal = AbortSignal.any([request.signal, lifetime]);
    if (signal.aborted) return accountReply({ error: 'service_unavailable' }, 409);

    // Lightweight OAuth polling/management actions run directly against the managed OpenCode service.
    if (action.action === 'listIntegrations') {
      try { return { integrations: await listOpenCodeIntegrations(managed, signal) }; }
      catch (error) { return serviceUnavailable(error); }
    }
    if (action.action === 'listCredentials') {
      try { return { credentials: await listOpenCodeCredentials(managed, signal) }; }
      catch (error) { return serviceUnavailable(error); }
    }
    if (action.action === 'connectKey') {
      try {
        await connectOpenCodeKey(managed, action, signal);
        onAuthChanged?.();
        return { ok: true };
      } catch (error) { return serviceUnavailable(error); }
    }
    if (action.action === 'oauthStart') {
      try { return await startOpenCodeOAuth(managed, action, signal); }
      catch (error) { return serviceUnavailable(error); }
    }
    if (action.action === 'oauthStatus') {
      try {
        const res = await pollOpenCodeOAuth(managed, action, signal);
        if (res.status === 'complete') onAuthChanged?.();
        return res;
      } catch (error) { return serviceUnavailable(error); }
    }
    if (action.action === 'oauthComplete') {
      try {
        await completeOpenCodeOAuth(managed, action, signal);
        onAuthChanged?.();
        return { ok: true };
      } catch (error) { return serviceUnavailable(error); }
    }
    if (action.action === 'oauthCancel') {
      try {
        await cancelOpenCodeOAuth(managed, action, signal);
        return { ok: true };
      } catch (error) { return serviceUnavailable(error); }
    }
    if (action.action === 'activateCredential') {
      try {
        await activateOpenCodeCredential(managed, action.credentialID, signal);
        onAuthChanged?.();
        return { ok: true };
      } catch (error) { return serviceUnavailable(error); }
    }
    if (action.action === 'removeCredential') {
      try {
        await removeOpenCodeCredential(managed, action.credentialID, signal);
        onAuthChanged?.();
        return { ok: true };
      } catch (error) { return serviceUnavailable(error); }
    }

    if (active) return accountReply({ error: 'service_unavailable' }, 409);
    active = true;
    try {
      if (action.action === 'readUsage') return await actions.usage(signal);
      if (action.action === 'readProviders') {
        const result = await actions.discover(origin, signal);
        signal.throwIfAborted();
        return publicSnapshot(result);
      }
      if (action.action === 'prepareText')
        return actions.prepare(origin, action) ?? accountReply({ error: 'review_required' }, 409);
      const result = await actions.send(origin, action, signal, sameSource);
      if (signal.aborted || ('error' in result && result.error === 'outcome_unknown')) return accountReply({ error: 'outcome_unknown' }, 502);
      return 'error' in result ? accountReply({ error: result.error }, 409) : result;
    } catch (error) {
      return action.action === 'sendText' ? accountReply({ error: 'outcome_unknown' }, 502)
        : serviceUnavailable(error);
    }
    finally { active = false; }
  }, { limit: 16 * 1024, allow: action => action.action === 'prepareText' || action.action === 'sendText' });
}

export function installOpenCodeProviders(ctx: Context, lifetime: AbortSignal, textScope?: () => object | undefined, login?: NativeLogin, onAuthChanged?: () => void) {
  ctx.inject(['connection'], child => {
    try {
      const registry = localAgentFetchRegistry(child);
      if (!registry) throw new Error();
      const scope = new AbortController();
      child.effect(() => () => scope.abort(), 'octopus.openCodeProviders');
      const signal = AbortSignal.any([lifetime, scope.signal]);
      const read = login && login.providerReader(readNativeProviders(login.managed));
      registry.register(openCodeProviderRoute(signal, read, textScope, login?.managed, onAuthChanged));
      if (login) registry.register(openCodeLoginRoute(signal, login));
    } catch { child.logger.warn('Octopus could not mount OpenCode provider viewing.'); }
  });
}
