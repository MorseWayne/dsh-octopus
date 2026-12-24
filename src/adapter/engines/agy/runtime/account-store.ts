import { createHash, randomUUID } from 'node:crypto'
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  ACCOUNT_ID_RE,
  DEFAULT_ACCOUNT_ID,
  MAX_ACCOUNT_LABEL_LEN,
  slugifyAccountId,
  slugifyEmailToAccountId,
  validateManagedAccountCreateInput,
  validateManagedAccountUpdateInput,
  validateProxyUrl, validateGcpProjectId, validateGcpLocation,
} from '../../../../core/agy-account-validation.ts'
import { sanitizeDiagnosticText } from '../../../../core/agy-sanitize.ts'
import type { AccountAuthMethod, AccountAuthMetadata, AccountVerificationStatus, AccountAuthStatus, AccountProfileConfig, ManagedAccountRecord } from '../../../../core/agy-types.ts'
import {
  AGY_CLI_STORE, InvalidInstallationIdError, assertIndependentAccountHome, ensureInstallationId, readInstallationId,
  withManagedDirectory, withPreservedInstallationId,
} from './account-installation-id.ts'
import {
  OAUTH_TOKENS, OAUTH_STORES, UNIFIED_SESSION, UNIFIED_TOKEN, oauthRevision, readCliSettings, readSelectedOAuth,
} from './account-credentials.ts'
import { replaceAuthLeaves, type AuthLeaf } from './account-auth-transaction.ts'
import { fetchViaEnvProxy } from './env-http-fetch.ts'
import { readAgyEnv } from '../../../shared/agy-env.ts'

const MAX_ACCOUNTS_FILE_BYTES = 128 * 1024
const MAX_MANAGED_ACCOUNTS = 32
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/
const PENDING_ID_RE = /^[a-z0-9][a-z0-9_-]{0,48}$/
const PENDING_DIR_PREFIX = '.pending-'
const BACKUP_DIR_RE = /^\.backup-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const STALE_PENDING_MS = 60 * 60_000
const STALE_BACKUP_MS = 7 * 24 * 60 * 60_000
const EMAIL_CANDIDATE_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g
const GOOGLE_USERINFO_URL = 'https://www.googleapis.com/oauth2/v2/userinfo'
/** Sentinel value that instructs `agy` >= 1.5 to use isolated file-backed OAuth tokens instead of the shared OS keyring. */
export const MANAGED_ACCOUNT_SSH_SENTINEL = '127.0.0.1 0 127.0.0.1 0'

export class AccountStoreError extends Error {
  readonly status: number
  constructor(message: string, status = 400) {
    super(message)
    this.status = status
  }
}

export interface AccountStoreOptions {
  filePath?: string
  accountsRootDir?: string
  backupRetentionMs?: number | undefined
  log?: ((msg: string) => void) | undefined
}

interface PendingAccountOptions {
  targetAccountId?: string | undefined
  authMethod?: AccountAuthMethod | undefined
  gcpProjectId?: string | undefined
  gcpLocation?: string | undefined
  label?: string | undefined
  pendingId: string
  email?: string | undefined
  name?: string
  proxyUrl?: string | undefined
  reservedHostIds?: ReadonlySet<string>
}

interface PersistedAccountsPayload {
  version: 1
  preferredAccountId?: string | null | undefined
  accounts: ManagedAccountRecord[]
}

export function resolveAccountStorePath(explicitPath?: string): string {
  const candidate = explicitPath?.trim() || readAgyEnv('ACCOUNTS_PATH')
  if (candidate) {
    if (CONTROL_CHAR_RE.test(candidate)) throw new Error('Invalid accounts store path')
    return path.resolve(candidate)
  }
  return path.join(os.homedir(), '.dsh', 'agy-acp', 'accounts.json')
}

export function resolveManagedAccountsRootDir(explicitRoot?: string, storeFilePath?: string): string {
  if (explicitRoot?.trim()) {
    if (CONTROL_CHAR_RE.test(explicitRoot)) throw new Error('Invalid accounts root directory')
    return path.resolve(explicitRoot.trim())
  }
  const baseDir = storeFilePath ? path.dirname(storeFilePath) : path.join(os.homedir(), '.dsh', 'agy-acp')
  return path.join(baseDir, 'accounts')
}

/**
 * Inspects whether a given account HOME has a valid local OAuth token file written by `agy`.
 * Never returns or logs token material — only reports boolean login readiness.
 */
export function hasLocalOAuthTokenFile(accountHome: string, expected?: AccountAuthMethod): boolean {
  return readAccountAuthFromHome(accountHome, expected).authStatus === 'logged_in'
}

function metadata(record: Record<string, unknown>): AccountAuthMetadata {
  const project = validateGcpProjectId(record.gcpProjectId), location = validateGcpLocation(record.gcpLocation)
  return { authMethod: record.authMethod === 'oauth-personal' || record.authMethod === 'oauth-business' ? record.authMethod : undefined,
    gcpProjectId: project.ok ? project.value : undefined, gcpLocation: location.ok ? location.value : undefined,
    userTier: cleanIdentityField(record.userTier), tierDisplayName: cleanIdentityField(record.tierDisplayName),
    authVerification: record.authVerification === 'verified' || record.authVerification === 'local_only' || record.authVerification === 'unverified' ? record.authVerification : undefined }
}

export function readAccountAuthFromHome(home: string, expected?: AccountAuthMethod): AccountAuthMetadata & { email?: string | undefined; authStatus: AccountAuthStatus } {
  const candidate = firstValidCredential(home, expected)
  if (!candidate) return {authMethod:expected, authStatus:'not_logged_in'}
  return candidate.metadata
}

export function credentialEmail({ root, token }: NonNullable<ReturnType<typeof readSelectedOAuth>>) {
  return cleanEmail(root.id_token_email) ?? cleanEmail(token.id_token_email) ?? cleanEmail(root.email) ?? cleanEmail(token.email)
    ?? cleanEmail(decodeJwtPayload(token.id_token ?? root.id_token)?.email)
}

