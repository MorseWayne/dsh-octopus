import { createHash, randomBytes } from 'node:crypto';
import { OpenCodeFailure } from '../../../core/opencode.ts';
import { exchange, type Service } from './service-http.ts';
import type { ManagedService } from './managed-service.ts';
import { modelLimit, providerLimit, publicSnapshot, publicUsage, type ProviderSnapshot, type ConsoleUsage } from '../../../core/opencode-providers.ts';
import { nativeAnswerLimit, nativeReviewMs, nativeSendMs, nativeTextModel, safeNativeText,
  type NativeTextRequest } from '../../../core/opencode-native-text.ts';
import { loginCatalog, projectProviders, serviceRows, type LoginCatalog } from './service-catalog.ts';
import { nativeTextTargets } from './native-text-targets.ts';

type Targets = ReadonlyMap<string, string>;
const nonce = () => randomBytes(24).toString('hex');
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const viewMs = 5 * 60_000;

async function catalog(service: Service, signal: AbortSignal) {
  const rows = async (name: 'integration' | 'provider' | 'model', limit: number) =>
    serviceRows(await exchange(service, name, signal), service.cwd, limit);
  const integrations = await rows('integration', providerLimit);
  if (!integrations.length) throw new OpenCodeFailure('opencode_service', 'catalog_not_ready');
  const providers = await rows('provider', providerLimit);
  const models = await rows('model', modelLimit);
  const snapshot = projectProviders(integrations, providers, models);
  service.checkOutput(JSON.stringify(snapshot));
  signal.throwIfAborted();
  return { integrations, providers, models, snapshot };
}

async function inspect(service: Service, signal: AbortSignal) {
  const { integrations, providers, models, snapshot } = await catalog(service, signal);
  const targets = nativeTextTargets(service.instance, integrations, providers, models);
  signal.throwIfAborted();
  return { snapshot, targets, integrations, providers, models };
}

/** Dispatch consumes only exact provider/model -> integration relationships. */
export async function readLoginCatalog(caller: AbortSignal, managed: ManagedService): Promise<LoginCatalog> {
  return managed.use(caller, async (service, signal) => {
    const { integrations, providers, models } = await catalog(service, signal);
    return Object.assign(loginCatalog(integrations, providers, models), { version: service.version });
  });
}

export type ProviderReader = (caller: AbortSignal, observe?: (targets: Targets) => void,
  observeLogin?: (models: LoginCatalog) => void) => Promise<ProviderSnapshot>;

export function readNativeProviders(managed: ManagedService): ProviderReader {
  return (caller, observe, observeLogin) => managed.use(caller, async (service, signal) => {
    const { snapshot, targets, integrations, providers, models } = await inspect(service, signal);
    observe?.(targets);
    observeLogin?.(Object.assign(loginCatalog(integrations, providers, models), { version: service.version }));
    return snapshot;
  });
}

function answer(body: unknown, service: Service, integrations: Record<string, unknown>[]) {
  if (!body || typeof body !== 'object' || Object.keys(body).length !== 1 || !('data' in body)) throw new Error();
  const { data } = body;
  if (!data || typeof data !== 'object' || Object.keys(data).length !== 1 || !('text' in data) ||
      !safeNativeText(data.text, nativeAnswerLimit)) throw new Error();
  service.checkOutput(data.text.replace(/[\s\u200b-\u200f\ufeff]/g, ''));
  // Reject literal credential metadata echoed by the peer. Never store the
  // connection rows or use their IDs for choosing an account.
  for (const { connections } of integrations) {
    if (!Array.isArray(connections)) continue;
    for (const c of connections) {
      if (c.type !== 'credential') continue;
      for (const marker of [c.id, c.label]) {
        if (typeof marker === 'string' && marker && (data.text === marker ||
            (marker.length >= 8 && data.text.includes(marker)))) throw new Error();
      }
    }
  }
  return data.text;
}

const fresh = (issued: number, duration: number) => {
  const age = Date.now() - issued;
  return age >= 0 && age < duration;
};

