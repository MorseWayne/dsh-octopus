import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { request, type IncomingMessage } from 'node:http';
import { connect } from 'node:net';
import { isOpenCodeStateDirectoryError, OpenCodeFailure } from '../../../core/opencode.ts';
import { modelLimit, providerLimit, publicSnapshot, publicUsage, type ProviderSnapshot, type ConsoleUsage } from '../../../core/opencode-providers.ts';
import { nativeAnswerLimit, nativeReviewMs, nativeSendMs, nativeTextModel, safeNativeText,
  type NativeTextRequest } from '../../../core/opencode-native-text.ts';
import { lockService } from './service-peer.ts';
import { loginCatalog, projectProviders, serviceRows, type LoginCatalog } from './service-catalog.ts';
import { nativeTextTargets } from './native-text-targets.ts';
import { loginHeader, loginHistory, type LoginHistory, type LoginResult } from './login-history.ts';

const limits = { info: 64 * 1024, integration: 1024 * 1024, provider: 2 * 1024 * 1024, model: 16 * 1024 * 1024,
  'experimental/usage/limits': 512 * 1024 };
type Service = Awaited<ReturnType<typeof lockService>>;
type Send = { model: {providerID: string; id: string}; prompt: string; beforeSend(): void };
type Targets = ReadonlyMap<string, string>;
const nonce = () => randomBytes(24).toString('hex');
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const viewMs = 5 * 60_000;

type SessionRead = { thread: string; part: 'info' | 'messages' | 'inbox' | 'instructions'; cursor?: string };
const MAX_HISTORY_PAGES = 10;
const SAFE_CURSOR_RE = /^[a-zA-Z0-9_.:-]{1,256}$/;
function sessionPath({ thread, part, cursor }: SessionRead) {
  if (!/^[a-zA-Z0-9_-]{1,160}$/.test(thread)) throw new Error();
  const path = '/session/' + thread;
  if (part === 'instructions') return '/api/experimental' + path + '/instructions/entries';
  if (part === 'messages') {
    if (cursor !== undefined) {
      if (!SAFE_CURSOR_RE.test(cursor)) throw new Error();
      return '/api' + path + '/message?limit=200&order=asc&cursor=' + encodeURIComponent(cursor);
    }
    return '/api' + path + '/message?limit=200&order=asc';
  }
  return '/api' + path + (part === 'inbox' ? '/inbox' : '');
}

// One direct, verified socket per request. No pooling, proxy resolution,
// redirects, fallback dial or automatic resend after an ambiguous failure.
async function exchange(service: Service, resource: keyof typeof limits | Send | SessionRead, signal: AbortSignal) {
  signal.throwIfAborted();
  const host = '127.0.0.1';
  const socket = connect({ host, port: service.port, family: 4, signal });
  socket.on('error', () => socket.destroy());
  try {
    await once(socket, 'connect', { signal });
    const authorization = await service.authorize(socket);
    signal.throwIfAborted();
    if (socket.destroyed || !socket.writable) throw new Error();
    const send = typeof resource !== 'string' && 'prompt' in resource;
    const limit = send ? 192 * 1024 : typeof resource === 'string' ? limits[resource]
      : resource.part === 'messages' ? 8 * 1024 * 1024 : limits.info;
    const path = send ? '/api/experimental/generate/text' : typeof resource === 'string' ? '/api/' + resource : sessionPath(resource);
    const payload = send ? JSON.stringify({ model: resource.model, prompt: resource.prompt }) : undefined;
    if (send) {
      service.checkOutput(resource.prompt.replace(/[\s\u200b-\u200f\ufeff]/g, ''));
      resource.beforeSend();
    }
    const req = request({ host, port: service.port, method: send ? 'POST' : 'GET', path, signal,
      maxHeaderSize: 8192, createConnection: () => socket });
    req.on('error', () => socket.destroy());
    req.setHeader('Authorization', authorization);
    req.setHeader('Accept', 'application/json');
    req.setHeader('Connection', 'close');
    if (payload) {
      req.setHeader('Content-Type', 'application/json');
      req.setHeader('Content-Length', Buffer.byteLength(payload));
    }
    const response = once(req, 'response', { signal });
    req.end(payload);
    const [res] = await response as [IncomingMessage];
    if (res.statusCode !== 200 || !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(res.headers['content-type'] ?? '') ||
        res.headers['content-encoding'] || Number(res.headers['content-length']) > limit) throw new Error();
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of res) {
      signal.throwIfAborted();
      bytes += chunk.length;
      if (bytes > limit) throw new Error();
      chunks.push(chunk);
    }
    if (!res.complete) throw new Error();
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))) as unknown;
  } finally { socket.destroy(); }
}

