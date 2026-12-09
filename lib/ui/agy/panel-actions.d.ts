import type { AgyInstallTaskSnapshot, EnvironmentCheckReport, GcpLocationOption, ManagedAccountRecord, ModelAccountRoutingConfig, StatusSnapshot } from '../../core/agy-types.ts';
import type { LoginSessionSnapshot } from './enterprise-login-state.ts';
export interface PostJsonResult<TExtra = Record<string, unknown>> {
    ok: boolean;
    httpStatus?: number;
    status?: StatusSnapshot | undefined;
    error?: string | undefined;
    data?: TExtra;
}
export declare function postJson<TExtra = Record<string, unknown>>(url: string, body: Record<string, unknown>, request?: typeof fetch): Promise<PostJsonResult<TExtra>>;
export declare function resetAccountUsage(request?: typeof fetch): Promise<{
    ok: boolean;
    status?: StatusSnapshot | undefined;
    error?: string | undefined;
}>;
export declare function saveModelAccountRouting(routing: ModelAccountRoutingConfig, request?: typeof fetch): Promise<{
    ok: boolean;
    status?: StatusSnapshot | undefined;
    error?: string | undefined;
}>;
export interface ReviewModelOption {
    id: string;
    name: string;
}
export interface FetchReviewModelsResult {
    ok: boolean;
    models: ReviewModelOption[];
    error?: string | undefined;
}
export declare function fetchReviewModels(provider: string, request?: typeof fetch): Promise<FetchReviewModelsResult>;
export type SessionResetTarget = {
    kind: 'one';
    sessionKey: string;
} | {
    kind: 'all';
};
/** The legacy empty-body wire command is reserved for the explicit all-sessions confirmation. */
export declare function resetSessions(target: SessionResetTarget, request?: typeof fetch): Promise<{
    message: string;
    status?: StatusSnapshot | undefined;
}>;
export declare function runEnvironmentCheck(request?: typeof fetch): Promise<{
    ok: boolean;
    report?: EnvironmentCheckReport | undefined;
    status?: StatusSnapshot | undefined;
    error?: string | undefined;
}>;
export declare function startAgyInstall(input: {
    action?: 'install' | 'update';
    proxyUrl?: string | undefined;
}, request?: typeof fetch): Promise<{
    ok: boolean;
    task?: AgyInstallTaskSnapshot | undefined;
    status?: StatusSnapshot | undefined;
    error?: string | undefined;
}>;
export declare function addManagedAccount(input: {
    id?: string;
    label: string;
    proxyUrl?: string | undefined;
    enabled?: boolean;
}, request?: typeof fetch): Promise<{
    ok: boolean;
    account?: ManagedAccountRecord | undefined;
    status?: StatusSnapshot | undefined;
    error?: string | undefined;
}>;
export declare function updateManagedAccount(input: {
    accountId: string;
    label?: string | undefined;
    proxyUrl?: string | undefined;
    enabled?: boolean;
}, request?: typeof fetch): Promise<{
    ok: boolean;
    status?: StatusSnapshot | undefined;
    error?: string | undefined;
}>;
export declare function removeManagedAccount(accountId: string, purgeData?: boolean, request?: typeof fetch): Promise<{
    ok: boolean;
    status?: StatusSnapshot | undefined;
    error?: string | undefined;
}>;
export declare function selectActiveAccount(accountId: string | null, request?: typeof fetch): Promise<{
    ok: boolean;
    status?: StatusSnapshot | undefined;
    error?: string | undefined;
}>;
export declare function startPersonalAccountLogin(input?: {
    accountId?: string | undefined;
    proxyUrl?: string | undefined;
}, request?: typeof fetch): Promise<{
    ok: boolean;
    httpStatus?: number;
    login?: LoginSessionSnapshot | undefined;
    status?: StatusSnapshot | undefined;
    error?: string | undefined;
}>;
export declare function fetchAccountLoginState(loginId: string, request?: typeof fetch): Promise<{
    ok: boolean;
    httpStatus?: number;
    notFound?: boolean;
    login?: LoginSessionSnapshot | undefined;
    status?: StatusSnapshot | undefined;
    error?: string | undefined;
}>;
export declare function submitAccountLoginCode(loginId: string, code: string, request?: typeof fetch): Promise<{
    ok: boolean;
    httpStatus?: number;
    login?: LoginSessionSnapshot | undefined;
    status?: StatusSnapshot | undefined;
    error?: string | undefined;
}>;
export interface PrepareManualEnterpriseLoginInput {
    accountId?: string | undefined;
    label?: string | undefined;
    proxyUrl?: string | undefined;
    gcpProjectId?: string | undefined;
    gcpLocation?: GcpLocationOption | undefined;
}
export declare function prepareManualEnterpriseLogin(input?: PrepareManualEnterpriseLoginInput, request?: typeof fetch): Promise<{
    ok: boolean;
    httpStatus?: number;
    accountId?: string | undefined;
    manualCommand?: string | undefined;
    status?: StatusSnapshot | undefined;
    error?: string | undefined;
}>;
export declare function refreshAccountAuth(accountId: string, source?: 'current', request?: typeof fetch): Promise<{
    ok: boolean;
    httpStatus?: number;
    status?: StatusSnapshot | undefined;
    error?: string | undefined;
}>;
export declare function cancelAccountLogin(loginId: string, request?: typeof fetch): Promise<{
    ok: boolean;
    httpStatus?: number;
    status?: StatusSnapshot | undefined;
    error?: string | undefined;
}>;
export declare function copyToClipboard(text: string): Promise<boolean>;
