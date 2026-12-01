import { type ActivationPreflightCode } from '../core/activation-preflight.ts';
export declare function activationPreflightUrl(baseURI: string, pageOrigin: string, provider: string): URL | undefined;
export declare function readActivationPreflight(provider: string, signal: AbortSignal, environment?: {
    baseURI: string;
    pageOrigin: string;
    fetch: typeof globalThis.fetch;
}): Promise<ActivationPreflightCode | undefined>;
