/** Plugin-owned read-only route on the host's existing, owner-only /api channel.
 * The browser resolves the same path relative to the document base, like first-party RPC. */
export const ACTIVATION_PREFLIGHT_PATH = 'api/dsh-team-router/activation-preflight';
export function validPreflightReviewer(provider) {
    // DSH provider IDs are strings, not a hard-coded provider vocabulary. Keep the
    // exact ID and bound the optional wire lookup; reject controls and empty IDs.
    return provider.length <= 256 && provider.trim().length > 0 && !/[\p{Cc}\p{Cf}]/u.test(provider);
}
export function activationPreflightCode(value) {
    if (value === null || typeof value !== 'object' || !('code' in value))
        return undefined;
    switch (value.code) {
        case 'ready':
        case 'unavailable':
        case 'default-unverified':
        case 'reviewer-unregistered':
        case 'adapter-unverified':
        case 'roots-not-idle':
        case 'root-route-unverified':
        case 'root-runtime-unverified': return value.code;
        default: return undefined;
    }
}
//# sourceMappingURL=activation-preflight.js.map