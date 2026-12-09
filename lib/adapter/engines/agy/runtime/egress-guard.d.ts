import tls from 'node:tls';
import type { AccountEgressSnapshot, GeoFenceMode } from '../../../../core/agy-types.ts';
export declare const DEFAULT_EGRESS_SUPPORTED_TTL_MS = 300000;
export declare const DEFAULT_EGRESS_UNSUPPORTED_TTL_MS = 60000;
export declare const DEFAULT_EGRESS_ERROR_TTL_MS = 30000;
export declare const DEFAULT_EGRESS_PROBE_TIMEOUT_MS = 4000;
export declare const DEFAULT_EGRESS_MAX_RESPONSE_BYTES: number;
export declare const DEFAULT_EGRESS_REPROBE_INTERVAL_MS = 10000;
export interface EgressProbeHttpResponse {
    statusCode: number;
    headers: Record<string, string>;
    body: string;
}
export type EgressProbeEvaluation = {
    kind: 'supported';
    country?: string | null;
    ip?: string | null;
    reason?: string;
} | {
    kind: 'unsupported';
    country?: string | null;
    ip?: string | null;
    reason?: string;
} | {
    kind: 'unknown';
    ip?: string | null;
    reason: string;
} | {
    kind: 'retry';
    reason: string;
};
export interface EgressProbeEndpoint {
    id: string;
    url: string;
    method?: 'GET' | 'HEAD' | 'POST' | undefined;
    headers?: Record<string, string> | undefined;
    body?: string | undefined;
    parse?: (body: string) => {
        rawCountry: string | null;
        ip: string | null;
    };
    evaluate?: (res: EgressProbeHttpResponse) => EgressProbeEvaluation;
    /** Optional follow-up check executed only when this probe returns `supported`. */
    confirm?: Omit<EgressProbeEndpoint, 'confirm'>;
}
/**
 * Evaluates a strictly anonymous (zero-cookie, zero-token) `HEAD https://aistudio.google.com/`
 * pre-flight response. Google's edge GeoIP redirects supported regions to `/welcome` (or `/app`)
 * and unsupported regions to `/available-regions` (or returns 451 / geo error).
 */
export declare function evaluateGoogleAiStudioProbe(res: EgressProbeHttpResponse): EgressProbeEvaluation;
/**
 * Evaluates a strictly anonymous (zero-Authorization) `POST https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist`
 * connectivity & edge geo probe.
 * - In `confirm` mode (paired with AI Studio): 401/403/200 confirms the actual `*.googleapis.com` proxy route is reachable.
 * - In `standalone` fallback mode: 400 geo block => `unsupported`, 401/403 => `unknown` (reachable, auth checked before geo).
 */
export declare function evaluateGoogleCloudCodeProbe(res: EgressProbeHttpResponse, mode?: 'confirm' | 'standalone'): EgressProbeEvaluation;
export declare function parseCloudflareTrace(body: string): {
    rawCountry: string | null;
    ip: string | null;
};
export declare function parseIpSbGeoIp(body: string): {
    rawCountry: string | null;
    ip: string | null;
};
/**
 * Pure anonymous (zero-credential) Google egress probes.
 * Probing Google domains directly ensures domain-based split-tunnel proxies (e.g. Clash Verge)
 * route the check through the exact same Google policy group as `agy`, without touching third-party IP services.
 */
export declare const DEFAULT_EGRESS_PROBES: readonly EgressProbeEndpoint[];
export declare function formatEgressBlockedMessage(accountLabel: string, snapshot: AccountEgressSnapshot): string;
export declare class EgressBlockedError extends Error {
    readonly status = 451;
    readonly accountId: string;
    readonly snapshot: AccountEgressSnapshot;
    constructor(accountId: string, accountLabel: string, snapshot: AccountEgressSnapshot);
}
export type ResolvedProxyRoute = {
    kind: 'direct';
    proxyMode: 'direct';
} | {
    kind: 'http';
    proxyMode: 'proxy';
    proxyUrl: URL;
} | {
    kind: 'socks5';
    proxyMode: 'proxy';
    proxyUrl: URL;
} | {
    kind: 'invalid';
    proxyMode: 'proxy';
    reason: string;
};
/**
 * Matches `NO_PROXY` / `no_proxy` rules aligned with Go `golang.org/x/net/http/httpproxy`.
 */
