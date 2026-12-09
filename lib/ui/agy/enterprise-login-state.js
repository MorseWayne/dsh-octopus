import { formatAccountAuthOutcome } from "./account-display.js";
const MAX_REMEMBERED_IDS = 64;
function addBoundedId(set, id) {
    const clean = id.trim();
    if (!clean)
        return;
    if (set.size >= MAX_REMEMBERED_IDS && !set.has(clean)) {
        const oldest = set.values().next().value;
        if (oldest !== undefined)
            set.delete(oldest);
    }
    set.add(clean);
}
export function createVolatileLoginOwnerStore() {
    let ownedLoginId = null;
    let inFlightStart = null;
    let startSeq = 0;
    const cancelledLoginIds = new Set();
    const handledLoginIds = new Set();
    const listeners = new Set();
    const emit = () => {
        for (const listener of listeners) {
            try {
                listener();
            }
            catch {
                // ignore listener failure
            }
        }
    };
    return {
        getSnapshot: () => ({
            ownedLoginId,
            inFlightStart: inFlightStart ? { ...inFlightStart } : null,
            startSeq,
        }),
        getOwnedLoginId: () => ownedLoginId,
        getInFlightStart: () => (inFlightStart ? { ...inFlightStart } : null),
        getStartSeq: () => startSeq,
        isCancelled: (loginId) => Boolean(loginId && cancelledLoginIds.has(loginId)),
        getCancelledLoginIds: () => cancelledLoginIds,
        isHandled: (loginId) => Boolean(loginId && handledLoginIds.has(loginId)),
        markHandled: (loginId) => {
            addBoundedId(handledLoginIds, loginId);
        },
        markCancelled: (loginId) => {
            const clean = loginId.trim();
            if (!clean)
                return;
            addBoundedId(cancelledLoginIds, clean);
            if (ownedLoginId === clean) {
                ownedLoginId = null;
                emit();
            }
        },
        setOwnedLoginId: (loginId) => {
            const clean = typeof loginId === 'string' && loginId.trim() ? loginId.trim() : null;
            if (clean && cancelledLoginIds.has(clean))
                return;
            if (ownedLoginId === clean)
                return;
            ownedLoginId = clean;
            emit();
        },
        clearOwnedLoginId: (expectedLoginId) => {
            if (expectedLoginId && ownedLoginId !== expectedLoginId)
                return;
            if (ownedLoginId === null)
                return;
            ownedLoginId = null;
            emit();
        },
        beginStart: (authMethod, targetKey) => {
            startSeq += 1;
            const previousOwnedLoginId = ownedLoginId;
            if (previousOwnedLoginId) {
                addBoundedId(cancelledLoginIds, previousOwnedLoginId);
                ownedLoginId = null;
            }
            inFlightStart = { seq: startSeq, authMethod, targetKey };
            emit();
            return { seq: startSeq, previousOwnedLoginId };
        },
        isCurrentStart: (seq) => startSeq === seq,
        finishStart: (seq, loginId) => {
            const cleanId = typeof loginId === 'string' && loginId.trim() ? loginId.trim() : undefined;
            if (inFlightStart?.seq === seq) {
                inFlightStart = null;
            }
            if (startSeq !== seq) {
                if (cleanId)
                    addBoundedId(cancelledLoginIds, cleanId);
                emit();
                return { accepted: false, ...(cleanId ? { staleLoginIdToCancel: cleanId } : {}) };
            }
            if (cleanId) {
                if (cancelledLoginIds.has(cleanId)) {
                    emit();
                    return { accepted: false, staleLoginIdToCancel: cleanId };
                }
                ownedLoginId = cleanId;
            }
            emit();
            return { accepted: true };
        },
        invalidateAll: (opts) => {
            startSeq += 1;
            inFlightStart = null;
            const previousOwnedLoginId = ownedLoginId;
            if (previousOwnedLoginId) {
                if (opts?.cancelOwned !== false)
                    addBoundedId(cancelledLoginIds, previousOwnedLoginId);
                ownedLoginId = null;
            }
            emit();
            return { cancelledOwnedLoginId: previousOwnedLoginId, startSeq };
        },
        subscribe: (listener) => {
            listeners.add(listener);
            return () => {
                listeners.delete(listener);
            };
        },
        reset: () => {
            ownedLoginId = null;
            inFlightStart = null;
            startSeq = 0;
            cancelledLoginIds.clear();
            handledLoginIds.clear();
            emit();
        },
    };
}
export const windowLoginOwnerStore = createVolatileLoginOwnerStore();
export const MAX_PRIVATE_SYNC_CATCHUPS = 3;
export const SESSION_ENDED_HINT = '登录会话已结束，请在下方账号卡片查看最新状态或点击刷新状态';
export const UNVERIFIED_BUSINESS_HINT = '企业号尚未通过在线账号检验，本次登录未确认成功；请在下方账号卡片查看状态或重新登录。';
export const ALLOWED_TERMINAL_KEYS = ['up', 'down', 'enter'];
export const GCP_LOCATION_OPTIONS = [
    { value: 'global', label: 'global（全球默认，推荐）' },
    { value: 'us', label: 'us（美国区域）' },
    { value: 'eu', label: 'eu（欧盟区域）' },
];
export function normalizeGcpLocation(raw) {
    return raw === 'us' || raw === 'eu' ? raw : 'global';
}
export function isAllowedTerminalKey(value) {
    return value === 'up' || value === 'down' || value === 'enter';
}
/**
 * Restricts terminal controls to the explicit protocol whitelist (`up` | `down` | `enter`),
 * preserving a deterministic control order and ignoring any unknown keys.
 */
