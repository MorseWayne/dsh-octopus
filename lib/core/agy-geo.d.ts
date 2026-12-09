import type { GeoFenceMode } from './agy-types.ts';
export declare const GEO_FENCE_MODES: readonly ["block", "strict", "warn", "off"];
export declare function enforcesGeoFence(mode: GeoFenceMode): boolean;
/**
 * Regions known to be restricted by Google Generative AI / Antigravity geo-fencing.
 */
export declare const GEO_BLOCKED_COUNTRIES: ReadonlySet<string>;
/**
 * Non-country placeholder codes returned by CDNs/GeoIP providers (e.g. Cloudflare XX = unknown, T1 = Tor).
 */
export declare const GEO_PLACEHOLDER_COUNTRIES: ReadonlySet<string>;
export declare function isGeoFenceMode(value: unknown): value is GeoFenceMode;
export declare function normalizeGeoCountryCode(code: string | null | undefined): {
    kind: 'valid';
    country: string;
} | {
    kind: 'placeholder';
    raw: string;
} | {
    kind: 'invalid';
};
export declare function isUnsupportedGeoCountry(code: string | null | undefined): boolean;
export declare function isGeoUnsupportedError(error: unknown): boolean;
/**
 * Masks the host portion of an IPv4 or IPv6 address so screenshots/UI never leak full public IPs.
 * Browser-safe pure implementation (no `node:*` imports).
 */
export declare function maskIpAddress(ip: string | null | undefined): string;