export declare function shouldBypassProxy(targetUrl: URL, noProxy: string | undefined): boolean;
/**
 * Resolves effective proxy route for `targetUrl` using Go `net/http.ProxyFromEnvironment` precedence:
 * `NO_PROXY` -> `HTTPS_PROXY` -> `https_proxy` -> `ALL_PROXY` -> `all_proxy` -> `HTTP_PROXY` -> `http_proxy`.
 * Never embeds raw proxy credentials in error strings.
 */
export declare function resolveProxyForUrl(targetUrl: URL, env?: NodeJS.ProcessEnv | undefined): ResolvedProxyRoute;
/**
 * Executes a zero-dependency HTTP(S) request honoring the account's `NO_PROXY` / `HTTPS_PROXY` /
 * `ALL_PROXY` / `HTTP_PROXY` environment (including HTTP CONNECT Basic Auth and SOCKS5H remote DNS).
 */
export declare function fetchViaEnvProxy(opts: {
    url: string;
    method?: 'GET' | 'POST' | undefined;
    headers?: Record<string, string> | undefined;
    body?: string | undefined;
    env?: NodeJS.ProcessEnv | undefined;
    timeoutMs?: number;
    maxBytes?: number;
    signal?: AbortSignal | undefined;
}): Promise<{
    statusCode: number;
    body: string;
}>;
export interface EgressGuardOptions {
    probes?: readonly EgressProbeEndpoint[];
    /** Optional custom probe override for deterministic unit tests without network sockets. */
    probeFn?: (accountId: string, env: NodeJS.ProcessEnv | undefined, signal: AbortSignal) => Promise<Omit<AccountEgressSnapshot, 'checkedAt' | 'expiresAt'>>;
    probeTimeoutMs?: number;
    maxResponseBytes?: number;
    supportedTtlMs?: number;
    unsupportedTtlMs?: number;
    errorTtlMs?: number;
    reprobeMinIntervalMs?: number;
    now?: () => number;
    tlsOptions?: tls.ConnectionOptions;
    log?: ((msg: string) => void) | undefined;
}
/**
 * Proxy-consistent egress geo-location probe & local circuit breaker.
 *
 * Ensures that pre-flight probes follow the exact same `HTTPS_PROXY` / `ALL_PROXY` / `HTTP_PROXY` / `NO_PROXY`
 * and HTTP CONNECT / SOCKS5(h) / direct TUN routing semantics as the Go `agy` binary.
 */
export declare class EgressGuard {
    private readonly probes;
    private readonly probeTimeoutMs;
    private readonly maxResponseBytes;
    private readonly supportedTtlMs;
    private readonly unsupportedTtlMs;
    private readonly errorTtlMs;
    private readonly reprobeMinIntervalMs;
    private readonly now;
    private readonly cache;
    private readonly latestByAccount;
    private readonly inFlight;
    private readonly lastBgReprobeAt;
    private readonly lifetime;
    private readonly opts;
    constructor(opts?: EgressGuardOptions);
    getSnapshot(accountId: string, env?: NodeJS.ProcessEnv): AccountEgressSnapshot | undefined;
    check(accountId: string, env?: NodeJS.ProcessEnv, options?: {
        force?: boolean;
        signal?: AbortSignal | undefined;
    }): Promise<AccountEgressSnapshot>;
    assertAllowed(params: {
        accountId: string;
        accountLabel?: string;
        env?: NodeJS.ProcessEnv | undefined;
        mode: GeoFenceMode;
        signal?: AbortSignal | undefined;
    }): Promise<AccountEgressSnapshot | null>;
    /**
     * Immediately invalidates any cached `supported` state upon upstream Google 400 location rejection,
     * installs a 60s `runtime-400` protective block, and triggers a rate-limited background re-probe.
     */
    recordGeoRejection(accountId: string, env?: NodeJS.ProcessEnv, onBackgroundUpdate?: (snapshot: AccountEgressSnapshot) => void): AccountEgressSnapshot;
    dispose(): void;
    private ttlForStatus;
    private storeSnapshot;
    private executeProbe;
    private runSingleEndpoint;
    private probeRaw;
}
