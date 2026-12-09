import type { IncomingMessage, ServerResponse } from 'node:http';
import { type AccountLoginSessionSnapshot, type AccountAuthMethod, type AgyInstallTaskSnapshot, type EnvironmentCheckReport, type ManagedAccountRecord } from '../../../../core/agy-types.ts';
import { type AcpSessionPool } from '../runtime/session-pool.ts';
export interface ReviewModelChoice {
    id: string;
    name: string;
}
export declare const ENTERPRISE_WEB_LOGIN_DISABLED = "\u4F01\u4E1A\u8D26\u53F7\u4E0D\u652F\u6301\u7F51\u9875\u767B\u5F55\uFF0C\u8BF7\u4F7F\u7528\u5BBF\u4E3B\u7EC8\u7AEF\u767B\u5F55\u540E\u5237\u65B0\u9A8C\u8BC1";
interface LoginInput {
    accountId?: string | undefined;
    authMethod?: AccountAuthMethod | undefined;
    label?: string | undefined;
    proxyUrl?: string | undefined;
    gcpProjectId?: string | undefined;
    gcpLocation?: string | undefined;
}
export interface AcpRoutesOptions {
    listReviewModels?: (provider: string) => Promise<ReviewModelChoice[] | null>;
    /** Coalesce bursty SSE status broadcasts within this window (ms). Defaults to 180ms; 0 disables throttling. */
    sseThrottleMs?: number;
    runEnvCheck?: () => Promise<EnvironmentCheckReport>;
    startAgyInstall?: (input: {
        action?: 'install' | 'update';
        proxyUrl?: string | undefined;
    }) => AgyInstallTaskSnapshot;
    addAccount?: (body: Record<string, unknown>) => Promise<ManagedAccountRecord>;
    updateAccount?: (body: Record<string, unknown>) => Promise<unknown>;
    selectAccount?: (accountId: string | null) => Promise<void> | void;
    removeAccount?: (accountId: string, opts?: {
        purgeData?: boolean;
    }) => Promise<void>;
    getPrivateLogin?: (loginId: string) => AccountLoginSessionSnapshot | null;
    prepareManualLogin?: (input: LoginInput) => {
        accountId: string;
        manualCommand: string;
    };
    refreshAuth?: (accountId: string, source?: 'current') => Promise<void>;
    startAccountLogin?: (input: LoginInput) => Promise<AccountLoginSessionSnapshot>;
    submitAccountLoginCode?: (loginId: string, code: string, stepVersion?: number) => Promise<AccountLoginSessionSnapshot>;
    cancelAccountLogin?: (loginId: string) => void;
}
export interface ExactRouteSpec {
    kind: 'exact';
    auth: 'required';
    path: string;
    handler: (req: IncomingMessage, res: ServerResponse, peer?: {
        principal: {
            kind: string;
        };
        signal?: AbortSignal | undefined;
    }) => void | Promise<void>;
}
export interface WebServerLike {
    register(route: ExactRouteSpec): (() => void) | void;
}
/**
 * Registers HTTP control APIs and real-time SSE event stream endpoints:
 * - GET  /plugins/agy-acp/status              (one-shot JSON snapshot)
 * - GET  /plugins/agy-acp/events              (Server-Sent Events push on state changes)
 * - POST /plugins/agy-acp/config              (validate & persist safe runtime overrides)
 * - POST /plugins/agy-acp/config/reset        (clear persisted overrides back to host defaults)
 * - POST /plugins/agy-acp/usage/reset         (clear all usage counters and historical labels)
 * - POST /plugins/agy-acp/models/refresh      (force-refresh ACP model catalog)
 * - POST /plugins/agy-acp/sessions/reset      (close one or all active ACP sessions)
 * - POST /plugins/agy-acp/accounts/quota/refresh
 * - POST /plugins/agy-acp/accounts/egress/check
 * - POST /plugins/agy-acp/accounts/cooldown/clear
 */
export declare function registerAcpRoutes(webServer: WebServerLike, pool: AcpSessionPool, opts?: AcpRoutesOptions): () => void;
export {};