export function sanitizeTerminalKeys(keys) {
    if (!Array.isArray(keys) || keys.length === 0)
        return [];
    const allowed = new Set();
    for (const item of keys) {
        if (isAllowedTerminalKey(item))
            allowed.add(item);
    }
    return ALLOWED_TERMINAL_KEYS.filter(key => allowed.has(key));
}
/**
 * Joins official plain-text terminal rows while preserving line breaks and indentation.
 * Trailing blank lines are trimmed so the viewport stays compact on narrow screens.
 */
export function formatTerminalRowsText(rows) {
    if (!Array.isArray(rows) || rows.length === 0)
        return '';
    const lines = rows.filter((row) => typeof row === 'string');
    let end = lines.length;
    while (end > 0 && lines[end - 1]?.trim() === '') {
        end -= 1;
    }
    return lines.slice(0, end).join('\n');
}
/**
 * Maps only single-press, unmodified ArrowUp / ArrowDown / Enter keyboard events when present in `allowedKeys`.
 * Auto-repeat (long-press), modifier combos (Ctrl/Meta/Alt/Shift), IME composition, arbitrary characters,
 * paste shortcuts, Escape, and other keys are always ignored to prevent accidental confirmation.
 */
export function mapKeyboardEventToTerminalKey(keyOrEvent, allowedKeys) {
    let key;
    if (typeof keyOrEvent === 'string') {
        key = keyOrEvent;
    }
    else {
        if (keyOrEvent.defaultPrevented ||
            keyOrEvent.repeat ||
            keyOrEvent.isComposing ||
            keyOrEvent.ctrlKey ||
            keyOrEvent.metaKey ||
            keyOrEvent.altKey ||
            keyOrEvent.shiftKey) {
            return null;
        }
        key = keyOrEvent.key;
    }
    const mapped = key === 'ArrowUp' ? 'up' : key === 'ArrowDown' ? 'down' : key === 'Enter' ? 'enter' : null;
    if (!mapped)
        return null;
    return allowedKeys.includes(mapped) ? mapped : null;
}
const FOCUS_MARKER_RE = /^(?:[❯›>→»●◉▸▶]|\(\*\))\s+/u;
const GOOGLE_CLOUD_OPTION_RE = /Use a Google Cloud project/i;
const INITIAL_MENU_TITLE_RE = /^Select login method:?$/i;
/**
 * Produces contextual operator guidance for the restricted terminal menu.
 * On the initial login method menu, explicitly guides the user to move down and select
 * `Use a Google Cloud project` before confirming.
 */
