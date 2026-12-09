import type { AccountAuthMethod, AccountHealthSnapshot, AccountLoginSessionSnapshot, GcpLocationOption, LoginTerminalKey, StatusSnapshot } from '../../core/agy-types.ts';
export type { LoginTerminalKey };
export type LoginTerminalSnapshot = NonNullable<AccountLoginSessionSnapshot['terminal']>;
export type LoginSessionState = AccountLoginSessionSnapshot['state'];
export type LoginSessionSnapshot = AccountLoginSessionSnapshot;
export type WizardDisplayMode = {
    kind: 'none';
} | {
    kind: 'starting_local';
    reason: 'starting' | 'rehydrating';
    authMethod?: AccountAuthMethod | undefined;
    activeLogin?: LoginSessionSnapshot | null | undefined;
} | {
    kind: 'interactive';
    login: LoginSessionSnapshot;
} | {
    kind: 'other_window';
    login: LoginSessionSnapshot;
};
export interface WizardDisplayOptions {
    isStartingLocal?: boolean;
    startingAuthMethod?: AccountAuthMethod | undefined;
    rehydratingLoginId?: string | null;
}
export interface InFlightStartMeta {
    seq: number;
    authMethod: AccountAuthMethod;
    targetKey: string;
}
export interface VolatileLoginOwnerSnapshot {
    ownedLoginId: string | null;
    inFlightStart: InFlightStartMeta | null;
    startSeq: number;
}
/**
 * Window-volatile in-memory owner store.
 * Keeps ONLY the owned `loginId` and request sequence metadata so tab/modal unmount & remount
 * inside the same browser window preserves ownership and rehydrates via `GET /login/state?loginId=...`.
 * Never persists to browser storage and never caches `authUrl`, authorization codes, or terminal payloads.
 */
