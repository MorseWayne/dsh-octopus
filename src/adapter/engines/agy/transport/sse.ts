import type { IncomingMessage, ServerResponse } from 'node:http'
import { ACCOUNT_ID_RE, validateAccountLabel, validateGcpLocation, validateGcpProjectId, validateProxyUrl } from '../../../../core/agy-account-validation.ts'
import { accountVerificationErrorCode } from '../../../../core/agy-account-verification.ts'
import { validateConfigPatchInput } from '../../../../core/agy-config.ts'
import {
  PROVIDER_ID,
  type AccountLoginSessionSnapshot, type AccountAuthMethod,
  type AgyInstallTaskSnapshot,
  type EnvironmentCheckReport,
  type ManagedAccountRecord,
  type StatusSnapshot,
} from '../../../../core/agy-types.ts'
import type { AgyVersionReport } from '../../../../core/agy-version.ts'
import { AccountLoginError } from '../runtime/account-login.ts'
import { AccountQuotaError } from '../runtime/account-quota.ts'
import { AccountStoreError } from '../runtime/account-store.ts'
import { EnvSetupError } from '../runtime/env-setup.ts'
import type { AcpSessionPool } from '../runtime/session-pool.ts'

export interface ReviewModelChoice {
  id: string
  name: string
}

export const ENTERPRISE_WEB_LOGIN_DISABLED = '企业账号不支持网页登录，请使用宿主终端登录后刷新验证'

interface LoginInput { accountId?:string | undefined; authMethod?:AccountAuthMethod | undefined; label?:string | undefined; proxyUrl?:string | undefined; gcpProjectId?:string | undefined; gcpLocation?:string | undefined }
function loginInput(body:Record<string,unknown>): LoginInput {
  const {authMethod, accountId} = body
  if (authMethod !== undefined && authMethod !== 'oauth-business' && authMethod !== 'oauth-personal') throw new AccountLoginError('登录方式无效')
  if (accountId !== undefined && (typeof accountId !== 'string' || !ACCOUNT_ID_RE.test(accountId))) throw new AccountLoginError('账号 ID 无效')
  const input: LoginInput = {accountId, authMethod}
  for (const [key,validate] of [['label',validateAccountLabel],['proxyUrl',validateProxyUrl],['gcpProjectId',validateGcpProjectId],['gcpLocation',validateGcpLocation]] as const) {
    if (body[key] === undefined) continue
    const v = validate(body[key]); if (!v.ok) throw new AccountLoginError(v.error); input[key] = v.value
  }
  return input
}

export interface AcpRoutesOptions {
  listReviewModels?: (provider: string) => Promise<ReviewModelChoice[] | null>
  /** Coalesce bursty SSE status broadcasts within this window (ms). Defaults to 180ms; 0 disables throttling. */
  sseThrottleMs?: number
  runEnvCheck?: () => Promise<EnvironmentCheckReport>
  checkVersions?: (force: boolean) => Promise<AgyVersionReport>
  startAgyInstall?: (input: { action?: 'install' | 'update'; proxyUrl?: string | undefined }) => AgyInstallTaskSnapshot
  addAccount?: (body: Record<string, unknown>) => Promise<ManagedAccountRecord>
  updateAccount?: (body: Record<string, unknown>) => Promise<unknown>
  selectAccount?: (accountId: string | null) => Promise<void> | void
  removeAccount?: (accountId: string, opts?: { purgeData?: boolean }) => Promise<void>
  getPrivateLogin?: (loginId:string) => AccountLoginSessionSnapshot | null
  getActiveLogin?: () => AccountLoginSessionSnapshot | null
  prepareManualLogin?: (input: LoginInput) => {accountId:string; manualCommand:string}
  refreshAuth?: (accountId:string, source?: 'current') => Promise<void>
  startAccountLogin?: (input: LoginInput) => Promise<AccountLoginSessionSnapshot>
  submitAccountLoginCode?: (loginId: string, code: string, stepVersion?: number) => Promise<AccountLoginSessionSnapshot>
  cancelAccountLogin?: (loginId?: string) => void
}

export interface ExactRouteSpec {
  kind: 'exact'
  auth: 'required'
  path: string
  handler: (req: IncomingMessage, res: ServerResponse, peer?: { principal: { kind: string }; signal?: AbortSignal | undefined }) => void | Promise<void>
}

export interface WebServerLike {
  register(route: ExactRouteSpec): (() => void) | void
}

