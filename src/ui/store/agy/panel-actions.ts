import { emptyUsageCounter } from '../../../core/agy-account-usage.ts'
import type {
  AccountLoginSessionSnapshot,
  AccountUsageSnapshot,
  UsageCounter,
  AgyInstallTaskSnapshot,
  EnvironmentCheckReport,
  GcpLocationOption,
  ManagedAccountRecord,
  ModelAccountRoutingConfig,
  StatusSnapshot,
} from '../../../core/agy-types.ts'
import { isValidSnapshot } from './status-store.ts'

export type LoginSessionSnapshot = AccountLoginSessionSnapshot

export interface PostJsonResult<TExtra = Record<string, unknown>> {
  ok: boolean
  httpStatus?: number
  status?: StatusSnapshot | undefined
  error?: string | undefined
  data?: TExtra
}

function resolveAgyApiUrl(path: string): string {
  if (
    path.startsWith('/') &&
    typeof document !== 'undefined' &&
    typeof document.querySelector === 'function' &&
    document.querySelector('base[href]') &&
    document.baseURI
  ) {
    try {
      return new URL(path.slice(1), document.baseURI).toString()
    } catch {
      // fall through to root-relative path
    }
  }
  return path
}

export async function postJson<TExtra = Record<string, unknown>>(
  url: string,
  body: Record<string, unknown>,
  request = fetch,
): Promise<PostJsonResult<TExtra>> {
  try {
    const res = await request(resolveAgyApiUrl(url), {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    let data: (TExtra & { status?: StatusSnapshot | undefined; error?: string | undefined }) | undefined
    try {
      data = (await res.json()) as TExtra & { status?: StatusSnapshot | undefined; error?: string | undefined }
    } catch {
      // ignore non-JSON body
    }
    return {
      ok: res.ok,
      httpStatus: res.status,
      ...(isValidSnapshot(data?.status) ? { status: data.status } : {}),
      ...(typeof data?.error === 'string' && data.error.trim() ? { error: data.error.trim() } : {}),
      ...(data ? { data } : {}),
    }
  } catch {
    return { ok: false, error: '未能连接到插件，请重试' }
  }
}

const usageKeys = Object.keys(emptyUsageCounter()) as (keyof UsageCounter)[]
function validCounter(c: UsageCounter): boolean {
  return Boolean(c && usageKeys.every(key => Number.isSafeInteger(c[key]) && c[key] >= 0))
}

// The generic status validator intentionally accepts snapshots from older backends.
// A reset acknowledgement, however, must include usage that the panel can actually render.
function validResetUsage(usage?: AccountUsageSnapshot): boolean {
  return Boolean(usage && Number.isFinite(usage.updatedAt) && Number.isFinite(usage.retentionDays) &&
    [usage.today, usage.last7Days, usage.allTime].every(w => w && validCounter(w.totals) && Array.isArray(w.accounts) &&
      w.accounts.every(e => e && typeof e.accountId === 'string' && (e.accountLabel === undefined || typeof e.accountLabel === 'string') &&
        (e.lastUsedAt === null || Number.isFinite(e.lastUsedAt)) && validCounter(e.totals) && e.families &&
        typeof e.families === 'object' && !Array.isArray(e.families) && Object.values(e.families).every(validCounter))))
}

export async function resetAccountUsage(request = fetch): Promise<{ ok: boolean; status?: StatusSnapshot | undefined; error?: string | undefined }> {
  const res = await postJson<{ ok?: boolean }>('/plugins/agy-acp/usage/reset', {}, request)
  if (!res.ok) return { ok: false, error: res.error || '插件拒绝了清空请求，请稍后重试。' }
  if (res.data?.ok !== true || !res.status || !validResetUsage(res.status.accountUsage)) {
    return { ok: false, error: res.error || '未收到有效的用量快照，请刷新后重试。' }
  }
  return { ok: true, status: res.status }
}

export async function refreshModels(accountId?: string) {
  const res = await postJson<{ ok?: boolean }>('/plugins/agy-acp/models/refresh', accountId === undefined ? {} : { accountId })
  const catalog = res.status?.accounts.find(account => account.id === accountId)?.modelCatalog
  const models = accountId === undefined ? res.status?.models : catalog?.models
  const ok = res.ok && res.data?.ok === true && !res.error && Array.isArray(models) && models.length > 0 && !catalog?.failure
  return { ok, status: res.status }
}

export async function saveModelAccountRouting(
  routing: ModelAccountRoutingConfig,
  request = fetch,
): Promise<{ ok: boolean; status?: StatusSnapshot | undefined; error?: string | undefined }> {
  const { ok, status, error } = await postJson('/plugins/agy-acp/config', { modelAccountRouting: routing }, request)
  return { ok, status, error }
}

export interface ReviewModelOption {
  id: string
  name: string
}

export interface FetchReviewModelsResult {
  ok: boolean
  models: ReviewModelOption[]
  error?: string | undefined
}

export async function fetchReviewModels(provider: string, request = fetch): Promise<FetchReviewModelsResult> {
  try {
    const res = await request(`/plugins/agy-acp/review-models?provider=${encodeURIComponent(provider)}`)
    let data: { models?: unknown; error?: string | undefined } = {}
    try {
      data = (await res.json()) as { models?: unknown; error?: string | undefined }
    } catch {
      // ignore non-JSON body
    }
    if (!res.ok) {
      return {
        ok: false,
        models: [],
        error: typeof data.error === 'string' && data.error.trim() ? data.error.trim() : '获取模型列表失败，可手动输入模型 ID',
      }
    }
    const models = Array.isArray(data.models)
      ? data.models.filter(
          (m): m is ReviewModelOption =>
            Boolean(m) &&
            typeof m === 'object' &&
            typeof (m as { id?: unknown }).id === 'string' &&
            (m as { id: string }).id.trim().length > 0 &&
            typeof (m as { name?: unknown }).name === 'string',
        )
      : []
    return { ok: true, models }
  } catch {
    return { ok: false, models: [], error: '获取模型列表失败，可手动输入模型 ID' }
  }
}

export type SessionResetTarget = { kind: 'one'; sessionKey: string } | { kind: 'all' }

/** The legacy empty-body wire command is reserved for the explicit all-sessions confirmation. */
export async function resetSessions(target: SessionResetTarget, request = fetch): Promise<{ message: string; status?: StatusSnapshot | undefined }> {
  let body: Record<string, unknown>
  let success: string
  if (target?.kind === 'all') {
    body = {}
    success = '已重置全部会话及恢复索引。'
  } else if (target?.kind === 'one' && typeof target.sessionKey === 'string' && target.sessionKey.trim()) {
    body = { sessionKey: target.sessionKey }
    success = `已关闭会话 ${target.sessionKey}`
  } else {
    return { message: '未能识别此会话，未执行关闭。' }
  }
  const res = await postJson('/plugins/agy-acp/sessions/reset', body, request)
  if (!res.ok || !res.status) return { message: '会话操作未完成，请检查插件连接后重试。' }
  return { status: res.status, message: success }
}

export async function runEnvironmentCheck(
  request = fetch,
): Promise<{ ok: boolean; report?: EnvironmentCheckReport | undefined; status?: StatusSnapshot | undefined; error?: string | undefined }> {
  const res = await postJson<{ report?: EnvironmentCheckReport | undefined }>('/plugins/agy-acp/env/check', {}, request)
  return {
    ok: res.ok,
    report: res.data?.report,
    status: res.status,
    error: res.error,
  }
}

export async function startAgyInstall(
  input: { action?: 'install' | 'update'; proxyUrl?: string | undefined },
  request = fetch,
): Promise<{ ok: boolean; task?: AgyInstallTaskSnapshot | undefined; status?: StatusSnapshot | undefined; error?: string | undefined }> {
  const res = await postJson<{ task?: AgyInstallTaskSnapshot | undefined }>(
    '/plugins/agy-acp/env/install',
    {
      action: input.action ?? 'install',
      ...(input.proxyUrl?.trim() ? { proxyUrl: input.proxyUrl.trim() } : {}),
    },
    request,
  )
  return {
    ok: res.ok,
    task: res.data?.task,
    status: res.status,
    error: res.error,
  }
}

export async function addManagedAccount(
  input: { id?: string; label: string; proxyUrl?: string | undefined; enabled?: boolean },
  request = fetch,
): Promise<{ ok: boolean; account?: ManagedAccountRecord | undefined; status?: StatusSnapshot | undefined; error?: string | undefined }> {
  const res = await postJson<{ account?: ManagedAccountRecord | undefined }>(
    '/plugins/agy-acp/accounts/add',
    {
      label: input.label,
      ...(input.id?.trim() ? { id: input.id.trim() } : {}),
      ...(input.proxyUrl?.trim() ? { proxyUrl: input.proxyUrl.trim() } : {}),
      ...(typeof input.enabled === 'boolean' ? { enabled: input.enabled } : {}),
    },
    request,
  )
  return {
    ok: res.ok,
    account: res.data?.account,
    status: res.status,
    error: res.error,
  }
}

export async function updateManagedAccount(
  input: { accountId: string; label?: string | undefined; proxyUrl?: string | undefined; enabled?: boolean },
  request = fetch,
): Promise<{ ok: boolean; status?: StatusSnapshot | undefined; error?: string | undefined }> {
  const payload: Record<string, unknown> = { accountId: input.accountId }
  if (input.label !== undefined) payload.label = input.label
  if (input.enabled !== undefined) payload.enabled = input.enabled
  if (input.proxyUrl !== undefined) payload.proxyUrl = input.proxyUrl
  const res = await postJson('/plugins/agy-acp/accounts/update', payload, request)
  return { ok: res.ok, status: res.status, error: res.error }
}

export async function removeManagedAccount(
  accountId: string,
  purgeData = false,
  request = fetch,
): Promise<{ ok: boolean; status?: StatusSnapshot | undefined; error?: string | undefined }> {
  const res = await postJson('/plugins/agy-acp/accounts/remove', { accountId, purgeData }, request)
  return { ok: res.ok, status: res.status, error: res.error }
}

export async function selectActiveAccount(
  accountId: string | null,
  request = fetch,
): Promise<{ ok: boolean; status?: StatusSnapshot | undefined; error?: string | undefined }> {
  const res = await postJson('/plugins/agy-acp/accounts/select', { accountId }, request)
  return { ok: res.ok, status: res.status, error: res.error }
}

export async function startPersonalAccountLogin(
  input?: { accountId?: string | undefined; label?: string | undefined; proxyUrl?: string | undefined },
  request = fetch,
): Promise<{
  ok: boolean
  httpStatus?: number
  login?: LoginSessionSnapshot | undefined
  status?: StatusSnapshot | undefined
  error?: string | undefined
}> {
  const payload: Record<string, unknown> = { authMethod: 'oauth-personal' }
  if (input?.accountId?.trim()) payload.accountId = input.accountId.trim()
  if (input?.label?.trim()) payload.label = input.label.trim()
  if (input?.proxyUrl?.trim()) payload.proxyUrl = input.proxyUrl.trim()
  const res = await postJson<{ login?: LoginSessionSnapshot | undefined }>(
    '/plugins/agy-acp/accounts/login/start',
    payload,
    request,
  )
  return {
    ok: res.ok,
    ...(res.httpStatus !== undefined ? { httpStatus: res.httpStatus } : {}),
    login: res.data?.login,
    status: res.status,
    error: res.error,
  }
}

export async function fetchActiveAccountLogin(
  request = fetch,
): Promise<{
  ok: boolean
  httpStatus?: number
  login?: LoginSessionSnapshot | null | undefined
  status?: StatusSnapshot | undefined
  error?: string | undefined
}> {
  try {
    const res = await request(resolveAgyApiUrl('/plugins/agy-acp/accounts/login/active'), {
      credentials: 'same-origin',
      cache: 'no-store',
    })
    let data: { login?: LoginSessionSnapshot | null | undefined; status?: StatusSnapshot | undefined; error?: string | undefined } | undefined
    try {
      data = (await res.json()) as { login?: LoginSessionSnapshot | null | undefined; status?: StatusSnapshot | undefined; error?: string | undefined }
    } catch {
      // ignore non-JSON body
    }
    return {
      ok: res.ok,
      httpStatus: res.status,
      ...(data && 'login' in data ? { login: data.login ?? null } : {}),
      ...(isValidSnapshot(data?.status) ? { status: data.status } : {}),
      ...(typeof data?.error === 'string' && data.error.trim() ? { error: data.error.trim() } : {}),
    }
  } catch {
    return { ok: false, error: '未能连接到插件，请重试' }
  }
}

export async function fetchAccountLoginState(
  loginId: string,
  request = fetch,
): Promise<{
  ok: boolean
  httpStatus?: number
  notFound?: boolean
  login?: LoginSessionSnapshot | undefined
  status?: StatusSnapshot | undefined
  error?: string | undefined
}> {
  const cleanId = loginId.trim()
  if (!cleanId) return { ok: false, notFound: true, error: '缺少登录会话标识' }
  try {
    const res = await request(
      resolveAgyApiUrl(`/plugins/agy-acp/accounts/login/state?loginId=${encodeURIComponent(cleanId)}`),
      { credentials: 'same-origin', cache: 'no-store' },
    )
    let data: { login?: LoginSessionSnapshot | undefined; status?: StatusSnapshot | undefined; error?: string | undefined } | undefined
    try {
      data = (await res.json()) as { login?: LoginSessionSnapshot | undefined; status?: StatusSnapshot | undefined; error?: string | undefined }
    } catch {
      // ignore non-JSON body
    }
    return {
      ok: res.ok,
      httpStatus: res.status,
      ...(res.status === 404 ? { notFound: true } : {}),
      ...(data?.login ? { login: data.login } : {}),
      ...(isValidSnapshot(data?.status) ? { status: data.status } : {}),
      ...(typeof data?.error === 'string' && data.error.trim() ? { error: data.error.trim() } : {}),
    }
  } catch {
    return { ok: false, error: '未能连接到插件，请重试' }
  }
}

export async function submitAccountLoginCode(
  loginId: string,
  code: string,
  request = fetch,
): Promise<{
  ok: boolean
  httpStatus?: number
  login?: LoginSessionSnapshot | undefined
  status?: StatusSnapshot | undefined
  error?: string | undefined
}> {
  const res = await postJson<{ login?: LoginSessionSnapshot | undefined }>(
    '/plugins/agy-acp/accounts/login/code',
    { loginId, code },
    request,
  )
  return {
    ok: res.ok,
    ...(res.httpStatus !== undefined ? { httpStatus: res.httpStatus } : {}),
    login: res.data?.login,
    status: res.status,
    error: res.error,
  }
}

export interface PrepareManualEnterpriseLoginInput {
  accountId?: string | undefined
  label?: string | undefined
  proxyUrl?: string | undefined
  gcpProjectId?: string | undefined
  gcpLocation?: GcpLocationOption | undefined
}

export async function prepareManualEnterpriseLogin(
  input?: PrepareManualEnterpriseLoginInput,
  request = fetch,
): Promise<{
  ok: boolean
  httpStatus?: number
  accountId?: string | undefined
  manualCommand?: string | undefined
  status?: StatusSnapshot | undefined
  error?: string | undefined
}> {
  const payload: Record<string, unknown> = {}
  if (input?.accountId?.trim()) payload.accountId = input.accountId.trim()
  if (input?.label?.trim()) payload.label = input.label.trim()
  if (input?.proxyUrl?.trim()) payload.proxyUrl = input.proxyUrl.trim()
  if (input?.gcpProjectId?.trim()) payload.gcpProjectId = input.gcpProjectId.trim()
  if (input?.gcpLocation) payload.gcpLocation = input.gcpLocation
  const res = await postJson<{ accountId?: string | undefined; manualCommand?: string | undefined }>(
    '/plugins/agy-acp/accounts/manual-login/prepare',
    payload,
    request,
  )
  return {
    ok: res.ok,
    ...(res.httpStatus !== undefined ? { httpStatus: res.httpStatus } : {}),
    accountId: typeof res.data?.accountId === 'string' ? res.data.accountId : undefined,
    manualCommand: typeof res.data?.manualCommand === 'string' ? res.data.manualCommand : undefined,
    status: res.status,
    error: res.error,
  }
}

export async function refreshAccountAuth(
  accountId: string,
  source?: 'current',
  request = fetch,
): Promise<{ ok: boolean; httpStatus?: number; status?: StatusSnapshot | undefined; error?: string | undefined }> {
  const res = await postJson('/plugins/agy-acp/accounts/refresh-auth', { accountId, ...(source ? { source } : {}) }, request)
  return {
    ok: res.ok,
    ...(res.httpStatus !== undefined ? { httpStatus: res.httpStatus } : {}),
    status: res.status,
    error: res.error,
  }
}

export async function cancelAccountLogin(
  loginId?: string,
  request = fetch,
): Promise<{ ok: boolean; httpStatus?: number; status?: StatusSnapshot | undefined; error?: string | undefined }> {
  const cleanId = typeof loginId === 'string' ? loginId.trim() : ''
  const payload: Record<string, unknown> = cleanId ? { loginId: cleanId } : {}
  const res = await postJson('/plugins/agy-acp/accounts/login/cancel', payload, request)
  return {
    ok: res.ok,
    ...(res.httpStatus !== undefined ? { httpStatus: res.httpStatus } : {}),
    status: res.status,
    error: res.error,
  }
}

export async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text)
      return true
    }
  } catch {
    // fallback below
  }
  try {
    if (typeof document !== 'undefined' && document.body) {
      const el = document.createElement('textarea')
      el.value = text
      el.setAttribute('readonly', '')
      el.style.position = 'fixed'
      el.style.opacity = '0'
      document.body.appendChild(el)
      el.select()
      const ok = document.execCommand('copy')
      document.body.removeChild(el)
      return ok
    }
  } catch {
    // ignore
  }
  return false
}