export interface VolatileLoginOwnerStore {
    getSnapshot: () => VolatileLoginOwnerSnapshot;
    getOwnedLoginId: () => string | null;
    getInFlightStart: () => InFlightStartMeta | null;
    getStartSeq: () => number;
    isCancelled: (loginId: string) => boolean;
    getCancelledLoginIds: () => ReadonlySet<string>;
    isHandled: (loginId: string) => boolean;
    markHandled: (loginId: string) => void;
    markCancelled: (loginId: string) => void;
    setOwnedLoginId: (loginId: string | null) => void;
    clearOwnedLoginId: (expectedLoginId?: string) => void;
    beginStart: (authMethod: AccountAuthMethod, targetKey: string) => {
        seq: number;
        previousOwnedLoginId: string | null;
    };
    isCurrentStart: (seq: number) => boolean;
    finishStart: (seq: number, loginId?: string | null) => {
        accepted: boolean;
        staleLoginIdToCancel?: string;
    };
    invalidateAll: (opts?: {
        cancelOwned?: boolean;
    }) => {
        cancelledOwnedLoginId: string | null;
        startSeq: number;
    };
    subscribe: (listener: () => void) => () => void;
    reset: () => void;
}
export declare function createVolatileLoginOwnerStore(): VolatileLoginOwnerStore;
export declare const windowLoginOwnerStore: VolatileLoginOwnerStore;
export interface TerminalKeyboardEventLike {
    key: string;
    repeat?: boolean;
    ctrlKey?: boolean;
    metaKey?: boolean;
    altKey?: boolean;
    shiftKey?: boolean;
    isComposing?: boolean;
    defaultPrevented?: boolean;
}
export interface TerminalMenuGuidance {
    isInitialMethodMenu: boolean;
    primaryHint: string;
    secondaryHint: string;
}
export declare const MAX_PRIVATE_SYNC_CATCHUPS = 3;
export interface PrivateLoginSyncRequest {
    loginId: string;
    prevAccountsCount: number;
    prevActiveLogin: LoginSessionSnapshot | null | undefined;
}
export interface PrivateLoginSyncControllerOptions {
    maxCatchUps?: number;
    fetchState: (loginId: string) => Promise<LoginSubmitResponse>;
    getActiveLoginId: () => string | null;
    getCancelledLoginIds: () => ReadonlySet<string>;
    getCurrentLocalLogin: () => LoginSessionSnapshot | null;
    getLatestSseActiveLogin: () => LoginSessionSnapshot | null | undefined;
    getCurrentAccounts: () => AccountHealthSnapshot[];
    onStatus?: (status: StatusSnapshot) => void;
    onTransition: (transition: LoginTransitionResult) => void;
    isMounted?: () => boolean;
}
export interface PrivateLoginSyncController {
    trigger: (req: PrivateLoginSyncRequest) => Promise<void>;
    isSyncing: () => boolean;
    reset: () => void;
}
export interface ManualEnterpriseLoginState {
    accountId: string;
    accountLabel: string;
    manualCommand: string;
}
export interface LoginSessionGuard {
    activeLoginId: string | null;
    cancelledLoginIds?: ReadonlySet<string>;
    requestLoginId?: string;
    requestStepVersion?: number | undefined;
}
export interface LoginSubmitResponse {
    ok: boolean;
    httpStatus?: number;
    notFound?: boolean;
    login?: LoginSessionSnapshot | undefined;
    status?: StatusSnapshot | undefined;
    error?: string | undefined;
}
export interface LoginTransitionResult {
    nextLocalLogin: LoginSessionSnapshot | null;
    completed: boolean;
    ignored?: boolean;
    bannerMessage?: string;
    feedbackMessage?: string;
    clearCodeInput?: boolean;
    handledLoginId?: string;
}
export interface LoginStartOutcome {
    accepted: boolean;
    nextLocalLogin?: LoginSessionSnapshot | null;
    batchMessage?: string;
    loginFeedback?: string;
    openAuthUrl?: string;
}
export interface ConflictSyncContext {
    requestLoginId: string;
    requestStepVersion?: number | undefined;
    getCurrentLocalLogin: () => LoginSessionSnapshot | null;
    getActiveLoginId: () => string | null;
    getCancelledLoginIds: () => ReadonlySet<string>;
    getCurrentAccounts: () => AccountHealthSnapshot[];
    prevAccountsCount: number;
    fallbackError: string;
    fetchLatestState: (loginId: string) => Promise<LoginSubmitResponse>;
    onStatus?: (status: StatusSnapshot) => void;
}
export declare const SESSION_ENDED_HINT = "\u767B\u5F55\u4F1A\u8BDD\u5DF2\u7ED3\u675F\uFF0C\u8BF7\u5728\u4E0B\u65B9\u8D26\u53F7\u5361\u7247\u67E5\u770B\u6700\u65B0\u72B6\u6001\u6216\u70B9\u51FB\u5237\u65B0\u72B6\u6001";
export declare const UNVERIFIED_BUSINESS_HINT = "\u4F01\u4E1A\u53F7\u5C1A\u672A\u901A\u8FC7\u5728\u7EBF\u8D26\u53F7\u68C0\u9A8C\uFF0C\u672C\u6B21\u767B\u5F55\u672A\u786E\u8BA4\u6210\u529F\uFF1B\u8BF7\u5728\u4E0B\u65B9\u8D26\u53F7\u5361\u7247\u67E5\u770B\u72B6\u6001\u6216\u91CD\u65B0\u767B\u5F55\u3002";
export declare const ALLOWED_TERMINAL_KEYS: readonly LoginTerminalKey[];
export declare const GCP_LOCATION_OPTIONS: ReadonlyArray<{
    value: GcpLocationOption;
    label: string;
}>;
export declare function normalizeGcpLocation(raw: string | undefined): GcpLocationOption;
export declare function isAllowedTerminalKey(value: unknown): value is LoginTerminalKey;
/**
 * Restricts terminal controls to the explicit protocol whitelist (`up` | `down` | `enter`),
 * preserving a deterministic control order and ignoring any unknown keys.
 */
export declare function sanitizeTerminalKeys(keys: readonly unknown[] | undefined): LoginTerminalKey[];
/**
 * Joins official plain-text terminal rows while preserving line breaks and indentation.
 * Trailing blank lines are trimmed so the viewport stays compact on narrow screens.
 */
export declare function formatTerminalRowsText(rows: readonly unknown[] | undefined): string;
/**
 * Maps only single-press, unmodified ArrowUp / ArrowDown / Enter keyboard events when present in `allowedKeys`.
 * Auto-repeat (long-press), modifier combos (Ctrl/Meta/Alt/Shift), IME composition, arbitrary characters,
 * paste shortcuts, Escape, and other keys are always ignored to prevent accidental confirmation.
 */
export declare function mapKeyboardEventToTerminalKey(keyOrEvent: string | TerminalKeyboardEventLike, allowedKeys: readonly LoginTerminalKey[]): LoginTerminalKey | null;
/**
 * Produces contextual operator guidance for the restricted terminal menu.
 * On the initial login method menu, explicitly guides the user to move down and select
 * `Use a Google Cloud project` before confirming.
 */
export declare function getTerminalMenuGuidance(rows: readonly unknown[] | undefined, allowedKeys: readonly LoginTerminalKey[]): TerminalMenuGuidance;
/**
 * Enterprise login does NOT pre-open a blank browser tab because the official flow may
 * start on terminal menus (`awaiting_terminal`) before an OAuth URL exists; users open
 * the official `authUrl` explicitly once it appears. Personal login keeps popup pre-open.
 */