export function getTerminalMenuGuidance(rows, allowedKeys) {
    const cleanRows = Array.isArray(rows)
        ? rows.filter((row) => typeof row === 'string').map(row => row.trim())
        : [];
    const isInitialMethodMenu = cleanRows.some(row => GOOGLE_CLOUD_OPTION_RE.test(row)) ||
        cleanRows.some(row => INITIAL_MENU_TITLE_RE.test(row));
    if (isInitialMethodMenu) {
        const gcpFocused = cleanRows.some(row => FOCUS_MARKER_RE.test(row) && GOOGLE_CLOUD_OPTION_RE.test(row));
        if (gcpFocused && allowedKeys.includes('enter')) {
            return {
                isInitialMethodMenu: true,
                primaryHint: '首屏引导：已选中「Use a Google Cloud project」，请点击「↵ 确认」继续企业号登录。',
                secondaryHint: '按键位置固定，不可用键保持禁用；画面聚焦后支持单次 ↑ / ↓ / Enter（忽略长按与修饰键，不接受任意输入）。',
            };
        }
        return {
            isInitialMethodMenu: true,
            primaryHint: '首屏引导：请点击「↓ 下移」选择「Use a Google Cloud project」，再点击「↵ 确认」继续企业号登录。',
            secondaryHint: '当前项不适用于企业号，「↵ 确认」将保持禁用以防误确认；画面聚焦后支持单次 ↑ / ↓ / Enter（忽略长按与修饰键）。',
        };
    }
    return {
        isInitialMethodMenu: false,
        primaryHint: '请查看下方官方界面中的当前选中标记（如 ❯），点击下方固定按键或在菜单画面聚焦后单次按 ↑ / ↓ / Enter 操作。',
        secondaryHint: '此处为只读纯文本，不可用按键保持禁用以防误确认，忽略长按与修饰键，不接受任意字符或粘贴。',
    };
}
/**
 * Enterprise login does NOT pre-open a blank browser tab because the official flow may
 * start on terminal menus (`awaiting_terminal`) before an OAuth URL exists; users open
 * the official `authUrl` explicitly once it appears. Personal login keeps popup pre-open.
 */
export function shouldPreopenOAuthPopup(authMethod) {
    return authMethod !== 'oauth-business';
}
export function isVerifiedBusinessAccount(account) {
    return Boolean(account && account.authStatus === 'logged_in' && account.authVerification === 'verified');
}
export function isTerminalLoginState(state) {
    return state === 'succeeded' || state === 'failed' || state === 'cancelled';
}
/**
 * Redacted public SSE snapshots always have an empty `loginId` and omit private fields
 * (`authUrl`, `terminal`, `subscriptions`, `selfAssignPrompt`, `manualCommand`).
 * Never let a redacted public snapshot, mismatched session, cancelled session, or older
 * `stepVersion` overwrite a window-owned `localLogin` or resurrect a closed wizard.
 */
export function mergePrivateLoginSnapshot(current, incoming, guard) {
    if (!incoming || !incoming.loginId || incoming.authMethod === 'oauth-business')
        return current;
    if (guard?.cancelledLoginIds?.has(incoming.loginId))
        return current;
    if (guard && guard.activeLoginId !== incoming.loginId)
        return current;
    if (current && current.loginId && current.loginId !== incoming.loginId)
        return current;
    if (current &&
        typeof current.stepVersion === 'number' &&
        typeof incoming.stepVersion === 'number' &&
        incoming.stepVersion < current.stepVersion) {
        return current;
    }
    return incoming;
}
/**
 * Resolves what the AccountsPanel login area should render from window-local private state,
 * window-volatile starting/rehydrating ownership, and the server-broadcast redacted SSE `activeLogin`.
 * Never shows `other_window` while the SAME window is awaiting `startAccountLogin` or rehydrating its owned `loginId`.
 */
