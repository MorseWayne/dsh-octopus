import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, type Stats } from 'node:fs'
import path from 'node:path'
import { AGY_CLI_STORE } from './account-installation-id.ts'

export { AGY_CLI_STORE }

const AGY_ACP_STORE = 'antigravity-acp'
export const OAUTH_STORES = [AGY_CLI_STORE, AGY_ACP_STORE] as const
export const LEGACY_TOKEN = 'antigravity-oauth-token'
export const UNIFIED_TOKEN = 'antigravity-oauth-token-unified'
export const UNIFIED_SESSION = 'antigravity-oauth-token-unified-session'
export const OAUTH_TOKENS = [LEGACY_TOKEN, UNIFIED_TOKEN] as const
export const SIGN_IN_FILES = [...OAUTH_TOKENS, UNIFIED_SESSION, 'acp_token.json'] as const
export const CREDENTIAL_STORE_ENV_KEYS = [
  'GEMINI_HOME', 'GEMINI_CLI_HOME', 'ANTIGRAVITY_GEMINI_DIR', 'ANTIGRAVITY_APP_DATA_DIR',
] as const

/** Account ownership checks include the default location of each unset store. */
export function credentialStoreRoots(env: NodeJS.ProcessEnv, home: string): string[] {
  const gemini = path.join(home, '.gemini')
  return CREDENTIAL_STORE_ENV_KEYS.map(key =>
    env[key] || (key === 'ANTIGRAVITY_APP_DATA_DIR' ? path.join(gemini, AGY_CLI_STORE) : gemini))
}

export function signInStorePaths(gemini: string, appData?: string): string[] {
  return [path.join(gemini, AGY_ACP_STORE), appData || path.join(gemini, AGY_CLI_STORE)]
}

/** Protect explicit overrides and both token stores below each Gemini root. */
export function credentialStoreOverrides(env: NodeJS.ProcessEnv): Set<string> {
  const stores = new Set<string>()
  for (const key of CREDENTIAL_STORE_ENV_KEYS) {
    const dir = env[key]?.trim()
    if (!dir) continue
    // The child resolves relative paths from the workspace, which can contain symlinks.
    if (!path.isAbsolute(dir)) throw new Error('Credential store path must be absolute')
    stores.add(dir)
    if (key !== 'ANTIGRAVITY_APP_DATA_DIR') {
      for (const store of signInStorePaths(dir)) stores.add(store)
    }
  }
  return stores
}

type Store = typeof OAUTH_STORES[number]
type Entry = { store: Store; name: typeof SIGN_IN_FILES[number]; info: Stats }

const unsafe = () => new Error('隔离账号认证文件不安全')
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

function checkFile(info: Stats) {
  if (!info.isFile() || info.nlink !== 1 || info.size > 64 * 1024 ||
      (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o022)))) throw unsafe()
}

// Read-only host profiles need not have managed storage ancestors. Validate the
// physical HOME and its private subtree without creating directories or following links.
function storePath(home: string, store: Store) {
  if (!path.isAbsolute(home)) throw unsafe()
  const dir = path.join(home, '.gemini', store)
  for (const entry of [path.resolve(home), path.join(home, '.gemini'), dir]) {
    const info = lstatSync(entry, { throwIfNoEntry: false })
    if (!info) return
    if (!info.isDirectory() || (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o022))) ||
        realpathSync(entry) !== entry) throw unsafe()
  }
  return dir
}

// Inspect all stores before opening anything. A dangling/unsafe marker must never look absent.
function inspectOAuthFiles(home: string): Entry[] {
  const entries: Entry[] = []
  for (const store of OAUTH_STORES) {
    const dir = storePath(home, store)
    if (!dir) continue
    for (const name of SIGN_IN_FILES) {
      const info = lstatSync(path.join(dir, name), { throwIfNoEntry: false })
      if (!info) continue
      checkFile(info)
      entries.push({ store, name, info })
    }
  }
  return entries
}

// Verify both stores, including inactive, empty and malformed OAuth leaves. Never
// open a competing acp_token.json, but notice if one appears during verification.
export function oauthRevision(home: string): string {
  const hash = createHash('sha256')
  for (const { store, name, info } of inspectOAuthFiles(home)) {
    hash.update(JSON.stringify([store, name, info.dev, info.ino, info.mode, info.size, info.mtimeMs, info.ctimeMs]))
    if (name === 'acp_token.json') continue
    const bytes = readFile(home, store, name, info)
    if (!bytes) throw unsafe()
    hash.update(bytes)
    bytes.fill(0)
  }
  return hash.digest('hex')
}

function readFile(home: string, store: Store, name: string, seen?: Stats) {
  const dir = storePath(home, store)
  if (!dir) return
  const file = path.join(dir, name)
  const info = seen ?? lstatSync(file)
  checkFile(info)
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const check = () => {
      const opened = fstatSync(fd)
      if (opened.dev !== info.dev || opened.ino !== info.ino || opened.size !== info.size ||
          opened.nlink !== 1 || opened.uid !== info.uid || opened.mode !== info.mode ||
          opened.mtimeMs !== info.mtimeMs || opened.ctimeMs !== info.ctimeMs) throw unsafe()
    }
    check()
    if (realpathSync(file) !== file) throw unsafe()
    const buf = Buffer.alloc(info.size)
    if (readSync(fd, buf, 0, buf.length, 0) !== buf.length) throw unsafe()
    check()
    return buf
  } finally { closeSync(fd) }
}

function parseObject(buf: Buffer | undefined) {
  if (!buf) return
  try {
    const value: unknown = JSON.parse(buf.toString('utf8'))
    if (object(value)) return value
  } finally { buf.fill(0) }
}

export function readCliSettings(home: string) {
  try { return parseObject(readFile(home, AGY_CLI_STORE, 'settings.json')) } catch { return undefined }
}

/** Select the native session first, independently of the caller's expected auth method.
 * Without a marker, retain legacy precedence. Never retry another identity after parsing. */
export function readSelectedOAuth(home: string, purpose: 'login' | 'direct' | 'usage' = 'login') {
  try {
    const entries = inspectOAuthFiles(home)
    const markers = entries.filter(e => e.name === UNIFIED_SESSION)
    const tokens = entries.filter((e): e is Entry & { name: typeof OAUTH_TOKENS[number] } =>
      (e.name === LEGACY_TOKEN || e.name === UNIFIED_TOKEN) && e.info.size > 0)
    if (markers.length > 1) return
    const marker = markers[0]
    const selected = marker
      ? tokens.find(e => e.store === marker.store && e.name === UNIFIED_TOKEN)
      : tokens.find(e => e.name === LEGACY_TOKEN) ?? tokens[0]
    if (!selected) return
    const { store, name, info } = selected
    if (purpose !== 'login' && (tokens.length !== 1 || entries.some(e => e.name === 'acp_token.json'))) return
    if (purpose === 'direct' && (info.mode & 0o077)) return
    const session = marker && readFile(home, store, UNIFIED_SESSION, marker.info)
    if (marker && !session) return
    const root = parseObject(readFile(home, store, name, info))
    if (!root) return
    const token = root.token === undefined ? root : root.token
    if (!object(token) || ![token.access_token, token.refresh_token].some(v => typeof v === 'string' && v.trim())) return
    return { store, name, session, root, token }
  } catch { return undefined }
}
