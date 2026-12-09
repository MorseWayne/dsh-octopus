import type { GcpLocationOption } from './agy-types.ts';
/** Reserved for managed IDs: a new account must not inherit legacy routes or usage under this name. */
export declare const DEFAULT_ACCOUNT_ID = "default";
export declare const ACCOUNT_ID_RE: RegExp;
export declare const MAX_ACCOUNT_LABEL_LEN = 64;
export declare const MAX_PROXY_URL_LEN = 512;
export declare const MAX_AUTH_CODE_LEN = 4096;
export interface ValidatedManagedAccountCreate {
    id: string;
    label: string;
    enabled: boolean;
    proxyUrl?: string | undefined;
}
export interface ValidatedManagedAccountUpdate {
    accountId: string;
    label?: string | undefined;
    enabled?: boolean;
    /** `undefined` = keep unchanged; `""` = clear proxy; non-empty URL = set proxy. */
    proxyUrl?: string | undefined;
}
/**
 * Generates a safe, deterministic account slug from a human-friendly label.
 * Falls back to `acct-<suffix>` when the label has no ASCII letters/digits.
 */
export declare function slugifyAccountId(label: string, fallbackSuffix?: string): string;
/**
 * Derives a clean account ID slug from a Google email address (preferring the local part before `@`).
 */
export declare function slugifyEmailToAccountId(email: string, fallbackSuffix?: string): string;
export declare function validateAccountId(raw: unknown): {
    ok: true;
    value: string;
} | {
    ok: false;
    error: string;
};
export declare function validateAccountLabel(raw: unknown): {
    ok: true;
    value: string;
} | {
    ok: false;
    error: string;
};
export declare function validateProxyUrl(raw: unknown): {
    ok: true;
    value: string;
} | {
    ok: false;
    error: string;
};
/** Formats a proxy URL for UI display with embedded credentials redacted. */
export declare function maskProxyUrlForDisplay(raw: string | undefined): string | undefined;
export declare function validateManagedAccountCreateInput(body: Record<string, unknown>, fallbackSuffix?: string): {
    ok: true;
    value: ValidatedManagedAccountCreate;
} | {
    ok: false;
    error: string;
};
export declare function validateManagedAccountUpdateInput(body: Record<string, unknown>): {
    ok: true;
    value: ValidatedManagedAccountUpdate;
} | {
    ok: false;
    error: string;
};
type Checked<T> = {
    ok: true;
    value: T;
} | {
    ok: false;
    error: string;
};
export declare function validateGcpProjectId(raw: unknown): Checked<string>;
export declare function validateGcpLocation(raw: unknown): Checked<GcpLocationOption>;
export declare function validateLoginCodeInput(raw: unknown): Checked<string>;
export declare function getOfficialAgyInstallCommand(platform: string): string;
export {};