export function resolveWizardDisplay(localLogin, activeLogin, options) {
    if (localLogin?.authMethod === 'oauth-business' || activeLogin?.authMethod === 'oauth-business')
        return { kind: 'none' };
    if (localLogin && localLogin.loginId) {
        if (localLogin.state === 'succeeded')
            return { kind: 'none' };
        return { kind: 'interactive', login: localLogin };
    }
    if (options?.isStartingLocal) {
        return {
            kind: 'starting_local',
            reason: 'starting',
            authMethod: options.startingAuthMethod ?? activeLogin?.authMethod,
            activeLogin: activeLogin ?? null,
        };
    }
    if (options?.rehydratingLoginId) {
        return {
            kind: 'starting_local',
            reason: 'rehydrating',
            authMethod: activeLogin?.authMethod,
            activeLogin: activeLogin ?? null,
        };
    }
    if (!activeLogin || activeLogin.state === 'succeeded') {
        return { kind: 'none' };
    }
    if (!activeLogin.loginId) {
        if (activeLogin.state === 'failed' || activeLogin.state === 'cancelled') {
            return { kind: 'none' };
        }
        return { kind: 'other_window', login: activeLogin };
    }
    return { kind: 'interactive', login: activeLogin };
}
/**
 * Determines whether an SSE `activeLogin` update means this window should fetch its
 * private login state via `GET /plugins/agy-acp/accounts/login/state?loginId=...`.
 */
export function shouldSyncPrivateLoginOnSseChange(localLogin, prevActiveLogin, nextActiveLogin) {
    if (!localLogin || !localLogin.loginId)
        return false;
    if (isTerminalLoginState(localLogin.state))
        return false;
    if (!nextActiveLogin) {
        return Boolean(prevActiveLogin) || localLogin.state === 'verifying' || localLogin.state === 'exchanging';
    }
    return (nextActiveLogin.state !== localLogin.state ||
        nextActiveLogin.stepVersion !== localLogin.stepVersion ||
        nextActiveLogin.accountId !== localLogin.accountId);
}
/** Resolve a personal OAuth start without navigating a stale or retired session. */
export function resolveLoginStartOutcome(res, guard) {
    if (guard?.isStaleRequest)
        return { accepted: false };
    if (res.login?.loginId && guard?.cancelledLoginIds?.has(res.login.loginId)) {
        return { accepted: false };
    }
    if (res.login) {
        if (res.login.authMethod === 'oauth-business')
            return { accepted: true, batchMessage: '企业号请使用终端登录。' };
        if (res.ok && res.login.authUrl) {
            return {
                accepted: true,
                nextLocalLogin: res.login,
                openAuthUrl: res.login.authUrl,
            };
        }
        return {
            accepted: true,
            nextLocalLogin: res.login,
            loginFeedback: res.error || '无法生成 Google 登录链接，请检查 agy 是否已正确安装。',
        };
    }
    const msg = res.error || '无法生成 Google 登录链接，请检查 agy 是否已正确安装。';
    return {
        accepted: true,
        batchMessage: msg,
    };
}
/**
 * Applies a private HTTP response (`login/code`, `login/step`, or `login/state`) to the
 * window-owned `localLogin` without prematurely closing multi-step enterprise flows,
 * without ever inferring enterprise success from 404 or unverified / local_only accounts,
 * and without allowing stale/cancelled responses to overwrite newer state or resurrect a wizard.
 */