// Compare only known identity fields after native session selection. Explicit
// login and takeover read the new identity without binding it to the old record.
export function matchesManagedIdentity(profile: AccountProfileConfig | undefined, actual: Pick<AccountProfileConfig, 'email' | 'gcpProjectId'>) {
  if (profile?.source !== 'managed') return true
  const email = cleanEmail(profile.email)
  if (email && actual.email && email.toLowerCase() !== actual.email.toLowerCase()) return false
  const project = validateGcpProjectId(profile.gcpProjectId)
  return !project.ok || !actual.gcpProjectId || project.value === actual.gcpProjectId
}

function firstValidCredential(home:string, expected?:AccountAuthMethod) {
  const selected = readSelectedOAuth(home)
  if (!selected) return
  const {root} = selected
  const business = root.auth_method === 'gcp'
  if (!business && root.auth_method !== undefined && root.auth_method !== 'consumer') return undefined
  const authMethod = business ? 'oauth-business' : 'oauth-personal'
  if (expected && expected !== authMethod) return
  const settings = business ? readCliSettings(home) : undefined
  const gcp = settings?.gcp as Record<string,unknown> | undefined
  const project = validateGcpProjectId(root.project_id), userTier = cleanIdentityField(root.user_tier)
  if (business && !project.ok && !userTier) return undefined
  return {...selected, metadata:{ ...metadata({authMethod, gcpProjectId: business ? root.project_id || gcp?.project : undefined, gcpLocation:business ? root.region || gcp?.location : undefined,
    userTier, tierDisplayName:root.tier_display_name}), email:credentialEmail(selected),
    authStatus:'logged_in' as const }}
}

type Credential = NonNullable<ReturnType<typeof firstValidCredential>>

/** Return only the validated layout, never the credential material. */
export function accountCredentialLayout(home: string, expected?: AccountProfileConfig | AccountAuthMethod) {
  const profile = typeof expected === 'string' ? undefined : expected
  const credential = firstValidCredential(home, typeof expected === 'string' ? expected : profile?.authMethod)
  if (!credential || !matchesManagedIdentity(profile, credential.metadata)) return
  const { store, name, session } = credential
  return { store, name, hasSession: session !== undefined }
}

function missingSession(home: string, credential: Credential): AuthLeaf[] {
  if (credential.name !== UNIFIED_TOKEN || credential.session !== undefined) return []
  return [{ dir: path.join(home, '.gemini', credential.store), name: UNIFIED_SESSION, bytes: Buffer.alloc(0) }]
}

/** A fresh HOME already contains its selected files. For re-login, install the same
 * names in the same store and retire stale auth leaves in both stores atomically. */
function credentialLeaves(home: string, credential: Credential, fresh: boolean): AuthLeaf[] {
  const leaves: AuthLeaf[] = []
  for (const store of OAUTH_STORES) {
    const dir = path.join(home, '.gemini', store)
    for (const name of OAUTH_TOKENS) {
      const selected = store === credential.store && name === credential.name
      if (!fresh || !selected) leaves.push({ dir, name, json: selected ? credential.root : undefined })
    }
    if (store !== credential.store || credential.name !== UNIFIED_TOKEN) leaves.push({ dir, name: UNIFIED_SESSION })
    else if (fresh) leaves.push(...missingSession(home, credential))
    else leaves.push({ dir, name: UNIFIED_SESSION, bytes: credential.session ?? Buffer.alloc(0) })
    const methodId = credential.metadata.authMethod
    const active = store === (methodId === 'oauth-business' ? AGY_CLI_STORE : credential.store)
    if (!fresh || !active) leaves.push({ dir: path.join(dir, 'cache'), name: 'acp-auth-state.json', json: active ? {methodId} : undefined })
  }
  return leaves
}

function credentialFingerprint(credential: ReturnType<typeof firstValidCredential>): string | undefined {
  return credential && createHash('sha256').update(JSON.stringify(credential)).digest('hex')
}

export function inspectAccountAuthStatus(profile: AccountProfileConfig): AccountAuthStatus {
  if (!profile.homeDir) return 'unknown'
  return accountCredentialLayout(profile.homeDir, profile) ? 'logged_in' : 'not_logged_in'
}

export interface DetectedGoogleIdentity {
  email?: string | undefined
  name?: string
}

function cleanIdentityField(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  if (CONTROL_CHAR_RE.test(raw)) return undefined
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > MAX_ACCOUNT_LABEL_LEN) return undefined
  return trimmed
}

function cleanEmail(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || CONTROL_CHAR_RE.test(raw)) return undefined
  const trimmed = raw.trim()
  return trimmed.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed) ? trimmed : undefined
}

function decodeJwtPayload(jwt: unknown): Record<string, unknown> | null {
  if (typeof jwt !== 'string') return null
  const parts = jwt.split('.')
  if (parts.length !== 3 || !parts[1]) return null
  try {
    const json = Buffer.from(parts[1], 'base64url').toString('utf8')
    const parsed = JSON.parse(json) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    return parsed as Record<string, unknown>
  } catch {
    return null
  }
}

function extractEmailFromCliOutput(rawOutput: string | undefined): string | undefined {
  if (!rawOutput) return undefined
  // Strip OAuth URLs first so query parameters cannot yield false matches.
  const withoutUrls = rawOutput.replace(/https?:\/\/\S+/gi, ' ')
  const matches = withoutUrls.match(EMAIL_CANDIDATE_RE)
  if (!matches) return undefined
  for (const candidate of matches) {
    const clean = cleanEmail(candidate.toLowerCase())
    if (clean) return clean
  }
  return undefined
}

/**
 * Best-effort detection of the signed-in Google account's email / display name from an isolated
 * account HOME after `agy acp --login` completes. Never logs or returns raw OAuth tokens and never throws.
 */