class HttpInputError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  })
  res.end(JSON.stringify(body))
}

function requireJsonContentType(req: IncomingMessage, res: ServerResponse): boolean {
  if (req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
    sendJson(res, 415, { error: '请使用 JSON 请求' })
    return false
  }
  return true
}

function readJsonBody(req: IncomingMessage, maxBytes = 64 * 1024): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    let settled = false
    const fail = (err: Error): void => {
      if (settled) return
      settled = true
      reject(err)
    }

    req.on('data', (chunk: Buffer) => {
      if (settled) return
      total += chunk.length
      if (total > maxBytes) {
        fail(new HttpInputError(413, '请求体过大'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      const raw = Buffer.concat(chunks).toString('utf8').trim()
      if (!raw) {
        resolve({})
        return
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch {
        reject(new HttpInputError(400, '无效的 JSON 请求'))
        return
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        reject(new HttpInputError(400, '请求体必须为 JSON 对象'))
        return
      }
      resolve(parsed as Record<string, unknown>)
    })
    req.on('error', (err) => fail(err instanceof Error ? err : new Error(String(err))))
  })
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
 * - POST /plugins/agy-acp/accounts/cooldown/clear
 */
export function registerAcpRoutes(
  webServer: WebServerLike,
  pool: AcpSessionPool,
  opts?: AcpRoutesOptions,
): () => void {
  const disposers: Array<() => void> = []
  const sseClients = new Set<ServerResponse>()
  const sseCleanups = new Map<ServerResponse, () => void>()
  const throttleMs = Math.max(0, opts?.sseThrottleMs ?? 180)
  let listeningPoolStatus = false
  let lastPushAt = 0
  let dirtyPending = false
  let flushTimer: ReturnType<typeof setTimeout> | null = null

  const clearPendingBroadcast = (): void => {
    if (flushTimer !== null) {
      clearTimeout(flushTimer)
      flushTimer = null
    }
    dirtyPending = false
  }

  const detachStatusListenerIfIdle = (): void => {
    if (sseClients.size > 0 || !listeningPoolStatus) return
    pool.off('statusDirty', markStatusDirty)
    listeningPoolStatus = false
    clearPendingBroadcast()
  }

  const attachStatusListener = (): void => {
    if (listeningPoolStatus) return
    pool.on('statusDirty', markStatusDirty)
    listeningPoolStatus = true
  }

  const broadcastNow = (): void => {
    if (sseClients.size === 0) return
    lastPushAt = Date.now()
    const payload = `event: status\ndata: ${JSON.stringify(pool.getStatus())}\n\n`
    for (const res of [...sseClients]) {
      if (res.writableEnded || res.destroyed) {
        sseCleanups.get(res)?.()
        continue
      }
      try {
        res.write(payload)
      } catch {
        sseCleanups.get(res)?.()
      }
    }
    detachStatusListenerIfIdle()
  }

  const markStatusDirty = (): void => {
    if (sseClients.size === 0) {
      detachStatusListenerIfIdle()
      return
    }
    if (throttleMs <= 0) {
      broadcastNow()
      return
    }
    const elapsed = Date.now() - lastPushAt
    if (flushTimer === null && elapsed >= throttleMs) {
      broadcastNow()
      return
    }
    dirtyPending = true
    if (flushTimer === null) {
      const delay = Math.max(1, throttleMs - elapsed)
      flushTimer = setTimeout(() => {
        flushTimer = null
        if (dirtyPending) {
          dirtyPending = false
          broadcastNow()
        }
      }, delay)
      flushTimer.unref?.()
    }
  }

  const addRoute = (
    method: string,
    path: string,
    handler: (req: IncomingMessage, res: ServerResponse, signal?: AbortSignal) => void | Promise<void>,
  ): void => {
    const route: ExactRouteSpec = {
      kind: 'exact', path, auth: 'required',
      handler(req, res, peer) {
        if (peer?.principal.kind !== 'owner' || peer.signal?.aborted) {
          sendJson(res, !peer || peer.signal?.aborted ? 401 : 403, { error: '需要 DSH 宿主所有者权限' })
          return
        }
        if ((req.method ?? 'GET').toUpperCase() !== method) {
          sendJson(res, 405, { error: `Method ${req.method ?? 'UNKNOWN'} not allowed` })
          return
        }
        return handler(req, res, peer.signal)
      },
    }
    for (const prefix of ['/api/agy-acp', '/plugins/agy-acp']) {
      const dispose = webServer.register({ ...route, path: prefix + path })
      if (dispose) disposers.push(dispose)
    }
  }

  addRoute('GET', '/status', (_req, res) => {
    sendJson(res, 200, pool.getStatus())
  })

  addRoute('GET', '/review-models', async (req, res) => {
    let provider = ''
    try {
      const parsed = new URL(req.url ?? '/review-models', 'http://127.0.0.1')
      provider = (parsed.searchParams.get('provider') ?? '').trim()
    } catch {
      sendJson(res, 400, { error: '无效的查询参数' })
      return
    }
    if (!provider || provider === PROVIDER_ID) {
      const models = pool.getStatus().models.map(m => ({ id: m.value, name: m.name }))
      sendJson(res, 200, { ok: true, provider: PROVIDER_ID, models })
      return
    }
    if (!opts?.listReviewModels) {
      sendJson(res, 200, { ok: true, provider, models: [] })
      return
    }
    try {
      const models = await opts.listReviewModels(provider)
      if (!models) {
        sendJson(res, 404, { error: `未找到已注册的 Provider "${provider}"` })
        return
      }
      sendJson(res, 200, { ok: true, provider, models })
    } catch {
      sendJson(res, 502, { error: `获取 Provider "${provider}" 模型列表失败，可手动输入模型 ID` })
    }
  })

  addRoute('GET', '/events', (req, res, signal) => {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    })
    let cleaned = false
    let heartbeat: ReturnType<typeof setInterval> | undefined
    const cleanup = () => {
      if (cleaned) return
      cleaned = true
      signal?.removeEventListener('abort', revoke)
      if (heartbeat) {
        clearInterval(heartbeat)
        heartbeat = undefined
      }
      sseClients.delete(res)
      sseCleanups.delete(res)
      detachStatusListenerIfIdle()
    }
    const revoke = () => {
      cleanup()
      if (!res.writableEnded && !res.destroyed) {
        try { res.end() } catch { /* ignore */ }
      }
    }
    sseCleanups.set(res, cleanup)
    sseClients.add(res)
    attachStatusListener()
    res.once('close', cleanup)
    res.on('error', cleanup)
    req.once('close', cleanup)
    signal?.addEventListener('abort', revoke, { once: true })

    if (!res.writableEnded && !res.destroyed) {
      try {
        res.write(`event: status\ndata: ${JSON.stringify(pool.getStatus())}\n\n`)
      } catch {
        cleanup()
        return
      }
    }

    heartbeat = setInterval(() => {
      if (cleaned || res.writableEnded || res.destroyed) {
        cleanup()
        return
      }
      try {
        res.write(': keepalive\n\n')
      } catch {
        cleanup()
      }
    }, 25_000)
    heartbeat.unref?.()
  })

  addRoute('POST', '/config', async (req, res) => {
    if (!requireJsonContentType(req, res)) return
    let body: Record<string, unknown>
    try {
      body = await readJsonBody(req)
    } catch (err) {
      const status = err instanceof HttpInputError ? err.status : 400
      sendJson(res, status, { error: err instanceof Error ? err.message : '无效的 JSON 请求' })
      return
    }

    const validated = validateConfigPatchInput(body)
    if (!validated.ok) {
      sendJson(res, 400, { error: validated.error })
      return
    }

    const currentCfg = pool.getStatus().config
    const effectiveReviewProvider = validated.patch.autoReviewProvider ?? currentCfg.autoReviewProvider ?? ''
    const effectiveReviewModel = validated.patch.autoReviewModel ?? currentCfg.autoReviewModel ?? ''
    if (effectiveReviewProvider && effectiveReviewProvider !== PROVIDER_ID && !effectiveReviewModel) {
      sendJson(res, 400, { error: '选择外部自动审查 Provider 时请同时指定审查模型' })
      return
    }

    try {
      await pool.updateConfig(validated.patch)
      sendJson(res, 200, { ok: true, persisted: true, status: pool.getStatus() })
    } catch {
      sendJson(res, 500, { error: '配置写入磁盘失败，未应用更改' })
    }
  })

  addRoute('POST', '/config/reset', async (req, res) => {
    if (!requireJsonContentType(req, res)) return
    try {
      await readJsonBody(req)
    } catch (err) {
      const status = err instanceof HttpInputError ? err.status : 400
      sendJson(res, status, { error: err instanceof Error ? err.message : '无效的 JSON 请求' })
      return
    }
    try {
      await pool.resetConfig()
      sendJson(res, 200, { ok: true, status: pool.getStatus() })
    } catch {
      sendJson(res, 500, { error: '重置配置失败，请重试' })
    }
  })

  addRoute('POST', '/usage/reset', async (req, res) => {
    if (!requireJsonContentType(req, res)) return
    try {
      await readJsonBody(req)
    } catch (err) {
      sendJson(res, err instanceof HttpInputError ? err.status : 400, { error: '无效的 JSON 请求' })
      return
    }
    try {
      pool.resetUsageStats()
      sendJson(res, 200, { ok: true, status: pool.getStatus() })
    } catch {
      sendJson(res, 500, { error: '清空用量统计失败，请重试' })
    }
  })

  addRoute('POST', '/models/refresh', async (req, res) => {
    if (!requireJsonContentType(req, res)) return
    let accountId: string | undefined
    try {
      const body = await readJsonBody(req)
      if (Object.hasOwn(body, 'accountId')) {
        if (typeof body.accountId !== 'string' || !body.accountId.trim()) throw new HttpInputError(400, '请指定账号 ID')
        accountId = body.accountId.trim()
        const account = pool.getStatus().accounts.find(a => a.id === accountId)
        if (!account) throw new HttpInputError(404, '未找到该账号')
        if (!account.enabled) throw new HttpInputError(409, '账号已停用')
      }
    } catch (err) {
      const status = err instanceof HttpInputError ? err.status : 400
      sendJson(res, status, { error: err instanceof HttpInputError ? err.message : '无效的 JSON 请求', status: pool.getStatus() })
      return
    }
    try {
      if (accountId) await pool.refreshAccountModels(accountId)
      else await pool.forceRefreshModels()
      sendJson(res, 200, { ok: true, status: pool.getStatus() })
    } catch {
      const status = pool.getStatus()
      const blocked = status.accounts.find(a => a.id === accountId)?.modelCatalog?.failure?.reason === 'blocked'
      sendJson(res, blocked ? 409 : 502, { error: accountId ? '账号模型目录检测失败' : '模型目录刷新失败', status })
    }
  })

  addRoute('POST', '/sessions/reset', async (req, res) => {
    if (!requireJsonContentType(req, res)) return
    try {
      const body = await readJsonBody(req)
      const sessionKey = typeof body.sessionKey === 'string' && body.sessionKey ? body.sessionKey : undefined
      if (sessionKey) {
        await pool.closeSession(sessionKey)
        sendJson(res, 200, { ok: true, closed: 1, status: pool.getStatus() })
      } else {
        const closed = await pool.resetAllSessions()
        sendJson(res, 200, { ok: true, closed, status: pool.getStatus() })
      }
    } catch (err) {
      const status = err instanceof HttpInputError ? err.status : 400
      sendJson(res, status, { error: err instanceof Error ? err.message : String(err) })
    }
  })

  addRoute('POST', '/accounts/quota/refresh', async (req, res) => {
    if (!requireJsonContentType(req, res)) return
    let body: Record<string, unknown>
    try { body = await readJsonBody(req) } catch (err) {
      const status = err instanceof HttpInputError ? err.status : 400
      sendJson(res, status, { error: err instanceof Error ? err.message : '无效的 JSON 请求' })
      return
    }
    if (typeof body.accountId !== 'string' || !body.accountId.trim()) {
      sendJson(res, 400, { error: '请选择要刷新的账号' })
      return
    }
    const maxAgeMs =
      typeof body.maxAgeMs === 'number' && Number.isFinite(body.maxAgeMs) && body.maxAgeMs > 0
        ? Math.min(3_600_000, Math.max(1_000, Math.floor(body.maxAgeMs)))
        : undefined
    try {
      await pool.refreshAccountQuota(body.accountId, maxAgeMs ? { maxAgeMs } : undefined)
      sendJson(res, 200, { ok: true, status: pool.getStatus() })
    } catch (err) {
      // Never expose child stderr, slot paths, sandbox argv or inherited env values.
      if (err instanceof AccountQuotaError && err.verificationKind) {
        sendJson(res, err.status, {
          error: err.message,
          code: accountVerificationErrorCode(err.verificationKind),
          status: pool.getStatus(),
        })
        return
      }
      sendJson(res, err instanceof AccountQuotaError ? err.status : 503,
        { error: err instanceof AccountQuotaError ? err.message : '无法在对应账号的只读环境中查询配额' })
    }
  })

  addRoute('POST', '/accounts/cooldown/clear', async (req, res) => {
    if (!requireJsonContentType(req, res)) return
    try {
      const body = await readJsonBody(req)
      const accountId = typeof body.accountId === 'string' && body.accountId ? body.accountId : undefined
      pool.clearAccountCooldown(accountId)
      sendJson(res, 200, { ok: true, status: pool.getStatus() })
    } catch (err) {
      const status = err instanceof HttpInputError ? err.status : 400
      sendJson(res, status, { error: err instanceof Error ? err.message : String(err) })
    }
  })

  addRoute('POST', '/env/check', async (req, res) => {
    if (!requireJsonContentType(req, res)) return
    try {
      await readJsonBody(req)
    } catch (err) {
      const status = err instanceof HttpInputError ? err.status : 400
      sendJson(res, status, { error: err instanceof Error ? err.message : '无效的 JSON 请求' })
      return
    }
    if (!opts?.runEnvCheck) {
      sendJson(res, 501, { error: '当前运行环境不支持面板内环境检查' })
      return
    }
    try {
      const report = await opts.runEnvCheck()
      sendJson(res, 200, { ok: true, report, status: pool.getStatus() })
    } catch {
      sendJson(res, 500, { error: '环境检查未能完成，请稍后重试' })
    }
  })

  addRoute('POST', '/env/versions', async (req, res) => {
    if (!requireJsonContentType(req, res)) return
    try {
      const { force = false } = await readJsonBody(req)
      if (typeof force !== 'boolean') throw new HttpInputError(400, 'force 必须为布尔值')
      if (!opts?.checkVersions) {
        sendJson(res, 501, { error: '当前运行环境不支持版本检查' })
        return
      }
      const versions = await opts.checkVersions(force)
      sendJson(res, 200, { ok: true, versions })
    } catch (err) {
      if (err instanceof HttpInputError) sendJson(res, err.status, { error: err.message })
      else sendJson(res, 500, { error: '版本检查未能完成，请稍后重试' })
    }
  })

  addRoute('POST', '/env/install', async (req, res) => {
    if (!requireJsonContentType(req, res)) return
    let body: Record<string, unknown>
    try {
      body = await readJsonBody(req)
    } catch (err) {
      const status = err instanceof HttpInputError ? err.status : 400
      sendJson(res, status, { error: err instanceof Error ? err.message : '无效的 JSON 请求' })
      return
    }
    if (!opts?.startAgyInstall) {
      sendJson(res, 501, { error: '当前运行环境不支持一键安装' })
      return
    }
    const action = body.action === 'update' ? 'update' : 'install'
    const proxyUrl = typeof body.proxyUrl === 'string' ? body.proxyUrl : undefined
    try {
      const task = opts.startAgyInstall({ action, proxyUrl })
      sendJson(res, 200, { ok: true, task, status: pool.getStatus() })
    } catch (err) {
      const status = err instanceof EnvSetupError ? err.status : 500
      sendJson(res, status, { error: err instanceof EnvSetupError ? err.message : '无法启动安装任务，请稍后重试' })
    }
  })

  addRoute('POST', '/accounts/add', async (req, res) => {
    if (!requireJsonContentType(req, res)) return
    let body: Record<string, unknown>
    try {
      body = await readJsonBody(req)
    } catch (err) {
      const status = err instanceof HttpInputError ? err.status : 400
      sendJson(res, status, { error: err instanceof Error ? err.message : '无效的 JSON 请求' })
      return
    }
    if (!opts?.addAccount) {
      sendJson(res, 501, { error: '当前运行环境不支持控制台托管账号' })
      return
    }
    try {
      const account = await opts.addAccount(body)
      sendJson(res, 200, { ok: true, account, status: pool.getStatus() })
    } catch (err) {
      const status = err instanceof AccountStoreError ? err.status : 500
      sendJson(res, status, { error: err instanceof AccountStoreError ? err.message : '添加账号失败，请稍后重试' })
    }
  })

  addRoute('POST', '/accounts/select', async (req, res) => {
    if (!requireJsonContentType(req, res)) return
    try {
      const { accountId } = await readJsonBody(req)
      if (accountId !== null && typeof accountId !== 'string') throw new HttpInputError(400, '请指定账号 ID 或 null')
      if (!opts?.selectAccount) throw new HttpInputError(501, '当前运行环境不支持切换账号')
      const id = accountId?.trim() || null
      if (id !== null) {
        const account = pool.getStatus().accounts.find(a => a.id === id)
        if (!account) throw new AccountStoreError('未找到该账号', 404)
        if (!account.enabled) throw new AccountStoreError('账号已停用', 409)
      }
      await opts.selectAccount(id)
      sendJson(res, 200, { ok: true, status: pool.getStatus() })
    } catch (err) {
      if (err instanceof AccountStoreError || err instanceof HttpInputError) sendJson(res, err.status, { error: err.message })
      else sendJson(res, 500, { error: '切换账号失败，请稍后重试' })
    }
  })

  addRoute('POST', '/accounts/update', async (req, res) => {
    if (!requireJsonContentType(req, res)) return
    let body: Record<string, unknown>
    try {
      body = await readJsonBody(req)
    } catch (err) {
      const status = err instanceof HttpInputError ? err.status : 400
      sendJson(res, status, { error: err instanceof Error ? err.message : '无效的 JSON 请求' })
      return
    }
    if (!opts?.updateAccount) {
      sendJson(res, 501, { error: '当前运行环境不支持编辑账号' })
      return
    }
    try {
      await opts.updateAccount(body)
      sendJson(res, 200, { ok: true, status: pool.getStatus() })
    } catch (err) {
      const status = err instanceof AccountStoreError ? err.status : 500
      sendJson(res, status, { error: err instanceof AccountStoreError ? err.message : '更新账号失败，请稍后重试' })
    }
  })

  addRoute('POST', '/accounts/remove', async (req, res) => {
    if (!requireJsonContentType(req, res)) return
    let body: Record<string, unknown>
    try {
      body = await readJsonBody(req)
    } catch (err) {
      const status = err instanceof HttpInputError ? err.status : 400
      sendJson(res, status, { error: err instanceof Error ? err.message : '无效的 JSON 请求' })
      return
    }
    if (!opts?.removeAccount) {
      sendJson(res, 501, { error: '当前运行环境不支持删除账号' })
      return
    }
    if (typeof body.accountId !== 'string' || !body.accountId.trim()) {
      sendJson(res, 400, { error: '请指定要删除的账号 ID' })
      return
    }
    try {
      await opts.removeAccount(body.accountId, { purgeData: body.purgeData === true })
      sendJson(res, 200, { ok: true, status: pool.getStatus() })
    } catch (err) {
      const status = err instanceof AccountStoreError ? err.status : 500
      sendJson(res, status, { error: err instanceof AccountStoreError ? err.message : '删除账号失败，请稍后重试' })
    }
  })

  addRoute('POST', '/accounts/login/start', async (req, res) => {
    if (!requireJsonContentType(req, res)) return
    let body: Record<string, unknown>
    try {
      body = await readJsonBody(req)
    } catch (err) {
      const status = err instanceof HttpInputError ? err.status : 400
      sendJson(res, status, { error: err instanceof Error ? err.message : '无效的 JSON 请求' })
      return
    }
    if (!opts?.startAccountLogin) {
      sendJson(res, 501, { error: '当前运行环境不支持面板内引导登录' })
      return
    }
    try {
      const input = loginInput(body)
      if (input.authMethod === 'oauth-business') throw new AccountLoginError(ENTERPRISE_WEB_LOGIN_DISABLED, 409)
      const login = await opts.startAccountLogin(input)
      sendJson(res, 200, { ok: true, login, status: pool.getStatus() })
    } catch (err) {
      const status =
        err instanceof AccountLoginError || err instanceof AccountStoreError ? err.status : 502
      sendJson(res, status, {
        error:
          err instanceof AccountLoginError || err instanceof AccountStoreError
            ? err.message
            : '无法启动账号登录流程，请检查 agy CLI 是否已安装',
        status: pool.getStatus(),
      })
    }
  })

  for (const endpoint of ['submit','code']) addRoute('POST', `/accounts/login/${endpoint}`, async (req, res) => {
    if (!requireJsonContentType(req, res)) return
    let body: Record<string, unknown>
    try {
      body = await readJsonBody(req)
    } catch (err) {
      const status = err instanceof HttpInputError ? err.status : 400
      sendJson(res, status, { error: err instanceof Error ? err.message : '无效的 JSON 请求' })
      return
    }
    if (!opts?.submitAccountLoginCode) {
      sendJson(res, 501, { error: '当前运行环境不支持提交登录授权码' })
      return
    }
    if (typeof body.loginId !== 'string' || !body.loginId.trim()) {
      sendJson(res, 400, { error: '缺少登录会话标识，请重新发起登录' })
      return
    }
    if (typeof body.code !== 'string') {
      sendJson(res, 400, { error: '请粘贴 Google 授权码或回调网址' })
      return
    }
    try {
      const version = body.stepVersion
      if (version !== undefined && (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0)) {
        throw new AccountLoginError('无效的登录步骤版本', 400)
      }
      const login = await opts.submitAccountLoginCode(body.loginId.trim(), body.code, version)
      sendJson(res, 200, { ok: true, login, status: pool.getStatus() })
    } catch (err) {
      const status = err instanceof AccountLoginError ? err.status : 502
      sendJson(res, status, {
        error: err instanceof AccountLoginError ? err.message : '登录验证失败，请重试',
        status: pool.getStatus(),
      })
    }
  })

  addRoute('GET', '/accounts/login/active', (_req, res) => {
    const login = opts?.getActiveLogin?.() ?? null
    sendJson(res, 200, { ok: true, login, status: pool.getStatus() })
  })

  addRoute('GET','/accounts/login/state',(req,res) => {
    const loginId = new URL(req.url ?? '/', 'http://localhost').searchParams.get('loginId')
    const login = loginId && opts?.getPrivateLogin?.(loginId)
    sendJson(res, login ? 200 : 404, login ? {ok:true,login,status:pool.getStatus()} : {error:'登录会话不存在'})
  })

  for (const endpoint of ['login/step','manual-login/prepare','refresh-auth']) addRoute('POST',`/accounts/${endpoint}`, async (req,res) => {
    if (!requireJsonContentType(req,res)) return
    try {
      const body = await readJsonBody(req)
      let result = {}
      if (endpoint === 'login/step') throw new AccountLoginError(ENTERPRISE_WEB_LOGIN_DISABLED, 410)
      if (endpoint === 'manual-login/prepare' && opts?.prepareManualLogin) {
        result = opts.prepareManualLogin(loginInput(body))
      } else if (endpoint === 'refresh-auth' && opts?.refreshAuth) {
        if (typeof body.accountId !== 'string' || !ACCOUNT_ID_RE.test(body.accountId)) throw new AccountLoginError('账号 ID 无效')
        if (body.source !== undefined && body.source !== 'current') throw new AccountLoginError('无效的认证刷新来源')
        await opts.refreshAuth(body.accountId,body.source)
      } else { sendJson(res,501,{error:'此环境不支持该操作'}); return }
      sendJson(res,200,{ok:true,...result,status:pool.getStatus()})
    } catch (err) {
      if (err instanceof AccountLoginError || err instanceof AccountStoreError || err instanceof HttpInputError) sendJson(res,err.status,{error:err.message})
      else sendJson(res,502,{error:'操作未完成，请检查隔离登录环境'})
    }
  })

  addRoute('POST', '/accounts/login/cancel', async (req, res) => {
    if (!requireJsonContentType(req, res)) return
    let body: Record<string, unknown>
    try {
      body = await readJsonBody(req)
    } catch (err) {
      const status = err instanceof HttpInputError ? err.status : 400
      sendJson(res, status, { error: err instanceof Error ? err.message : '无效的 JSON 请求' })
      return
    }
    if (body.loginId !== undefined && typeof body.loginId !== 'string') {
      sendJson(res, 400, { error: '登录会话标识格式无效' })
      return
    }
    const loginId = typeof body.loginId === 'string' && body.loginId.trim() ? body.loginId.trim() : undefined
    opts?.cancelAccountLogin?.(loginId)
    sendJson(res, 200, { ok: true, status: pool.getStatus() })
  })

  return () => {
    if (listeningPoolStatus) {
      pool.off('statusDirty', markStatusDirty)
      listeningPoolStatus = false
    }
    clearPendingBroadcast()
    for (const res of [...sseClients]) {
      sseCleanups.get(res)?.()
      if (!res.writableEnded && !res.destroyed) {
        try {
          res.end()
        } catch {
          // ignore
        }
      }
    }
    sseClients.clear()
    sseCleanups.clear()
    for (const d of disposers) d()
  }
}
