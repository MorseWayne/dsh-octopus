import { hostPackageSources } from "./reviewed-coverage.js";
import { ACTIVATION_PREFLIGHT_PATH, validPreflightReviewer } from "../../core/activation-preflight.js";
import { assertReviewedReadiness, ReviewedReadinessBlocked } from "./reviewed-readiness.js";
const noStore = { 'cache-control': 'no-store' };
/** The Connection router is responsible for authentication and owner authorization.
 * Never mount this directly on webServer; that would bypass the Connection guard. */
export function activationPreflightRoute(check) {
    return {
        path: `/${ACTIVATION_PREFLIGHT_PATH}`,
        methods: ['GET'],
        requestBody: 'buffered',
        async fetch(request) {
            const query = new URL(request.url).searchParams;
            const provider = query.get('reviewer');
            if (request.signal.aborted || request.method !== 'GET' || query.size !== 1 || provider === null || !validPreflightReviewer(provider)) {
                return Response.json({ code: 'unavailable' }, { status: 400, headers: noStore });
            }
            let code = 'ready';
            try {
                check(provider);
            }
            catch (error) {
                code = error instanceof ReviewedReadinessBlocked ? error.code : 'unavailable';
            }
            return Response.json({ code }, { headers: noStore });
        },
    };
}
function verifiedOwnerConnection(ctx, value) {
    if (!value || typeof value !== 'object')
        return undefined;
    const sources = hostPackageSources(ctx);
    const pkg = '@deepseek-ai/dsh-client-connection';
    for (const req of sources)
        try {
            if (req(`${pkg}/package.json`).version !== '0.2.3-alpha.3')
                continue;
            const { API_PATH, HostConnectionService } = req(pkg);
            // Cordis scopes services with its own Proxy; the observed prototype must
            // still be the approved concrete class with the shipped access boundary.
            if (API_PATH === '/api' && HostConnectionService?.prototype === Object.getPrototypeOf(value)
                && !['fetch', 'createSharedFetchHandler', 'admit'].some(key => Object.hasOwn(value, key)))
                return value;
        }
        catch { /* An absent, unverified or legacy Connection cannot mount this optional route. */ }
    return undefined;
}
export function installActivationPreflight(ctx) {
    ctx.inject(['connection'], child => {
        const connection = verifiedOwnerConnection(child, child.get('connection'));
        connection?.fetch.register(activationPreflightRoute(provider => assertReviewedReadiness(ctx, { reviewer: { provider } })));
    });
}
//# sourceMappingURL=activation-preflight.js.map