// One owner route lifetime, one catalog and one pending review. No prompt,
// answer, account identifier, connection object or credential is retained.
export function createNativeProviderActions(read: ProviderReader, textScope: () => object | undefined, managed: ManagedService) {
  type Offer = { offer: string; target: string };
  type Scope = { origin: string; issued: number; revision: WeakRef<object> };
  let view: Scope & { offers: Map<string, Offer> } | undefined;
  let review: Scope & { ticket: string; model: string; promptHash: string; target: string } | undefined;
  function currentScope() {
    try {
      const saved = textScope();
      if (saved && typeof saved === 'object') return saved;
    } catch { /* Invalid or absent settings leave discovery read-only. */ }
  }
  function authorized(scope: Scope) {
    const revision = scope.revision.deref();
    return !!revision && currentScope() === revision;
  }
  let viewExpiry: NodeJS.Timeout | undefined;
  let reviewExpiry: NodeJS.Timeout | undefined;
  function clear() {
    clearTimeout(viewExpiry);
    clearTimeout(reviewExpiry);
    view = undefined;
    review = undefined;
  }
  return {
    clear,
    async usage(caller: AbortSignal) {
      const saved = currentScope();
      if (!saved) throw new Error();
      return managed.use(caller, async (service, signal) => {
        if (currentScope() !== saved) throw new OpenCodeFailure('opencode_denied');
        const response = await exchange(service, 'experimental/usage/limits', signal) as {
          location: { directory: string };
          data: { budgets: { limit:number; spent:number }[]; go?: ConsoleUsage['go'] } | null;
        };
        signal.throwIfAborted();
        if (currentScope() !== saved) throw new OpenCodeFailure('opencode_denied');
        if (response.location?.directory !== service.cwd || Object.keys(response.location).length !== 1) throw new Error();
        if (response.data === null) return null;
        const { budgets, go } = response.data;
        if (!Array.isArray(budgets) || budgets.length > 1024) throw new Error();
        const reached = budgets.filter(({ limit, spent }) => {
          if (!Number.isFinite(limit) || !Number.isFinite(spent) || limit < 0 || spent < 0) throw new Error();
          return spent >= limit;
        }).length;
        return publicUsage({ budgets: budgets.length, reached, ...(go !== undefined && { go }) });
      });
    },
    async discover(origin: string, signal: AbortSignal) {
      clear();
      const saved = currentScope();
      let targets: Targets = new Map();
      const result = publicSnapshot(await read(signal, rows => { targets = rows; }));
      signal.throwIfAborted();
      result.textEnabled = !!saved && currentScope() === saved;
      const offers = new Map<string, Offer>();
      for (const source of result.sources) for (const model of source.models) {
        delete model.textOffer;
        const target = targets.get(model.ref);
        if (!target || !result.textEnabled || !model.text || !model.enabled) continue;
        model.textOffer = nonce();
        offers.set(model.ref, { offer: model.textOffer, target });
      }
      if (saved && offers.size) {
        view = { origin, issued: Date.now(), offers, revision: new WeakRef(saved) };
        viewExpiry = setTimeout(() => { view = undefined; }, viewMs).unref();
      }
      return result;
    },
    prepare(origin: string, action: Extract<NativeTextRequest, {action:'prepareText'}>) {
      const row = view?.offers.get(action.model);
      if (!view || view.origin !== origin || !authorized(view) || !fresh(view.issued, viewMs) || !row || row.offer !== action.offer ||
          action.review !== true) return;
      clearTimeout(reviewExpiry);
      reviewExpiry = setTimeout(() => { review = undefined; }, nativeReviewMs).unref();
      review = { origin, revision: view.revision, model: action.model, target: row.target, promptHash: digest(action.prompt),
        ticket: nonce(), issued: Date.now() };
      return { ticket: review.ticket, model: review.model, expiresAt: review.issued + nativeReviewMs };
    },
    async send(origin: string, action: Extract<NativeTextRequest, {action:'sendText'}>, caller: AbortSignal,
      stillSecure: () => boolean) {
      const pending = review;
      if (!pending || origin !== pending.origin || action.ticket !== pending.ticket) return { error: 'review_required' };
      clear(); // Atomic consumption, before any await, including attempts with a changed payload.
      const model = nativeTextModel(action.model);
      if (!model || !authorized(pending) || !fresh(pending.issued, nativeReviewMs) || pending.model !== action.model ||
          pending.promptHash !== digest(action.prompt) || action.confirmSend !== true ||
          action.allowRetries !== true || action.acceptMultipleCharges !== true) return { error: 'review_required' };
      let submitted = false;
      try {
        return await managed.use(caller, async (service, signal) => {
          const { targets, integrations } = await inspect(service, signal);
          if (targets.get(action.model) !== pending.target) throw new OpenCodeFailure('opencode_denied');
          const body = await exchange(service, { model: {providerID:model.provider.id, id:model.id}, prompt: action.prompt, beforeSend() {
            signal.throwIfAborted();
            if (!fresh(pending.issued, nativeReviewMs) || !stillSecure() || !authorized(pending))
              throw new OpenCodeFailure('opencode_denied');
            submitted = true;
          } }, signal);
          signal.throwIfAborted();
          if (!authorized(pending) || !stillSecure()) throw new OpenCodeFailure('opencode_denied');
          return { text: answer(body, service, integrations) };
        }, nativeSendMs);
      } catch {
        return { error: submitted ? 'outcome_unknown' : 'text_unavailable' };
      }
    },
  };
}