export function applyLoginTransition(prevLocal, res, currentAccounts, prevAccountsCount, fallbackError, guard) {
    const expectedLoginId = guard?.requestLoginId ?? prevLocal?.loginId ?? '';
    if (guard) {
        if (expectedLoginId && guard.cancelledLoginIds?.has(expectedLoginId)) {
            return { ignored: true, nextLocalLogin: prevLocal, completed: false };
        }
        if (guard.activeLoginId !== expectedLoginId) {
            return { ignored: true, nextLocalLogin: prevLocal, completed: false };
        }
    }
    if (!prevLocal) {
        return { ignored: true, nextLocalLogin: null, completed: false };
    }
    if (res.login) {
        if (res.login.loginId && res.login.loginId !== prevLocal.loginId) {
            return { ignored: true, nextLocalLogin: prevLocal, completed: false };
        }
        if (res.login.loginId &&
            typeof prevLocal.stepVersion === 'number' &&
            typeof res.login.stepVersion === 'number' &&
            res.login.stepVersion < prevLocal.stepVersion) {
            return { ignored: true, nextLocalLogin: prevLocal, completed: false };
        }
    }
    else if (!res.ok &&
        !res.notFound &&
        res.httpStatus !== 404 &&
        guard?.requestStepVersion !== undefined &&
        typeof prevLocal.stepVersion === 'number' &&
        prevLocal.stepVersion > guard.requestStepVersion) {
        return { ignored: true, nextLocalLogin: prevLocal, completed: false };
    }
    const accounts = res.status?.accounts ?? currentAccounts;
    const findAccount = (id) => id ? accounts.find(a => a.id === id) : undefined;
    if (res.notFound || res.httpStatus === 404) {
        // Enterprise login must NEVER infer success from 404 or account list presence.
        if (prevLocal.authMethod === 'oauth-business') {
            return {
                nextLocalLogin: null,
                completed: false,
                clearCodeInput: true,
                handledLoginId: prevLocal.loginId,
                bannerMessage: SESSION_ENDED_HINT,
            };
        }
        const existing = findAccount(prevLocal.accountId);
        const newAccountAppeared = Boolean(prevLocal.isNewAccount) &&
            (Boolean(existing) || accounts.length > prevAccountsCount);
        if (newAccountAppeared) {
            const targetAccount = existing ?? accounts[accounts.length - 1];
            if (!targetAccount || targetAccount.authStatus !== 'not_logged_in') {
                return {
                    nextLocalLogin: null,
                    completed: true,
                    clearCodeInput: true,
                    handledLoginId: prevLocal.loginId,
                    bannerMessage: formatAccountAuthOutcome(targetAccount, prevLocal.accountLabel, {
                        isNewAccount: true,
                        authMethod: prevLocal.authMethod,
                    }),
                };
            }
        }
        return {
            nextLocalLogin: null,
            completed: false,
            clearCodeInput: true,
            handledLoginId: prevLocal.loginId,
            bannerMessage: SESSION_ENDED_HINT,
        };
    }
    if (res.ok) {
        const nextLogin = res.login;
        if (nextLogin && nextLogin.state !== 'succeeded') {
            const merged = mergePrivateLoginSnapshot(prevLocal, nextLogin, guard);
            return {
                nextLocalLogin: merged,
                completed: false,
                clearCodeInput: nextLogin.state !== 'awaiting_code',
                feedbackMessage: merged && (merged.state === 'failed' || merged.state === 'cancelled')
                    ? merged.message
                    : '',
            };
        }
        const effectiveAuthMethod = nextLogin?.authMethod ?? prevLocal.authMethod;
        const targetId = nextLogin?.accountId || prevLocal.accountId;
        const targetAccount = findAccount(targetId);
        const finalLabel = nextLogin?.accountLabel || targetAccount?.label || prevLocal.accountLabel;
        if (effectiveAuthMethod === 'oauth-business') {
            if (nextLogin?.state !== 'succeeded' || !isVerifiedBusinessAccount(targetAccount)) {
                return {
                    nextLocalLogin: null,
                    completed: false,
                    clearCodeInput: true,
                    handledLoginId: prevLocal.loginId,
                    bannerMessage: targetAccount?.authVerification === 'local_only'
                        ? formatAccountAuthOutcome(targetAccount, finalLabel, {
                            isNewAccount: prevLocal.isNewAccount,
                            authMethod: 'oauth-business',
                        })
                        : UNVERIFIED_BUSINESS_HINT,
                };
            }
        }
        return {
            nextLocalLogin: null,
            completed: true,
            clearCodeInput: true,
            handledLoginId: prevLocal.loginId,
            bannerMessage: formatAccountAuthOutcome(targetAccount, finalLabel, {
                isNewAccount: prevLocal.isNewAccount,
                authMethod: effectiveAuthMethod,
            }),
        };
    }
    return {
        nextLocalLogin: mergePrivateLoginSnapshot(prevLocal, res.login, guard),
        completed: false,
        feedbackMessage: res.error || fallbackError,
    };
}
/**
 * Applies a private `GET /login/state?loginId=...` response during tab/modal remount rehydration
 * (when `localLogin` is initially null and only the volatile module-scoped `ownedLoginId` exists).
 */
