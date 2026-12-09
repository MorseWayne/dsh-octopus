import { emptyUsageCounter } from "../../core/agy-account-usage.js";
import { isValidSnapshot } from "./status-store.js";
export async function postJson(url, body, request = fetch) {
    try {
        const res = await request(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        });
        let data;
        try {
            data = (await res.json());
        }
        catch {
            // ignore non-JSON body
        }
        return {
            ok: res.ok,
            httpStatus: res.status,
            ...(isValidSnapshot(data?.status) ? { status: data.status } : {}),
            ...(typeof data?.error === 'string' && data.error.trim() ? { error: data.error.trim() } : {}),
            ...(data ? { data } : {}),
        };
    }
    catch {
        return { ok: false, error: '未能连接到插件，请重试' };
    }
}
const usageKeys = Object.keys(emptyUsageCounter());
function validCounter(c) {
    return Boolean(c && usageKeys.every(key => Number.isSafeInteger(c[key]) && c[key] >= 0));
}
// The generic status validator intentionally accepts snapshots from older backends.
// A reset acknowledgement, however, must include usage that the panel can actually render.
function validResetUsage(usage) {
    return Boolean(usage && Number.isFinite(usage.updatedAt) && Number.isFinite(usage.retentionDays) &&
        [usage.today, usage.last7Days, usage.allTime].every(w => w && validCounter(w.totals) && Array.isArray(w.accounts) &&
            w.accounts.every(e => e && typeof e.accountId === 'string' && (e.accountLabel === undefined || typeof e.accountLabel === 'string') &&
                (e.lastUsedAt === null || Number.isFinite(e.lastUsedAt)) && validCounter(e.totals) && e.families &&
                typeof e.families === 'object' && !Array.isArray(e.families) && Object.values(e.families).every(validCounter))));
}
export async function resetAccountUsage(request = fetch) {
    const res = await postJson('/plugins/agy-acp/usage/reset', {}, request);
    if (!res.ok)
        return { ok: false, error: res.error || '插件拒绝了清空请求，请稍后重试。' };
    if (res.data?.ok !== true || !res.status || !validResetUsage(res.status.accountUsage)) {
        return { ok: false, error: res.error || '未收到有效的用量快照，请刷新后重试。' };
    }
    return { ok: true, status: res.status };
}
export async function saveModelAccountRouting(routing, request = fetch) {
    const { ok, status, error } = await postJson('/plugins/agy-acp/config', { modelAccountRouting: routing }, request);
    return { ok, status, error };
}
export async function fetchReviewModels(provider, request = fetch) {
    try {
        const res = await request(`/plugins/agy-acp/review-models?provider=${encodeURIComponent(provider)}`);
        let data = {};
        try {
            data = (await res.json());
        }
        catch {
            // ignore non-JSON body
        }
        if (!res.ok) {
            return {
                ok: false,
                models: [],
                error: typeof data.error === 'string' && data.error.trim() ? data.error.trim() : '获取模型列表失败，可手动输入模型 ID',
            };
        }
        const models = Array.isArray(data.models)
            ? data.models.filter((m) => Boolean(m) &&
                typeof m === 'object' &&
                typeof m.id === 'string' &&
                m.id.trim().length > 0 &&
                typeof m.name === 'string')
            : [];
        return { ok: true, models };
    }
    catch {
        return { ok: false, models: [], error: '获取模型列表失败，可手动输入模型 ID' };
    }
}
/** The legacy empty-body wire command is reserved for the explicit all-sessions confirmation. */
export async function resetSessions(target, request = fetch) {
    let body;
    let success;
    if (target?.kind === 'all') {
        body = {};
        success = '已重置全部会话及恢复索引。';
    }
    else if (target?.kind === 'one' && typeof target.sessionKey === 'string' && target.sessionKey.trim()) {
        body = { sessionKey: target.sessionKey };
        success = `已关闭会话 ${target.sessionKey}`;
    }
    else {
        return { message: '未能识别此会话，未执行关闭。' };
    }
    const res = await postJson('/plugins/agy-acp/sessions/reset', body, request);
    if (!res.ok || !res.status)
        return { message: '会话操作未完成，请检查插件连接后重试。' };
    return { status: res.status, message: success };
}
export async function runEnvironmentCheck(request = fetch) {
    const res = await postJson('/plugins/agy-acp/env/check', {}, request);
    return {
        ok: res.ok,
        report: res.data?.report,
        status: res.status,
        error: res.error,
    };
}
export async function startAgyInstall(input, request = fetch) {
    const res = await postJson('/plugins/agy-acp/env/install', {
        action: input.action ?? 'install',
        ...(input.proxyUrl?.trim() ? { proxyUrl: input.proxyUrl.trim() } : {}),
    }, request);
    return {
        ok: res.ok,
        task: res.data?.task,
        status: res.status,
        error: res.error,
    };
}
export async function addManagedAccount(input, request = fetch) {
    const res = await postJson('/plugins/agy-acp/accounts/add', {
        label: input.label,
        ...(input.id?.trim() ? { id: input.id.trim() } : {}),
        ...(input.proxyUrl?.trim() ? { proxyUrl: input.proxyUrl.trim() } : {}),
        ...(typeof input.enabled === 'boolean' ? { enabled: input.enabled } : {}),
    }, request);
    return {
        ok: res.ok,
        account: res.data?.account,
        status: res.status,
        error: res.error,
    };
}
export async function updateManagedAccount(input, request = fetch) {
    const payload = { accountId: input.accountId };
    if (input.label !== undefined)
        payload.label = input.label;
    if (input.enabled !== undefined)
        payload.enabled = input.enabled;
    if (input.proxyUrl !== undefined)
        payload.proxyUrl = input.proxyUrl;
    const res = await postJson('/plugins/agy-acp/accounts/update', payload, request);
    return { ok: res.ok, status: res.status, error: res.error };
}
export async function removeManagedAccount(accountId, purgeData = false, request = fetch) {
    const res = await postJson('/plugins/agy-acp/accounts/remove', { accountId, purgeData }, request);
    return { ok: res.ok, status: res.status, error: res.error };
}
export async function selectActiveAccount(accountId, request = fetch) {
    const res = await postJson('/plugins/agy-acp/accounts/select', { accountId }, request);
    return { ok: res.ok, status: res.status, error: res.error };
}
export async function startPersonalAccountLogin(input, request = fetch) {
    const payload = { authMethod: 'oauth-personal' };
    if (input?.accountId?.trim())
        payload.accountId = input.accountId.trim();
    if (input?.proxyUrl?.trim())
        payload.proxyUrl = input.proxyUrl.trim();
    const res = await postJson('/plugins/agy-acp/accounts/login/start', payload, request);
    return {
        ok: res.ok,
        ...(res.httpStatus !== undefined ? { httpStatus: res.httpStatus } : {}),
        login: res.data?.login,
        status: res.status,
        error: res.error,
    };
}
export async function fetchAccountLoginState(loginId, request = fetch) {
    const cleanId = loginId.trim();
    if (!cleanId)
        return { ok: false, notFound: true, error: '缺少登录会话标识' };
    try {
        const res = await request(`/plugins/agy-acp/accounts/login/state?loginId=${encodeURIComponent(cleanId)}`);
        let data;
        try {
            data = (await res.json());
        }
        catch {
            // ignore non-JSON body
        }
        return {
            ok: res.ok,
            httpStatus: res.status,
            ...(res.status === 404 ? { notFound: true } : {}),
            ...(data?.login ? { login: data.login } : {}),
            ...(isValidSnapshot(data?.status) ? { status: data.status } : {}),
            ...(typeof data?.error === 'string' && data.error.trim() ? { error: data.error.trim() } : {}),
        };
    }
    catch {
        return { ok: false, error: '未能连接到插件，请重试' };
    }
}
export async function submitAccountLoginCode(loginId, code, request = fetch) {
    const res = await postJson('/plugins/agy-acp/accounts/login/code', { loginId, code }, request);
    return {
        ok: res.ok,
        ...(res.httpStatus !== undefined ? { httpStatus: res.httpStatus } : {}),
        login: res.data?.login,
        status: res.status,
        error: res.error,
    };
}
export async function prepareManualEnterpriseLogin(input, request = fetch) {
    const payload = {};
    if (input?.accountId?.trim())
        payload.accountId = input.accountId.trim();
    if (input?.label?.trim())
        payload.label = input.label.trim();
    if (input?.proxyUrl?.trim())
        payload.proxyUrl = input.proxyUrl.trim();
    if (input?.gcpProjectId?.trim())
        payload.gcpProjectId = input.gcpProjectId.trim();
    if (input?.gcpLocation)
        payload.gcpLocation = input.gcpLocation;
    const res = await postJson('/plugins/agy-acp/accounts/manual-login/prepare', payload, request);
    return {
        ok: res.ok,
        ...(res.httpStatus !== undefined ? { httpStatus: res.httpStatus } : {}),
        accountId: typeof res.data?.accountId === 'string' ? res.data.accountId : undefined,
        manualCommand: typeof res.data?.manualCommand === 'string' ? res.data.manualCommand : undefined,
        status: res.status,
        error: res.error,
    };
}
export async function refreshAccountAuth(accountId, source, request = fetch) {
    const res = await postJson('/plugins/agy-acp/accounts/refresh-auth', { accountId, ...(source ? { source } : {}) }, request);
    return {
        ok: res.ok,
        ...(res.httpStatus !== undefined ? { httpStatus: res.httpStatus } : {}),
        status: res.status,
        error: res.error,
    };
}
export async function cancelAccountLogin(loginId, request = fetch) {
    const cleanId = typeof loginId === 'string' ? loginId.trim() : '';
    if (!cleanId) {
        return { ok: false, error: '缺少登录会话标识，无法取消登录。' };
    }
    const res = await postJson('/plugins/agy-acp/accounts/login/cancel', { loginId: cleanId }, request);
    return {
        ok: res.ok,
        ...(res.httpStatus !== undefined ? { httpStatus: res.httpStatus } : {}),
        status: res.status,
        error: res.error,
    };
}
export async function copyToClipboard(text) {
    try {
        if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(text);
            return true;
        }
    }
    catch {
        // fallback below
    }
    try {
        if (typeof document !== 'undefined' && document.body) {
            const el = document.createElement('textarea');
            el.value = text;
            el.setAttribute('readonly', '');
            el.style.position = 'fixed';
            el.style.opacity = '0';
            document.body.appendChild(el);
            el.select();
            const ok = document.execCommand('copy');
            document.body.removeChild(el);
            return ok;
        }
    }
    catch {
        // ignore
    }
    return false;
}
//# sourceMappingURL=panel-actions.js.map