async function catalog(service: Service, signal: AbortSignal) {
  const info = await exchange(service, 'info', signal) as { version?: unknown; pid?: unknown };
  if (info?.version !== service.version || info.pid !== service.pid) throw new Error();
  const rows = async (name: 'integration' | 'provider' | 'model', limit: number) =>
    serviceRows(await exchange(service, name, signal), service.home, limit);
  const integrations = await rows('integration', providerLimit);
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

// Only the host's fixed directory diagnostic can cross the service boundary.
function serviceFailure(error: unknown) {
  return isOpenCodeStateDirectoryError(error) ? new OpenCodeFailure(error.code, error.stateReason)
    : new Error('OpenCode service unavailable');
}

/** Dispatch consumes only exact provider/model -> integration relationships.
 * The service never receives a project, a prompt or a credential query. */
export async function readLoginCatalog(caller: AbortSignal): Promise<LoginCatalog> {
  const signal = AbortSignal.any([caller, AbortSignal.timeout(12_000)]);
  try {
    const service = await lockService(signal);
    try {
      const { integrations, providers, models } = await catalog(service, signal);
      return Object.assign(loginCatalog(integrations, providers, models), { version: service.version });
    } finally { await service.close(); }
  } catch (error) { throw serviceFailure(error); }
}

// Only a thread created by the pinned ACP process may reach this
// reader. Never list sessions, fetch a different thread or return native rows.
export async function readLoginHistory(caller: AbortSignal, thread: string, mode: string, model: string,
  previous?: LoginHistory, result?: LoginResult, effort?: string) {
  const signal = AbortSignal.any([caller, AbortSignal.timeout(12_000)]);
  const service = await lockService(signal);
  try {
    const info = await exchange(service, 'info', signal) as { version?: unknown; pid?: unknown };
    if (info?.version !== service.version || info.pid !== service.pid) throw new Error();
    const get = (part: SessionRead['part'], cursor?: string) => exchange(service, { thread, part, ...(cursor !== undefined ? { cursor } : {}) }, signal);
    const identity = loginHeader(thread, mode, model, await get('info'), effort);
    const [firstPage, inbox, instructions] = await Promise.all([get('messages'), get('inbox'), get('instructions')]);
    let messagesPage: unknown = firstPage;
    if (firstPage && typeof firstPage === 'object' && !Array.isArray(firstPage) &&
        Array.isArray((firstPage as { data?: unknown }).data) && (firstPage as { data: unknown[] }).data.length === 200) {
      const combined = [...(firstPage as { data: unknown[] }).data];
      const seenCursors = new Set<string>();
      let current = firstPage as Record<string, unknown>;
      for (let pageIndex = 1; pageIndex < MAX_HISTORY_PAGES; pageIndex++) {
        const nextCursor = typeof current.nextCursor === 'string'
          ? current.nextCursor
          : typeof current.next_cursor === 'string'
            ? current.next_cursor
            : typeof current.cursor === 'string'
              ? current.cursor
              : undefined;
        if (!nextCursor || !SAFE_CURSOR_RE.test(nextCursor) || seenCursors.has(nextCursor)) break;
        seenCursors.add(nextCursor);
        const nextPage = await get('messages', nextCursor);
        if (!nextPage || typeof nextPage !== 'object' || Array.isArray(nextPage) ||
            !Array.isArray((nextPage as { data?: unknown }).data)) break;
        const rows = (nextPage as { data: unknown[] }).data;
        combined.push(...rows);
        current = nextPage as Record<string, unknown>;
        if (rows.length < 200) {
          messagesPage = { data: combined };
          break;
        }
      }
      if (messagesPage === firstPage) {
        // Still truncated after page limit or missing cursor — preserve fail-closed shape.
        messagesPage = { data: combined, truncated: true };
      }
    }
    signal.throwIfAborted();
    return loginHistory(identity, mode, model, messagesPage, inbox, instructions, previous, result, effort);
  } finally { await service.close(); }
}

export async function readNativeProviders(caller: AbortSignal, observe?: (targets: Targets) => void,
  observeLogin?: (models: LoginCatalog) => void): Promise<ProviderSnapshot> {
  const signal = AbortSignal.any([caller, AbortSignal.timeout(12_000)]);
  try {
    const service = await lockService(signal);
    try {
      const { snapshot, targets, integrations, providers, models } = await inspect(service, signal);
      observe?.(targets);
      observeLogin?.(Object.assign(loginCatalog(integrations, providers, models), { version: service.version }));
      return snapshot;
    } finally { await service.close(); }
  } catch (error) { throw serviceFailure(error); }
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
export function createNativeProviderActions(read: typeof readNativeProviders, textScope: () => object | undefined) {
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
      const signal = AbortSignal.any([caller, AbortSignal.timeout(12_000)]);
      const service = await lockService(signal);
      try {
        const info = await exchange(service, 'info', signal) as { version?: unknown; pid?: unknown };
        if (info?.version !== service.version || info.pid !== service.pid || currentScope() !== saved) throw new Error();
        const response = await exchange(service, 'experimental/usage/limits', signal) as {
          location: { directory: string };
          data: { budgets: { limit:number; spent:number }[]; go?: ConsoleUsage['go'] } | null;
        };
        signal.throwIfAborted();
        if (currentScope() !== saved || response.location?.directory !== service.home ||
            Object.keys(response.location).length !== 1) throw new Error();
        if (response.data === null) return null;
        const { budgets, go } = response.data;
        if (!Array.isArray(budgets) || budgets.length > 1024) throw new Error();
        const reached = budgets.filter(({ limit, spent }) => {
          if (!Number.isFinite(limit) || !Number.isFinite(spent) || limit < 0 || spent < 0) throw new Error();
          return spent >= limit;
        }).length;
        return publicUsage({ budgets: budgets.length, reached, ...(go !== undefined && { go }) });
      } finally { await service.close(); }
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
      const signal = AbortSignal.any([caller, AbortSignal.timeout(nativeSendMs)]);
      try {
        const service = await lockService(signal);
        try {
          const { targets, integrations } = await inspect(service, signal);
          if (targets.get(action.model) !== pending.target) throw new Error();
          const body = await exchange(service, { model: {providerID:model.provider.id, id:model.id}, prompt: action.prompt, beforeSend() {
            signal.throwIfAborted();
            if (!fresh(pending.issued, nativeReviewMs) || !stillSecure() || !authorized(pending)) throw new Error();
            submitted = true;
          } }, signal);
          signal.throwIfAborted();
          if (!authorized(pending) || !stillSecure()) throw new Error();
          return { text: answer(body, service, integrations) };
        } finally { await service.close(); }
      } catch {
        return { error: submitted ? 'outcome_unknown' : 'text_unavailable' };
      }
    },
  };
}