export async function detectAccountIdentityFromHome(
  accountHome: string,
  opts?: {
    env?: NodeJS.ProcessEnv | undefined
    outputText?: string
    fetcher?: typeof fetchViaEnvProxy
  },
): Promise<DetectedGoogleIdentity> {
  let email: string | undefined
  let name: string | undefined
  let accessToken: string | undefined

  const selected = firstValidCredential(accountHome, 'oauth-personal')
  if (!selected) return {}
  const { root, token } = selected
  email = selected.metadata.email
  name = cleanIdentityField(root.name) ?? cleanIdentityField(token.name)
  name ??= cleanIdentityField(decodeJwtPayload(token.id_token ?? root.id_token)?.name)
  if (!email && typeof token.access_token === 'string') accessToken = token.access_token.trim()

  if (!email) {
    email = extractEmailFromCliOutput(opts?.outputText)
  }

  if (!email && accessToken) {
    const fetcher = opts?.fetcher ?? fetchViaEnvProxy
    const routeEnv: NodeJS.ProcessEnv = {}
    if (opts?.env) {
      for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy']) {
        if (opts.env[key] !== undefined) routeEnv[key] = opts.env[key]
      }
    }
    try {
      const res = await fetcher({
        url: GOOGLE_USERINFO_URL,
        method: 'GET',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/json',
        },
        env: routeEnv,
        timeoutMs: 4_000,
      })
      if (res.statusCode >= 200 && res.statusCode < 300 && res.body) {
        const info = JSON.parse(res.body) as unknown
        if (info && typeof info === 'object' && !Array.isArray(info)) {
          const rec = info as Record<string, unknown>
          email = cleanEmail(rec.email)
          name = name ?? cleanIdentityField(rec.name)
        }
      }
    } catch {
      // ignore network failure; fallback naming handles it cleanly
    }
  }

  return {
    ...(email ? { email } : {}),
    ...(name ? { name } : {}),
  }
}

/**
 * Atomic, 0600-protected JSON persistence for console-managed isolated multi-account profiles.
 * Managed account homes are strictly confined under `<accountsRootDir>/<accountId>`.
 */
export class AccountStore {
  readonly filePath: string
  readonly accountsRootDir: string
  private accounts: ManagedAccountRecord[] = []
  private preferredAccountId: string | null = null
  private loaded = false
  private readonly backupRetentionMs: number
  private readonly log?: ((msg: string) => void) | undefined

  constructor(opts: AccountStoreOptions = {}) {
    this.log = opts.log
    this.backupRetentionMs =
      typeof opts.backupRetentionMs === 'number' && Number.isFinite(opts.backupRetentionMs) && opts.backupRetentionMs >= 0
        ? opts.backupRetentionMs
        : STALE_BACKUP_MS
    let resolvedFile: string
    try {
      resolvedFile = resolveAccountStorePath(opts.filePath)
    } catch {
      this.log?.('invalid accounts store path; using default path')
      resolvedFile = path.join(os.homedir(), '.dsh', 'agy-acp', 'accounts.json')
    }
    this.filePath = resolvedFile
    this.accountsRootDir = resolveManagedAccountsRootDir(opts.accountsRootDir, this.filePath)
  }

