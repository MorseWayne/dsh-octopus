export function sameOrigin(request: Request, url: URL) {
  const site = request.headers.get('sec-fetch-site');
  const origin = request.headers.get('origin');
  if ((site !== null && site !== 'same-origin') || !origin || !/^https?:\/\//.test(origin)) return false;
  try {
    const source = new URL(origin);
    const host = request.headers.get('host');
    // Connection's HTTP bridge uses a synthetic URL after Host/Origin admission.
    if (source.origin !== origin || (host !== null && source.host !== host.toLowerCase())) return false;
    return url.origin === 'http://dsh.internal' ? !!host : url.origin === origin;
  } catch { return false; }
}

async function readAction(request: Request, limit: number) {
  const size = request.headers.get('content-length');
  if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(request.headers.get('content-type') ?? '') ||
      (size !== null && (size.length > String(limit).length || !/^\d+$/.test(size) || Number(size) > limit))) throw new Error();
  // Connection caps buffered requests before dispatch. Apply the smaller action limit too.
  const bytes = await request.bytes();
  if (bytes.byteLength > limit || (size !== null && bytes.byteLength !== Number(size))) throw new Error();
  return { body: JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(bytes)) as unknown, size: bytes.byteLength };
}

export function accountReply(body: unknown, status = 200) {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });
}

// Connection authenticates the owner before dispatching an exact route.
// Never serialize parser errors, service exceptions or the original request.
export function accountRoute<T>(path: string, schema: { parse(value: unknown): T },
  handle: (action: T, request: Request) => Promise<unknown>,
  largeAction?: { limit: number; allow(action: T): boolean }) {
  return {
    path, methods: ['POST'] as const, auth: 'required' as const, requestBody: 'buffered' as const,
    async fetch(request: Request) {
      const url = new URL(request.url);
      if (request.method !== 'POST' || url.href !== url.origin + path || !sameOrigin(request, url))
        return accountReply({ error: 'forbidden' }, 403);
      let action: T;
      try {
        request.signal.throwIfAborted();
        const { body, size } = await readAction(request, largeAction?.limit ?? 1024);
        request.signal.throwIfAborted();
        action = schema.parse(body);
        if (size > 1024 && !largeAction?.allow(action)) throw new Error();
      } catch { return accountReply({ error: 'invalid_request' }, 400); }
      try {
        const result = await handle(action, request);
        return result instanceof Response ? result : accountReply(result);
      } catch { return accountReply({ error: 'account_unavailable' }, 409); }
    },
  };
}