export function resolveRehydratedLoginResponse(loginId, res, currentAccounts, guard) {
    if (!loginId || guard.cancelledLoginIds?.has(loginId) || guard.activeLoginId !== loginId) {
        return { ignored: true, nextLocalLogin: null, completed: false, clearOwnership: false };
    }
    if (res.notFound || res.httpStatus === 404 || res.login?.authMethod === 'oauth-business') {
        return {
            nextLocalLogin: null,
            completed: false,
            clearOwnership: true,
            handledLoginId: loginId,
            bannerMessage: SESSION_ENDED_HINT,
        };
    }
    if (res.ok && res.login) {
        if (res.login.loginId !== loginId) {
            return { ignored: true, nextLocalLogin: null, completed: false, clearOwnership: false };
        }
        if (res.login.state !== 'succeeded') {
            return {
                nextLocalLogin: res.login,
                completed: false,
                clearOwnership: false,
                feedbackMessage: res.login.state === 'failed' || res.login.state === 'cancelled'
                    ? res.login.message
                    : '',
            };
        }
        const accounts = res.status?.accounts ?? currentAccounts;
        const targetAccount = res.login.accountId
            ? accounts.find(a => a.id === res.login.accountId)
            : undefined;
        const finalLabel = res.login.accountLabel || targetAccount?.label || res.login.accountId;
        return {
            nextLocalLogin: null,
            completed: true,
            clearOwnership: true,
            handledLoginId: loginId,
            bannerMessage: formatAccountAuthOutcome(targetAccount, finalLabel, {
                isNewAccount: res.login.isNewAccount,
                authMethod: res.login.authMethod,
            }),
        };
    }
    return {
        nextLocalLogin: null,
        completed: false,
        clearOwnership: false,
        retryableError: res.error || '未能恢复当前窗口的登录状态，请点击重试同步。',
    };
}
/**
 * Serializes private login-state fetches triggered by SSE updates with bounded catch-up refetch.
 * Concurrent SSE ticks arriving while a fetch is in flight are coalesced into a single follow-up
 * fetch (up to `maxCatchUps` per burst) so rapid `stepVersion`/state transitions are never dropped,
 * while preventing unbounded loops and ignoring stale responses after cancel or session switch.
 */
export function createPrivateLoginSyncController(opts) {
    const maxCatchUps = Math.max(1, opts.maxCatchUps ?? MAX_PRIVATE_SYNC_CATCHUPS);
    const isMounted = opts.isMounted ?? (() => true);
    let inFlight = false;
    let pending = null;
    let activeRun = null;
    const takePending = () => {
        const q = pending;
        pending = null;
        return q;
    };
    const runLoop = async (initialReq) => {
        inFlight = true;
        let catchUpCount = 0;
        let nextReq = initialReq;
        try {
            while (nextReq) {
                const req = nextReq;
                nextReq = null;
                pending = null;
                if (!isMounted() ||
                    opts.getCancelledLoginIds().has(req.loginId) ||
                    opts.getActiveLoginId() !== req.loginId) {
                    break;
                }
                let res;
                try {
                    res = await opts.fetchState(req.loginId);
                }
                catch {
                    res = { ok: false, error: '未能同步最新登录状态，请稍后重试。' };
                }
                const stillOwned = isMounted() &&
                    opts.getActiveLoginId() === req.loginId &&
                    !opts.getCancelledLoginIds().has(req.loginId);
                if (stillOwned) {
                    if (res.status)
                        opts.onStatus?.(res.status);
                    const transition = applyLoginTransition(opts.getCurrentLocalLogin(), res, opts.getCurrentAccounts(), req.prevAccountsCount, '未能同步最新登录状态，请稍后重试。', {
                        activeLoginId: opts.getActiveLoginId(),
                        cancelledLoginIds: opts.getCancelledLoginIds(),
                        requestLoginId: req.loginId,
                    });
                    opts.onTransition(transition);
                }
                const queued = takePending();
                if (!queued || !isMounted())
                    break;
                if (opts.getCancelledLoginIds().has(queued.loginId) ||
                    opts.getActiveLoginId() !== queued.loginId) {
                    break;
                }
                if (queued.loginId !== req.loginId) {
                    catchUpCount = 0;
                    nextReq = queued;
                    continue;
                }
                const currentLocal = opts.getCurrentLocalLogin();
                const latestSse = opts.getLatestSseActiveLogin();
                const needsCatchUp = Boolean(currentLocal &&
                    !isTerminalLoginState(currentLocal.state) &&
                    shouldSyncPrivateLoginOnSseChange(currentLocal, queued.prevActiveLogin, latestSse));
                if (needsCatchUp && catchUpCount < maxCatchUps) {
                    catchUpCount += 1;
                    nextReq = queued;
                }
            }
        }
        finally {
            inFlight = false;
            activeRun = null;
        }
    };
    return {
        trigger: (req) => {
            if (inFlight) {
                pending = req;
                return activeRun ?? Promise.resolve();
            }
            const run = runLoop(req);
            activeRun = run;
            return run;
        },
        isSyncing: () => inFlight,
        reset: () => {
            pending = null;
        },
    };
}
/**
 * Handles a `login/code` or `login/step` submission response:
 * - Drops late responses for cancelled or switched sessions BEFORE applying status or state.
 * - On HTTP 409 conflict, automatically fetches the latest private login snapshot via
 *   `fetchLatestState(loginId)` so the wizard smoothly catches up to the current step.
 */
