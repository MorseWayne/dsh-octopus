import { ACTIVATION_PREFLIGHT_PATH, activationPreflightCode, validPreflightReviewer, type ActivationPreflightCode } from '../core/activation-preflight.ts';

export function activationPreflightUrl(baseURI: string, pageOrigin: string, provider: string): URL | undefined {
  if (!validPreflightReviewer(provider)) return undefined;
  try {
    // rc.5's browser RPC also builds a document-relative `api/...` URL.
    const url = new URL(ACTIVATION_PREFLIGHT_PATH, baseURI);
    if (!['http:', 'https:'].includes(url.protocol) || url.origin !== pageOrigin || url.username || url.password) return undefined;
    url.searchParams.set('reviewer', provider);
    return url;
  } catch { return undefined; }
}

export async function readActivationPreflight(provider: string, signal: AbortSignal, environment?: {
  baseURI: string; pageOrigin: string; fetch: typeof globalThis.fetch;
}): Promise<ActivationPreflightCode | undefined> {
  const source = environment ?? (typeof document !== 'undefined' && typeof location !== 'undefined'
    ? { baseURI: document.baseURI, pageOrigin: location.origin, fetch: globalThis.fetch.bind(globalThis) } : undefined);
  if (!source || signal.aborted) return undefined;
  const url = activationPreflightUrl(source.baseURI, source.pageOrigin, provider);
  if (!url) return undefined;
  try {
    const response = await source.fetch(url, { method: 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer', signal });
    // Non-owner, expired browser authentication, older Host and unavailable
    // transport all retain the existing UI flow; no fallback route or retry.
    if (!response.ok || response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') return undefined;
    const value: unknown = await response.json();
    return signal.aborted ? undefined : activationPreflightCode(value);
  } catch { return undefined; }
}
