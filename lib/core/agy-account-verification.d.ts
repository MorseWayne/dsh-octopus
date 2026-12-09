export type AccountVerificationKind = 'verify_account' | 'license_required';
export declare const GOOGLE_ACCOUNT_SECURITY_URL = "https://myaccount.google.com/security";
/**
 * Classifies upstream Google account verification or eligibility/license rejections.
 * Distinct from TOS_VIOLATION: these are per-account gates that pause only the
 * affected account rather than halting failover across healthy accounts.
 */
export declare function classifyAccountVerificationError(error: unknown): AccountVerificationKind | null;
export declare function isAccountVerificationError(error: unknown): boolean;
export declare function formatAccountVerificationReason(kind: AccountVerificationKind): string;
export declare function formatAccountVerificationQuotaError(kind: AccountVerificationKind): string;
export declare function accountVerificationErrorCode(kind: AccountVerificationKind): 'ACCOUNT_VERIFICATION_REQUIRED' | 'ACCOUNT_LICENSE_REQUIRED';
export declare class AccountVerificationError extends Error {
    readonly code: 'ACCOUNT_VERIFICATION_REQUIRED' | 'ACCOUNT_LICENSE_REQUIRED';
    readonly accountId: string;
    readonly verificationKind: AccountVerificationKind;
    constructor(accountId: string, verificationKind: AccountVerificationKind, message?: string);
}