export async function resolveSubmissionWithConflictSync(res, ctx) {
    const makeGuard = () => ({
        activeLoginId: ctx.getActiveLoginId(),
        cancelledLoginIds: ctx.getCancelledLoginIds(),
        requestLoginId: ctx.requestLoginId,
        requestStepVersion: ctx.requestStepVersion,
    });
    const isSessionStillActive = () => {
        if (ctx.getCancelledLoginIds().has(ctx.requestLoginId))
            return false;
        if (ctx.getActiveLoginId() !== ctx.requestLoginId)
            return false;
        const current = ctx.getCurrentLocalLogin();
        return Boolean(current && current.loginId === ctx.requestLoginId);
    };
    if (!isSessionStillActive()) {
        return {
            ignored: true,
            nextLocalLogin: ctx.getCurrentLocalLogin(),
            completed: false,
        };
    }
    if (res.status)
        ctx.onStatus?.(res.status);
    if (!res.ok && res.httpStatus === 409) {
        const beforeSync = ctx.getCurrentLocalLogin();
        const fresh = await ctx.fetchLatestState(ctx.requestLoginId);
        if (!isSessionStillActive()) {
            return {
                ignored: true,
                nextLocalLogin: ctx.getCurrentLocalLogin(),
                completed: false,
            };
        }
        if (fresh.status)
            ctx.onStatus?.(fresh.status);
        const latestLocal = ctx.getCurrentLocalLogin();
        const synced = applyLoginTransition(latestLocal, fresh, ctx.getCurrentAccounts(), ctx.prevAccountsCount, res.error || ctx.fallbackError, makeGuard());
        if (!synced.ignored &&
            !synced.completed &&
            synced.nextLocalLogin &&
            beforeSync &&
            synced.nextLocalLogin.state === beforeSync.state &&
            synced.nextLocalLogin.stepVersion === beforeSync.stepVersion &&
            !synced.feedbackMessage &&
            res.error) {
            return { ...synced, feedbackMessage: res.error };
        }
        return synced;
    }
    return applyLoginTransition(ctx.getCurrentLocalLogin(), res, ctx.getCurrentAccounts(), ctx.prevAccountsCount, ctx.fallbackError, makeGuard());
}
export function loginStatePillMeta(state) {
    switch (state) {
        case 'succeeded':
            return { label: '登录成功', tone: 'success' };
        case 'failed':
            return { label: '登录未完成', tone: 'error' };
        case 'cancelled':
            return { label: '已取消登录', tone: 'error' };
        case 'starting':
            return { label: '正在启动登录会话…', tone: 'warn' };
        case 'awaiting_terminal':
            return { label: '官方登录菜单 · 等待按键确认', tone: 'info' };
        case 'awaiting_code':
            return { label: '等待打开链接并粘贴授权码', tone: 'warn' };
        case 'exchanging':
            return { label: '正在验证授权并等待官方界面…', tone: 'warn' };
        case 'awaiting_subscription':
            return { label: '第 2 步 · 选择企业订阅', tone: 'info' };
        case 'awaiting_project':
            return { label: '第 2 步 · 填写 GCP 项目', tone: 'info' };
        case 'awaiting_self_assign':
            return { label: '确认分配企业许可', tone: 'warn' };
        case 'verifying':
            return { label: '正在检验账号并保存…', tone: 'info' };
    }
}
//# sourceMappingURL=enterprise-login-state.js.map