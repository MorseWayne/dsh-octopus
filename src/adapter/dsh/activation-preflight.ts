import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import { ACTIVATION_PREFLIGHT_PATH, validPreflightReviewer, type ActivationPreflightCode } from '../../core/activation-preflight.ts';
import { assertReviewedReadiness, ReviewedReadinessBlocked } from './reviewed-readiness.ts';

const noStore = { 'cache-control': 'no-store' };
type ReviewerCheck = (provider: string) => void;

/** The Connection router is responsible for authentication and owner authorization.
 * Never mount this directly on webServer; that would bypass the Connection guard. */
export function activationPreflightRoute(check: ReviewerCheck) {
  return {
    path: `/${ACTIVATION_PREFLIGHT_PATH}`,
    methods: ['GET'] as const,
    requestBody: 'buffered' as const,
    async fetch(request: Request): Promise<Response> {
      const query = new URL(request.url).searchParams;
      const provider = query.get('reviewer');
      if (request.signal.aborted || request.method !== 'GET' || query.size !== 1 || provider === null || !validPreflightReviewer(provider)) {
        return Response.json({ code: 'unavailable' }, { status: 400, headers: noStore });
      }
      let code: ActivationPreflightCode = 'ready';
      try { check(provider); }
      catch (error) { code = error instanceof ReviewedReadinessBlocked ? error.code : 'unavailable'; }
      return Response.json({ code }, { headers: noStore });
    },
  };
}

type ExactOwnerConnection = { fetch: { register(route: ReturnType<typeof activationPreflightRoute>): () => Promise<void> } };

function verifiedOwnerConnection(value: unknown): ExactOwnerConnection | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const local = createRequire(import.meta.url);
  const sources = [local, ...(process.env.DSH_INSTALL_DIR ? [createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'))] : [])];
  const pkg = '@deepseek-ai/dsh-client-connection';
  for (const req of sources) try {
    if (req(`${pkg}/package.json`).version !== '0.2.2-rc.5') continue;
    const { API_PATH, HostConnectionService } = req(pkg);
    // Cordis scopes services with its own Proxy; the observed prototype must
    // still be the approved concrete class with the shipped access boundary.
    if (API_PATH === '/api' && HostConnectionService?.prototype === Object.getPrototypeOf(value)
        && !['fetch', 'createSharedFetchHandler', 'admit'].some(key => Object.hasOwn(value, key))) return value as ExactOwnerConnection;
  } catch { /* An absent, unverified or legacy Connection cannot mount this optional route. */ }
  return undefined;
}

export function installActivationPreflight(ctx: Context): void {
  ctx.inject(['connection'], child => {
    const connection = verifiedOwnerConnection(child.get('connection'));
    connection?.fetch.register(activationPreflightRoute(provider => assertReviewedReadiness(ctx, { reviewer: { provider } })));
  });
}
