function sameOrigin(request: Request, url: URL) {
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

async function readAction(request: Request): Promise<unknown> {
  const size = request.headers.get('content-length');
  if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(request.headers.get('content-type') ?? '') ||
      (size !== null && (!/^\d{1,4}$/.test(size) || Number(size) > 1024))) throw new Error();
  // Connection caps buffered requests before dispatch. Apply the smaller action limit too.
  const bytes = await request.bytes();
  if (bytes.byteLength > 1024 || (size !== null && bytes.byteLength !== Number(size))) throw new Error();
  return JSON.parse(new TextDecoder('utf8', { fatal: true }).decode(bytes));
}

export function accountReply(body: unknown, status = 200) {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });
}

// Connection authenticates the owner before dispatching an exact route.
// Never serialize parser errors, service exceptions or the original request.
export function accountRoute<T>(path: string, schema: { parse(value: unknown): T },
  handle: (action: T, request: Request) => Promise<unknown>) {
  return {
    path, methods: ['POST'] as const, auth: 'required' as const, requestBody: 'buffered' as const,
    async fetch(request: Request) {
      const url = new URL(request.url);
      if (request.method !== 'POST' || url.href !== url.origin + path || !sameOrigin(request, url))
        return accountReply({ error: 'forbidden' }, 403);
      let action: T;
      try {
        request.signal.throwIfAborted();
        const body = await readAction(request);
        request.signal.throwIfAborted();
        action = schema.parse(body);
      } catch { return accountReply({ error: 'invalid_request' }, 400); }
      try {
        const result = await handle(action, request);
        return result instanceof Response ? result : accountReply(result);
      } catch { return accountReply({ error: 'account_unavailable' }, 409); }
    },
  };
}