  load(hostAccountIds: ReadonlySet<string> = new Set()): { accounts: ManagedAccountRecord[] } {
    this.loaded = true
    this.preferredAccountId = null
    this.accounts = []
    let stat: ReturnType<typeof statSync>
    try {
      stat = statSync(this.filePath)
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code
      if (code !== 'ENOENT') {
        this.log?.(`account store stat warning: ${sanitizeDiagnosticText(String(err), 160)}`)
      } else {
        this.cleanupStaleHomes(new Set())
      }
      return { accounts: [] }
    }

    if (!stat.isFile() || stat.size > MAX_ACCOUNTS_FILE_BYTES) {
      this.log?.('account store invalid or oversized; falling back to empty list')
      return { accounts: [] }
    }

    try {
      const raw = readFileSync(this.filePath, 'utf8')
      const parsed = JSON.parse(raw) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { accounts: [] }
      }
      const root = parsed as Record<string, unknown>
      const rawList = Array.isArray(root.accounts) ? root.accounts : []
      const seen = new Set<string>()
      const valid: ManagedAccountRecord[] = []
      for (const item of rawList) {
        if (!item || typeof item !== 'object' || Array.isArray(item)) continue
        const rec = item as Record<string, unknown>
        const id = typeof rec.id === 'string' ? rec.id.trim().toLowerCase() : ''
        if (!id || id === DEFAULT_ACCOUNT_ID || !ACCOUNT_ID_RE.test(id) || seen.has(id)) continue
        const label = typeof rec.label === 'string' && rec.label.trim() ? rec.label.trim().slice(0, 64) : id
        const enabled = typeof rec.enabled === 'boolean' ? rec.enabled : true
        const proxyChecked = validateProxyUrl(rec.proxyUrl)
        const proxyUrl = proxyChecked.ok && proxyChecked.value ? proxyChecked.value : undefined
        const now = Date.now()
        const createdAt = typeof rec.createdAt === 'number' && Number.isFinite(rec.createdAt) ? rec.createdAt : now
        const updatedAt = typeof rec.updatedAt === 'number' && Number.isFinite(rec.updatedAt) ? rec.updatedAt : createdAt
        seen.add(id)
        const email = cleanEmail(rec.email) ?? cleanEmail(rec.label)
        valid.push({ ...metadata(rec), ...(rec.pendingManualAdd === true ? {pendingManualAdd:true} : {}), ...(rec.authStatus === 'logged_in' || rec.authStatus === 'not_logged_in' ? {authStatus:rec.authStatus} : {}), id, label, enabled, ...(email ? { email } : {}), ...(proxyUrl ? { proxyUrl } : {}), createdAt, updatedAt })
        if (valid.length >= MAX_MANAGED_ACCOUNTS) break
      }
      this.accounts = valid
      const preferred = root.preferredAccountId
      // Legacy `default` meant the implicit machine account unless the host explicitly supplied it.
      // Ignore the obsolete preference in memory; drop it on the next actual store mutation.
      if (typeof preferred === 'string' && preferred.trim() && !CONTROL_CHAR_RE.test(preferred) &&
        (preferred !== DEFAULT_ACCOUNT_ID || hostAccountIds.has(preferred))) {
        this.preferredAccountId = preferred
      }
      if (Array.isArray(root.accounts) && rawList.length === valid.length) this.cleanupStaleHomes(seen)
      return { accounts: this.listManaged() }
    } catch (err) {
      this.log?.(`account store parse warning: ${sanitizeDiagnosticText(String(err), 160)}`)
      this.accounts = []
      return { accounts: [] }
    }
  }

  private ensureLoaded(): void {
    if (!this.loaded) this.load()
  }

  private persist(
    nextAccounts: ManagedAccountRecord[],
    nextPreferred = this.preferredAccountId,
  ): void {
    const dir = path.dirname(this.filePath)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const tmpPath = path.join(dir, `.accounts.${process.pid}.${randomUUID().slice(0, 8)}.tmp`)
    const payload: PersistedAccountsPayload = {
      version: 1,
      preferredAccountId: nextPreferred,
      accounts: nextAccounts,
    }
    const content = JSON.stringify(payload, null, 2) + '\n'
    try {
      writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600, flag: 'wx' })
      renameSync(tmpPath, this.filePath)
    } catch (err) {
      try {
        rmSync(tmpPath, { force: true })
      } catch {
        // ignore
      }
      throw err
    }
    this.accounts = nextAccounts
    this.preferredAccountId = nextPreferred
  }

  listManaged(): ManagedAccountRecord[] {
    this.ensureLoaded()
    return this.accounts.map((a) => ({ ...a }))
  }

  getPreferredAccountId(): string | null {
    this.ensureLoaded()
    return this.preferredAccountId
  }

  setPreferredAccount(accountId: string | null, validIds?: ReadonlySet<string>): string | null {
    this.ensureLoaded()
    if (accountId !== null) {
      const managed = this.accounts.find(a => a.id === accountId)
      if (validIds ? !validIds.has(accountId) : !managed) {
        throw new AccountStoreError('未找到该账号', 404)
      }
      if (managed?.enabled === false) {
        throw new AccountStoreError('账号已停用', 409)
      }
    }
    if (this.preferredAccountId !== accountId) this.persist(this.accounts, accountId)
    return accountId
  }

  resolveManagedAccountHome(id: string): string {
    const clean = id.trim().toLowerCase()
    if (!ACCOUNT_ID_RE.test(clean) || clean === DEFAULT_ACCOUNT_ID) {
      throw new AccountStoreError('无效的托管账号 ID', 400)
    }
    const root = path.resolve(this.accountsRootDir)
    const target = path.resolve(root, clean)
    if (!target.startsWith(root + path.sep)) {
      throw new AccountStoreError('账号隔离目录越界，已拒绝操作', 400)
    }
    return target
  }

  ensureManagedAccountHome(id: string): string {
    return this.prepareOAuthHome(this.resolveManagedAccountHome(id), true)
  }

  resolvePendingAccountHome(pendingId: string): string {
    const clean = pendingId.trim().toLowerCase()
    if (!PENDING_ID_RE.test(clean)) {
      throw new AccountStoreError('无效的临时登录目录标识', 400)
    }
    const root = path.resolve(this.accountsRootDir)
    const target = path.resolve(root, `${PENDING_DIR_PREFIX}${clean}`)
    if (!target.startsWith(root + path.sep)) {
      throw new AccountStoreError('临时登录目录越界，已拒绝操作', 400)
    }
    return target
  }

  /** Fresh empty cwd: never load project-local CLI rules, or carry a helper's files into a committed HOME. */
  createLoginWorkspace(): { cwd: string; cleanup: () => void } {
    const prefix = `${PENDING_DIR_PREFIX}cwd-`
    const name = withManagedDirectory(this.accountsRootDir, this.accountsRootDir, true, root =>
      path.basename(mkdtempSync(path.join(root, prefix))))
    if (!name) throw new AccountStoreError('无法建立隔离登录工作目录', 409)
    const cwd = path.join(this.accountsRootDir, name)
    let cleaned = false
    return { cwd, cleanup: () => {
      if (cleaned) return
      cleaned = true
      // mkdtemp suffixes are case-sensitive, unlike account IDs. Anchor to the trusted parent.
      try { withManagedDirectory(this.accountsRootDir, this.accountsRootDir, false, root =>
        rmSync(path.join(root, name), { recursive: true, force: true })) } catch { /* stale pending cleanup can retry */ }
    } }
  }

  preparePendingAccountHome(pendingId: string): string {
    return this.prepareOAuthHome(this.resolvePendingAccountHome(pendingId))
  }

  private prepareOAuthHome(home: string, initialize = false): string {
    try {
      assertIndependentAccountHome(home)
      withManagedDirectory(this.accountsRootDir, path.join(home, '.gemini', 'antigravity-acp'), true, () => {})
      withManagedDirectory(this.accountsRootDir, path.join(home, '.gemini', AGY_CLI_STORE), true, store => {
        if (initialize) ensureInstallationId(store)
      })
      return home
    } catch (err) {
      if (err instanceof InvalidInstallationIdError) throw new AccountStoreError(err.message, 409)
      throw new AccountStoreError('无法安全初始化托管账号目录及安装标识', 409)
    }
  }

  cleanupPendingAccountHome(pendingId: string): void {
    try {
      const target = this.resolvePendingAccountHome(pendingId)
      const realRoot = realpathSync(this.accountsRootDir)
      const info = lstatSync(target)
      if (!info.isSymbolicLink() && info.isDirectory() && realpathSync(target).startsWith(realRoot + path.sep)) {
        rmSync(target, { recursive: true, force: true })
      }
    } catch {
      // ignore missing or already-removed pending home
    }
  }

  private cleanupStaleHomes(liveAccountIds: ReadonlySet<string>): void {
    const now = Date.now()
    const manualPrefix = `${PENDING_DIR_PREFIX}manual-`
    try {
      assertIndependentAccountHome(this.accountsRootDir)
      withManagedDirectory(this.accountsRootDir, this.accountsRootDir, false, root => {
        let backups = 0
        let manual = 0
        for (const entry of readdirSync(root)) {
          const isBackup = BACKUP_DIR_RE.test(entry)
          const isManual = entry.startsWith(manualPrefix)
          if (isManual) {
            // Manual login belongs to a user-owned terminal and can outlive a restart.
            const id = entry.slice(manualPrefix.length)
            if (!ACCOUNT_ID_RE.test(id) || liveAccountIds.has(id)) continue
          } else if (!isBackup && (!entry.startsWith(PENDING_DIR_PREFIX) || !PENDING_ID_RE.test(entry.slice(PENDING_DIR_PREFIX.length)))) continue
          const full = path.join(root, entry)
          const retention = isBackup || isManual ? this.backupRetentionMs : STALE_PENDING_MS
          try {
            const info = lstatSync(full)
            if (!info.isDirectory() || info.mtimeMs >= now - retention) continue
            rmSync(full, { recursive: true, force: true })
            if (isBackup) backups++
            if (isManual) manual++
          } catch { /* Leave unreadable or concurrently moved entries alone. */ }
        }
        if (backups) this.log?.(`reclaimed ${backups} expired AGY account backup(s)`)
        if (manual) this.log?.(`reclaimed ${manual} orphaned manual-login staging area(s)`)
      })
    } catch { /* Never follow a redirected or unsafe account root during maintenance. */ }
  }

  /**
   * Commits a successfully signed-in pending isolated HOME into a first-class managed account.
   * Automatically derives label & unique ID from the detected Google email/name (or sequential fallback).
   */
  commitPendingAccount(opts: PendingAccountOptions): ManagedAccountRecord {
    return this.commitPending(opts)
  }

  guardManagedLogin(id: string) {
    this.ensureLoaded()
    return this.guardTargetRevision(() => this.accounts.find(a => a.id === id))
  }

  private guardTargetRevision(lookup: () => ManagedAccountRecord | undefined) {
    const target = lookup()
    // Store mutations replace just the affected record. Also watch both on-disk token stores
    // for an external/native refresh that did not change the manifest. Unrelated accounts may proceed.
    const credentials = () => target && oauthRevision(this.resolveManagedAccountHome(target.id))
    const before = credentials()
    return () => {
      if (lookup() !== target || credentials() !== before) throw new AccountStoreError('目标账号在登录或核验期间已更改，原账号未覆盖，请重试', 409)
    }
  }

  /** Stage native auth settings and bind the proof to the credential actually committed.
   * Nothing in the target HOME or manifest is changed across the await. */
  async verifyAndCommitPendingEnterprise<T>(opts: PendingAccountOptions, signal: AbortSignal,
    verify: (pendingHome: string, signal: AbortSignal) => Promise<T>) {
    signal.throwIfAborted()
    const home = this.resolvePendingAccountHome(opts.pendingId)
    assertIndependentAccountHome(home)
    const credential = firstValidCredential(home, 'oauth-business')
    if (!credential) throw new AccountStoreError('未找到完整的企业登录凭据，账号未保存', 409)
    const local = credential.metadata
    replaceAuthLeaves(this.accountsRootDir, [
      ...missingSession(home, credential),
      ...this.businessSettings(home, { ...local, gcpProjectId: local.gcpProjectId ?? opts.gcpProjectId,
        gcpLocation: local.gcpLocation ?? opts.gcpLocation ?? 'global' }),
    ], () => {})
    const revision = oauthRevision(home)
    const proof = credentialFingerprint(firstValidCredential(home, 'oauth-business'))
    if (!proof) throw new AccountStoreError('企业登录凭据已更改，请重试', 409)
    this.ensureLoaded()
    const lookup = () => this.pendingTarget(opts.targetAccountId, local.email ?? cleanEmail(opts.email), 'oauth-business', local.gcpProjectId ?? opts.gcpProjectId)
    if (opts.targetAccountId && !lookup()) throw new AccountStoreError('目标账号不存在', 404)
    const assertUnchanged = this.guardTargetRevision(lookup)
    const catalog = await verify(home, signal)
    signal.throwIfAborted()
    assertUnchanged()
    if (revision !== oauthRevision(home)) throw new AccountStoreError('企业登录凭据在核验期间已更改，账号未保存', 409)
    return { account: this.commitPending({ ...opts, authMethod: 'oauth-business' }, proof), catalog }
  }

  private pendingTarget(id: string | undefined, email: string | undefined, method: AccountAuthMethod, project?: string) {
    if (id) return this.accounts.find(a => a.id === id)
    return email ? this.accounts.find(a => (a.email ?? a.label).toLowerCase() === email.toLowerCase() &&
      (a.authMethod ?? 'oauth-personal') === method && a.gcpProjectId === project) : undefined
  }

  private commitPending(opts: PendingAccountOptions, proof?: string): ManagedAccountRecord {
    this.ensureLoaded()
    const pendingHome = this.resolvePendingAccountHome(opts.pendingId)
    const proxyChecked = validateProxyUrl(opts.proxyUrl)
    if (!proxyChecked.ok) {
      throw new AccountStoreError(proxyChecked.error, 400)
    }

    assertIndependentAccountHome(pendingHome)
    const credential = firstValidCredential(pendingHome, opts.authMethod)
    if (proof && proof !== credentialFingerprint(credential)) throw new AccountStoreError('企业登录凭据在核验期间已更改，账号未保存', 409)
    if (!credential) throw new AccountStoreError('未找到对应登录方式的完整隔离凭据，原账号未更改',409)
    const local = credential.metadata
    if (local.authMethod === 'oauth-business') {
      local.gcpProjectId ??= opts.gcpProjectId
      local.gcpLocation ??= opts.gcpLocation ?? 'global'
    }
    const email = local.email ?? cleanEmail(opts.email)
    const authMethod = local.authMethod ?? opts.authMethod ?? 'oauth-personal'
    const existing = this.pendingTarget(opts.targetAccountId, email, authMethod, local.gcpProjectId)
    if (opts.targetAccountId && !existing) throw new AccountStoreError('目标账号不存在',404)
    if (existing && opts.reservedHostIds?.has(existing.id)) throw new AccountStoreError('账号 ID 与宿主配置冲突', 409)
    if (!existing && this.accounts.length >= MAX_MANAGED_ACCOUNTS) {
      throw new AccountStoreError(`最多支持托管 ${MAX_MANAGED_ACCOUNTS} 个账号`, 400)
    }
    const name = cleanIdentityField(opts.name)
    const fallbackNum = this.accounts.length + 1
    const label = (email ?? name ?? `Google 账号 #${fallbackNum}`).slice(0, MAX_ACCOUNT_LABEL_LEN)
    const baseId = email
      ? slugifyEmailToAccountId(email, `g${fallbackNum}`)
      : name
        ? slugifyAccountId(name, `g${fallbackNum}`)
        : `google-${fallbackNum}`

    const reservedHostIds = opts.reservedHostIds ?? new Set<string>()
    const taken = (candidate: string): boolean =>
      candidate === DEFAULT_ACCOUNT_ID || reservedHostIds.has(candidate) || this.accounts.some((a) => a.id === candidate)

    let id = existing?.id ?? baseId
    if (!existing && taken(id)) {
      let found: string | null = null
      for (let i = 2; i <= 99; i++) {
        const suffix = `-${i}`
        const candidate = `${baseId.slice(0, 32 - suffix.length)}${suffix}`
        if (!taken(candidate)) {
          found = candidate
          break
        }
      }
      id = found ?? `acct-${randomUUID().slice(0, 8)}`
    }

    const targetHome = this.resolveManagedAccountHome(id)
    assertIndependentAccountHome(targetHome)
    const pendingCliStore = path.join(pendingHome, '.gemini', AGY_CLI_STORE)
    const targetCliStore = path.join(targetHome, '.gemini', AGY_CLI_STORE)
    // The OAuth child has exited. Recheck both trees rather than trusting paths checked before login.
    assertIndependentAccountHome(pendingHome)
    if (authMethod === 'oauth-business' && !existing && !proof) {
      replaceAuthLeaves(this.accountsRootDir, this.businessSettings(pendingHome, local), () => {})
    }
    const retainedHome = existing ? undefined : lstatSync(targetHome, { throwIfNoEntry: false })
    const previousId = withManagedDirectory(this.accountsRootDir, targetCliStore, false, readInstallationId)
    const now = Date.now()
    const proxyUrl = opts.proxyUrl === undefined ? existing?.proxyUrl : proxyChecked.value
    const record: ManagedAccountRecord = {
      id,
      ...local, authMethod, authVerification: proof ? 'verified' : 'local_only',
      label: cleanIdentityField(opts.label) ?? existing?.label ?? label,
      ...(email ? { email } : {}),
      enabled: existing?.enabled ?? true,
      ...(proxyUrl ? { proxyUrl } : {}),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    }
    const nextList = existing ? this.accounts.map(a => a === existing ? record : a) : [...this.accounts, record]
    if (existing) {
      this.ensureManagedAccountHome(id)
      const leaves = credentialLeaves(targetHome, credential, false)
      leaves.push({dir:targetCliStore,name:'settings.json',json:this.mergedAuthSettings(targetHome,local,authMethod,pendingHome)})
      replaceAuthLeaves(this.accountsRootDir,leaves,() => this.persist(nextList,opts.targetAccountId ? this.preferredAccountId : id))
      this.cleanupPendingAccountHome(opts.pendingId)
      return {...record}
    }
    const committed = withManagedDirectory(this.accountsRootDir, pendingCliStore, false, store =>
      withManagedDirectory(this.accountsRootDir, this.accountsRootDir, false, root => {
        const source = path.join(root, path.basename(pendingHome))
        const target = path.join(root, path.basename(targetHome))
        return withPreservedInstallationId(store, root, previousId, () => {
          // A removed account may have retained its data. Keep it separate from
          // the new registration, even when both emails produce the same ID.
          const current = lstatSync(target, { throwIfNoEntry: false })
          if (current?.dev !== retainedHome?.dev || current?.ino !== retainedHome?.ino)
            throw new AccountStoreError('目标账号目录已更改，请重试', 409)
          const backup = retainedHome && path.join(root, `.backup-${randomUUID()}`)
          if (backup) {
            if (!current?.isDirectory()) throw new AccountStoreError('目标账号目录已更改，请重试', 409)
            const now = new Date()
            utimesSync(target, now, now)
            renameSync(target, backup)
          }
          let installed = false
          try {
            renameSync(source, target)
            installed = true
            replaceAuthLeaves(this.accountsRootDir, credentialLeaves(targetHome, credential, true), () => this.persist(nextList, id))
          } catch (err) {
            if (installed) renameSync(target, source)
            if (backup) renameSync(backup, target)
            throw err
          }
          return { ...record }
        })
      }),
    )
    if (!committed) throw new AccountStoreError('临时账号目录不安全或不存在', 409)
    return committed
  }

  private mergedAuthSettings(home:string, meta:AccountAuthMetadata, method:AccountAuthMethod, stagedHome?:string) {
    const parts = ['.gemini', AGY_CLI_STORE, 'settings.json']
    const parsed = readCliSettings(home)
    if (!parsed && lstatSync(path.join(home,...parts), {throwIfNoEntry:false})) throw new AccountStoreError('隔离设置文件不安全或无效',409)
    // Existing settings own every non-auth field. A brand-new manual target (no
    // settings yet) may adopt the settings its native terminal just initialized.
    const settings = parsed ?? (stagedHome ? readCliSettings(stagedHome) : undefined) ?? {}
    const obj = (v:unknown) => v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string,unknown> : {}
    settings.auth = {...obj(settings.auth),type:method}
    if (method === 'oauth-business') settings.gcp = {...obj(settings.gcp),project:meta.gcpProjectId,location:meta.gcpLocation ?? 'global'}
    else if (settings.gcp) { const gcp = {...obj(settings.gcp)}; delete gcp.project; delete gcp.location; settings.gcp = gcp }
    return settings
  }

  private businessSettings(home: string, meta: AccountAuthMetadata): AuthLeaf[] {
    const dir = path.join(home, '.gemini', AGY_CLI_STORE)
    return [
      { dir, name: 'settings.json', json: this.mergedAuthSettings(home, meta, 'oauth-business') },
      { dir: path.join(dir, 'cache'), name: 'acp-auth-state.json', json: {methodId:'oauth-business'} },
    ]
  }

  setAuthVerification(id: string, authVerification: AccountVerificationStatus): boolean {
    const a = this.listManaged().find(a => a.id === id)
    if (!a || a.authVerification === authVerification) return false
    this.persist(this.accounts.map(acc => acc.id === id ? { ...acc, authVerification } : acc))
    return true
  }

  prepareManualEnterpriseLogin(opts: { accountId?: string | undefined; label?: string | undefined; proxyUrl?: string | undefined; gcpProjectId?: string | undefined; gcpLocation?: string | undefined; bin?: string; reservedHostIds?: ReadonlySet<string> }): {accountId:string; manualCommand:string} {
    if (process.platform === 'win32') {
      throw new AccountStoreError('原生 Windows 宿主不支持企业终端登录命令，请在 Linux、macOS 或 WSL 宿主运行 DSH', 409)
    }
    const proxy = validateProxyUrl(opts.proxyUrl)
    if (!proxy.ok || (opts.gcpProjectId !== undefined && !validateGcpProjectId(opts.gcpProjectId).ok) || (opts.gcpLocation !== undefined && !validateGcpLocation(opts.gcpLocation).ok)) throw new AccountStoreError('项目、区域或代理地址无效')
    const defaultLabel = 'Google 企业账号'
    const plain = opts.label === undefined && opts.proxyUrl === undefined && opts.gcpProjectId === undefined && opts.gcpLocation === undefined
    const accounts = this.listManaged()
    const existing = opts.accountId ? accounts.find(a => a.id === opts.accountId) : plain ? accounts.find(a =>
      a.pendingManualAdd && a.enabled && a.label === defaultLabel && !a.proxyUrl && !a.email && !a.gcpProjectId && !a.gcpLocation && !a.userTier && !a.tierDisplayName &&
      a.authMethod === 'oauth-business' && a.authStatus === 'not_logged_in' && a.authVerification === 'unverified' &&
      !opts.reservedHostIds?.has(a.id) && this.hasManualPendingLogin(a.id) && !hasLocalOAuthTokenFile(this.resolveManagedAccountHome(a.id))) : undefined
    if (opts.accountId && (!existing || opts.reservedHostIds?.has(opts.accountId))) throw new AccountStoreError('必须指定独立托管账号',404)
    const account = existing ?? this.addAccount({label:opts.label ?? defaultLabel, proxyUrl:opts.proxyUrl},opts.reservedHostIds)
    const home = this.preparePendingAccountHome(`manual-${account.id}`)
    if (!existing) {
      this.persist(this.accounts.map(a => a.id === account.id ? {...a,authMethod:'oauth-business',authStatus:'not_logged_in',authVerification:'unverified',
        ...(plain ? {pendingManualAdd:true as const} : {})} : a))
    } else if (!plain && existing.pendingManualAdd) {
      // Explicit setup with a label, proxy or project is no longer the default onboarding intent.
      this.persist(this.accounts.map(a => a.id === account.id ? {...a,pendingManualAdd:undefined} : a))
    }
    // Optional routing hints are isolated settings, never proof of auth or entitlement.
    // Do not seed auth.type before OAuth: agy must show its native sign-in wizard.
    if (opts.gcpProjectId || opts.gcpLocation) {
      withManagedDirectory(this.accountsRootDir,path.join(home,'.gemini',AGY_CLI_STORE),false,dir => {
        const settings = path.join(dir,'settings.json')
        if (!lstatSync(settings,{throwIfNoEntry:false})) writeFileSync(settings,JSON.stringify({gcp:{project:opts.gcpProjectId,location:opts.gcpLocation}}),{flag:'wx',mode:0o600})
      })
    }
    const quote = (v:string) => "'" + v.replaceAll("'", "'\\''") + "'"
    const proxyUrl = proxy.value || account.proxyUrl
    const proxyAddress = proxyUrl ? new URL(proxyUrl) : null
    const safeProxy = proxyAddress && !proxyAddress.username && !proxyAddress.password && !proxyAddress.search && !proxyAddress.hash && ['', '/'].includes(proxyAddress.pathname) ? proxyUrl : undefined
    const proxyKeys = ['HTTP_PROXY','HTTPS_PROXY','ALL_PROXY']
    const proxyArgs = proxyUrl
      ? [...proxyKeys.map(key => `${key}=${safeProxy ? quote(safeProxy) : '"${AGY_MANUAL_PROXY:?请先在终端安全设置 AGY_MANUAL_PROXY}"'}`), 'NO_PROXY=localhost,127.0.0.1,::1']
      : [...proxyKeys,'NO_PROXY','http_proxy','https_proxy','all_proxy','no_proxy'].map(key => `\${${key}:+${key}="$${key}"}`)
    const cmd = ['env -i', 'PATH="$PATH"', 'TERM="${TERM:-xterm}"', `HOME=${quote(home)}`, `XDG_CONFIG_HOME=${quote(path.join(home,'.config'))}`, `SSH_CONNECTION=${quote(MANAGED_ACCOUNT_SSH_SENTINEL)}`, 'AGY_ACP_FORCE_FILE_STORAGE=1', 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1', 'AGY_CLI_DISABLE_AUTO_UPDATE=1','BROWSER=none', ...proxyArgs, quote(opts.bin ?? 'agy')].join(' ')
    return {accountId:account.id, manualCommand:cmd}
  }

  hasManualPendingLogin(id: string): boolean {
    return Boolean(lstatSync(this.resolvePendingAccountHome(`manual-${id}`), { throwIfNoEntry: false }))
  }

  syncManagedAccountAuthFromDisk(id: string, includeManualPending = true): ManagedAccountRecord {
    const existing = this.listManaged().find(a => a.id === id)
    if (!existing) throw new AccountStoreError('未找到托管账号',404)
    if (includeManualPending && this.hasManualPendingLogin(id)) return this.commitPendingAccount({pendingId: `manual-${id}`, targetAccountId:id, authMethod:'oauth-business'})
    const home = this.ensureManagedAccountHome(id)
    const credential = firstValidCredential(home)
    const auth: ReturnType<typeof readAccountAuthFromHome> = credential?.metadata ?? { authStatus: 'not_logged_in' }
    const leaves = credential ? missingSession(home, credential) : []
    if (auth.authMethod === 'oauth-business') leaves.push(...this.businessSettings(home, auth))
    const updated: ManagedAccountRecord = {...existing, email:undefined, gcpProjectId:undefined, gcpLocation:undefined, userTier:undefined, tierDisplayName:undefined, ...auth,
      ...(auth.authStatus === 'logged_in' ? {pendingManualAdd:undefined} : {}),
      authMethod:auth.authMethod ?? existing.authMethod, authVerification: auth.authStatus === 'logged_in' ? 'local_only' : 'unverified', updatedAt:Date.now()}
    replaceAuthLeaves(this.accountsRootDir, leaves, () => this.persist(this.accounts.map(a => a.id === id ? updated : a)))
    return updated
  }

  addAccount(
    body: Record<string, unknown>,
    reservedHostIds: ReadonlySet<string> = new Set(),
  ): ManagedAccountRecord {
    this.ensureLoaded()
    if (this.accounts.length >= MAX_MANAGED_ACCOUNTS) {
      throw new AccountStoreError(`最多支持托管 ${MAX_MANAGED_ACCOUNTS} 个账号`, 400)
    }

    // If user omitted ID and slug already exists, append a numeric suffix automatically.
    const rawIdMissing = body.id === undefined || body.id === null || (typeof body.id === 'string' && !body.id.trim())
    const parsed = validateManagedAccountCreateInput(body)
    if (!parsed.ok) {
      throw new AccountStoreError(parsed.error, 400)
    }

    let id = parsed.value.id
    const taken = (candidate: string): boolean =>
      candidate === DEFAULT_ACCOUNT_ID || reservedHostIds.has(candidate) || this.accounts.some((a) => a.id === candidate)

    if (taken(id)) {
      if (!rawIdMissing) {
        throw new AccountStoreError(`账号 ID "${id}" 已存在，请换一个名称或 ID`, 409)
      }
      let found: string | null = null
      for (let i = 2; i <= 99; i++) {
        const suffix = `-${i}`
        const candidate = `${id.slice(0, 32 - suffix.length)}${suffix}`
        if (!taken(candidate)) {
          found = candidate
          break
        }
      }
      if (!found) {
        throw new AccountStoreError('无法自动生成唯一账号 ID，请手动填写账号 ID', 409)
      }
      id = found
    }

    this.ensureManagedAccountHome(id)
    const now = Date.now()
    const record: ManagedAccountRecord = {
      id,
      label: parsed.value.label,
      enabled: parsed.value.enabled,
      ...(parsed.value.proxyUrl ? { proxyUrl: parsed.value.proxyUrl } : {}),
      createdAt: now,
      updatedAt: now,
    }
    this.persist([...this.accounts, record])
    return { ...record }
  }

  updateAccount(body: Record<string, unknown>): ManagedAccountRecord {
    this.ensureLoaded()
    const parsed = validateManagedAccountUpdateInput(body)
    if (!parsed.ok) {
      throw new AccountStoreError(parsed.error, 400)
    }

    const { accountId, label, enabled, proxyUrl } = parsed.value
    const idx = this.accounts.findIndex((a) => a.id === accountId)
    if (idx === -1) {
      throw new AccountStoreError(`未找到托管账号 "${accountId}"（配置文件托管的账号请在宿主配置中修改）`, 404)
    }

    const current = this.accounts[idx]!
    const nextProxy = proxyUrl === undefined ? current.proxyUrl : proxyUrl || undefined
    const updated: ManagedAccountRecord = {
      ...current,
      label: label ?? current.label,
      enabled: enabled ?? current.enabled,
      updatedAt: Date.now(),
    }
    if (nextProxy) {
      updated.proxyUrl = nextProxy
    } else {
      delete updated.proxyUrl
    }

    const nextList = [...this.accounts]
    nextList[idx] = updated
    this.persist(nextList, !updated.enabled && accountId === this.preferredAccountId ? null : this.preferredAccountId)
    return { ...updated }
  }

  removeAccount(accountId: string, opts?: { purgeData?: boolean }): boolean {
    this.ensureLoaded()
    const clean = accountId.trim().toLowerCase()
    const idx = this.accounts.findIndex((a) => a.id === clean)
    if (idx === -1) {
      throw new AccountStoreError(`未找到托管账号 "${clean}"`, 404)
    }
    const nextList = this.accounts.filter((a) => a.id !== clean)
    this.persist(nextList, clean === this.preferredAccountId ? null : this.preferredAccountId)

    this.cleanupPendingAccountHome(`manual-${clean}`)
    if (opts?.purgeData) {
      try {
        const target = this.resolveManagedAccountHome(clean)
        const realRoot = realpathSync(this.accountsRootDir)
        const info = lstatSync(target)
        if (!info.isSymbolicLink() && info.isDirectory() && realpathSync(target).startsWith(realRoot + path.sep)) {
          rmSync(target, { recursive: true, force: true })
        }
      } catch {
        // ignore missing or already-removed directory
      }
    }
    return true
  }

  toAccountProfile(rec: ManagedAccountRecord): AccountProfileConfig {
    const homeDir = this.resolveManagedAccountHome(rec.id)
    const env: Record<string, string> = {
      SSH_CONNECTION: MANAGED_ACCOUNT_SSH_SENTINEL,
    }
    if (rec.proxyUrl) {
      env.HTTPS_PROXY = rec.proxyUrl
      env.HTTP_PROXY = rec.proxyUrl
      env.ALL_PROXY = rec.proxyUrl
    }
    return {
      ...metadata({...rec}), id: rec.id,
      label: rec.label,
      ...(rec.email ? { email: rec.email } : {}),
      enabled: rec.enabled,
      homeDir,
      env,
      source: 'managed',
      ...(rec.proxyUrl ? { proxyUrl: rec.proxyUrl } : {}),
    }
  }

  /**
   * Merges read-only host config accounts and console-managed isolated accounts
   * into the effective profile list consumed by `MultiAccountPool`.
   */
  buildEffectiveProfiles(hostAccounts: readonly AccountProfileConfig[] = []): AccountProfileConfig[] {
    this.ensureLoaded()
    const profiles: AccountProfileConfig[] = []
    const seen = new Set<string>()

    for (const hostAcc of hostAccounts) {
      if (!hostAcc.id || seen.has(hostAcc.id)) continue
      seen.add(hostAcc.id)
      profiles.push({
        ...hostAcc,
        source: 'host',
      })
    }

    for (const managed of this.accounts) {
      if (seen.has(managed.id)) continue
      seen.add(managed.id)
      const profile = this.toAccountProfile(managed)
      try {
        this.ensureManagedAccountHome(managed.id)
        profiles.push(profile)
      } catch (err) {
        // Keep the record visible, but do not send subprocesses into an unverified HOME.
        const problem = err instanceof AccountStoreError ? err.message : '无法安全初始化托管账号目录及安装标识'
        this.log?.(`managed account HOME initialization failed (${managed.id}): ${problem}; account unavailable`)
        profiles.push({ ...profile, enabled: false })
      }
    }

    return profiles
  }
}
