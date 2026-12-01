/** Plugin-owned read-only route on the host's existing, owner-only /api channel.
 * The browser resolves the same path relative to the document base, like first-party RPC. */
export declare const ACTIVATION_PREFLIGHT_PATH = "api/dsh-team-router/activation-preflight";
export type ActivationPreflightBlock = 'default-unverified' | 'reviewer-unregistered' | 'adapter-unverified' | 'roots-not-idle' | 'root-route-unverified' | 'root-runtime-unverified';
export type ActivationPreflightCode = 'ready' | 'unavailable' | ActivationPreflightBlock;
export declare function validPreflightReviewer(provider: string): boolean;
export declare function activationPreflightCode(value: unknown): ActivationPreflightCode | undefined;