export declare function shouldPreopenOAuthPopup(authMethod: AccountAuthMethod): boolean;
export declare function isVerifiedBusinessAccount(account: AccountHealthSnapshot | undefined): boolean;
export declare function isTerminalLoginState(state: LoginSessionState): boolean;
/**
 * Redacted public SSE snapshots always have an empty `loginId` and omit private fields
 * (`authUrl`, `terminal`, `subscriptions`, `selfAssignPrompt`, `manualCommand`).
 * Never let a redacted public snapshot, mismatched session, cancelled session, or older
 * `stepVersion` overwrite a window-owned `localLogin` or resurrect a closed wizard.
 */
export declare function mergePrivateLoginSnapshot(current: LoginSessionSnapshot | null, incoming: LoginSessionSnapshot | null | undefined, guard?: LoginSessionGuard): LoginSessionSnapshot | null;
/**
 * Resolves what the AccountsPanel login area should render from window-local private state,
 * window-volatile starting/rehydrating ownership, and the server-broadcast redacted SSE `activeLogin`.
 * Never shows `other_window` while the SAME window is awaiting `startAccountLogin` or rehydrating its owned `loginId`.
 */
export declare function resolveWizardDisplay(localLogin: LoginSessionSnapshot | null, activeLogin: LoginSessionSnapshot | null | undefined, options?: WizardDisplayOptions): WizardDisplayMode;
/**
 * Determines whether an SSE `activeLogin` update means this window should fetch its
 * private login state via `GET /plugins/agy-acp/accounts/login/state?loginId=...`.
 */
export declare function shouldSyncPrivateLoginOnSseChange(localLogin: LoginSessionSnapshot | null, prevActiveLogin: LoginSessionSnapshot | null | undefined, nextActiveLogin: LoginSessionSnapshot | null | undefined): boolean;
/** Resolve a personal OAuth start without navigating a stale or retired session. */
export declare function resolveLoginStartOutcome(res: {
    ok: boolean;
    login?: LoginSessionSnapshot | undefined;
    error?: string | undefined;
}, guard?: {
    isStaleRequest?: boolean;
    cancelledLoginIds?: ReadonlySet<string>;
}): LoginStartOutcome;
/**
 * Applies a private HTTP response (`login/code`, `login/step`, or `login/state`) to the
 * window-owned `localLogin` without prematurely closing multi-step enterprise flows,
 * without ever inferring enterprise success from 404 or unverified / local_only accounts,
 * and without allowing stale/cancelled responses to overwrite newer state or resurrect a wizard.
 */
export declare function applyLoginTransition(prevLocal: LoginSessionSnapshot | null, res: LoginSubmitResponse, currentAccounts: AccountHealthSnapshot[], prevAccountsCount: number, fallbackError: string, guard?: LoginSessionGuard): LoginTransitionResult;
export interface RehydrateLoginResult extends LoginTransitionResult {
    clearOwnership?: boolean;
    retryableError?: string;
}
/**
 * Applies a private `GET /login/state?loginId=...` response during tab/modal remount rehydration
 * (when `localLogin` is initially null and only the volatile module-scoped `ownedLoginId` exists).
 */
export declare function resolveRehydratedLoginResponse(loginId: string, res: LoginSubmitResponse, currentAccounts: AccountHealthSnapshot[], guard: LoginSessionGuard): RehydrateLoginResult;
/**
 * Serializes private login-state fetches triggered by SSE updates with bounded catch-up refetch.
 * Concurrent SSE ticks arriving while a fetch is in flight are coalesced into a single follow-up
 * fetch (up to `maxCatchUps` per burst) so rapid `stepVersion`/state transitions are never dropped,
 * while preventing unbounded loops and ignoring stale responses after cancel or session switch.
 */
export declare function createPrivateLoginSyncController(opts: PrivateLoginSyncControllerOptions): PrivateLoginSyncController;
/**
 * Handles a `login/code` or `login/step` submission response:
 * - Drops late responses for cancelled or switched sessions BEFORE applying status or state.
 * - On HTTP 409 conflict, automatically fetches the latest private login snapshot via
 *   `fetchLatestState(loginId)` so the wizard smoothly catches up to the current step.
 */
export declare function resolveSubmissionWithConflictSync(res: LoginSubmitResponse, ctx: ConflictSyncContext): Promise<LoginTransitionResult>;
export declare function loginStatePillMeta(state: LoginSessionState): {
    label: string;
    tone: 'success' | 'error' | 'warn' | 'info';
};
