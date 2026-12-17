import { lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { hasPrivateTmpMount } from '../../../sandbox/bwrap-masks.ts'

export {
  buildDelegatedBwrapMaskArgs,
  codexAccountMasks,
  hasPrivateTmpMount,
  isSystemBwrapCommand,
  maskCodexAccounts,
  trustedBwrap,
} from '../../../sandbox/bwrap-masks.ts'
export type { DelegatedBwrapMaskOptions } from '../../../sandbox/types.ts'

const LINUX_CA_BUNDLE_CANDIDATES = [
  '/etc/ssl/certs/ca-bundle.crt',
  '/etc/ssl/certs/ca-certificates.crt',
  '/etc/pki/tls/certs/ca-bundle.crt',
  '/etc/ssl/cert.pem',
] as const

export function detectLinuxCaBundle(baseEnv: NodeJS.ProcessEnv): string | undefined {
  if (process.platform !== 'linux') return undefined
  if (baseEnv.SSL_CERT_FILE || baseEnv.SSL_CERT_DIR) return undefined
  const candidates = [baseEnv.NIX_SSL_CERT_FILE, ...LINUX_CA_BUNDLE_CANDIDATES]
  for (const c of candidates) {
    try { if (c && path.isAbsolute(c) && statSync(c).isFile()) return c } catch { /* try next */ }
  }
  return undefined
}

function credentialStorePaths(env: NodeJS.ProcessEnv): string[] {
  const stores = new Set<string>()
  for (const key of ['GEMINI_HOME', 'GEMINI_CLI_HOME', 'ANTIGRAVITY_GEMINI_DIR', 'ANTIGRAVITY_APP_DATA_DIR']) {
    const dir = env[key]?.trim()
    if (!dir) continue
    // The child resolves relative paths from the workspace, which can contain symlinks.
    if (!path.isAbsolute(dir)) throw new Error('Credential store path must be absolute')
    stores.add(dir)
    if (key === 'ANTIGRAVITY_APP_DATA_DIR') continue
    stores.add(path.join(dir, 'antigravity-acp'))
    stores.add(path.join(dir, 'antigravity-cli'))
  }

  // A store may not exist yet. Resolve symlinks in its existing prefix before comparing paths.
  return Array.from(stores, dir => {
    const resolved = path.resolve(dir)
    let ancestor = resolved
    while (ancestor !== path.dirname(ancestor) && !lstatSync(ancestor, { throwIfNoEntry: false })) {
      ancestor = path.dirname(ancestor)
    }
    return path.join(realpathSync.native(ancestor), path.relative(ancestor, resolved))
  })
}

// Only a named, lease-verified account home may contribute AGY state mounts.
export function delegatedStateRoots(home: string, workspace: string, env?: NodeJS.ProcessEnv): string[] {
  const within = (p: string, root: string) => p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep)
  let realHome: string
  try {
    realHome = realpathSync.native(home)
  } catch {
    return []
  }
  if (!lstatSync(realHome, { throwIfNoEntry: false })?.isDirectory()) return []
  const realWorkspace = (() => { try { return realpathSync.native(workspace) } catch { return path.resolve(workspace) } })()
  if (within(realHome, realWorkspace) || within(realWorkspace, realHome)) {
    throw new Error('Delegated workspace overlaps account HOME')
  }
  let stores: string[]
  try {
    stores = env ? credentialStorePaths(env) : []
  } catch {
    return [] // Ambiguous or unreadable store paths cannot establish credential isolation.
  }
  const geminiDir = path.join(realHome, '.gemini')
  const geminiStat = lstatSync(geminiDir, { throwIfNoEntry: false })
  if (geminiStat && (!geminiStat.isDirectory() || geminiStat.isSymbolicLink())) return []
  const cliDir = path.join(geminiDir, 'antigravity-cli')
  const cliStat = lstatSync(cliDir, { throwIfNoEntry: false })
  const cliOk = !cliStat || (cliStat.isDirectory() && !cliStat.isSymbolicLink())
  const roots: string[] = []
  const targets = [
    ...(cliOk ? ['brain', 'conversations', 'daemon', 'log', 'cache', 'mcp', 'implicit', 'annotations'].map(sub =>
      path.join(cliDir, sub),
    ) : []),
    path.join(geminiDir, 'config'),
  ]
  for (const dir of targets) {
    if (stores.some(store => within(store, dir))) continue
    try {
      const existing = lstatSync(dir, { throwIfNoEntry: false })
      if (existing) {
        if (!existing.isDirectory() || existing.isSymbolicLink()) continue
      } else {
        mkdirSync(dir, { recursive: true, mode: 0o700 })
      }
      const st = lstatSync(dir)
      if (st.isDirectory() && !st.isSymbolicLink()) roots.push(dir)
    } catch { /* ignore unreadable sub-root */ }
  }
  return roots
}

const PRIVATE_PREFIX = 'dsh-agy-'

/** Each process gets an exclusive temp root.
 * When `bwrap --tmpfs /tmp` already isolates `/tmp`, keep `/tmp` inside the mount namespace instead
 * of pointing TMPDIR at a host-only directory invisible inside the sandbox. */
export function createPrivateProcessTemp(
  baseEnv?: NodeJS.ProcessEnv,
  opts?: { argv?: readonly string[] },
): { env: NodeJS.ProcessEnv; cleanup(): boolean } {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(baseEnv ?? process.env)) {
    if (!['TMP', 'TEMP', 'TMPDIR'].includes(key.toUpperCase())) env[key] = value
  }
  const ca = detectLinuxCaBundle(env)
  if (ca) env.SSL_CERT_FILE = ca

  const parent = realpathSync(os.tmpdir())
  if (process.platform === 'linux' && hasPrivateTmpMount(opts?.argv, parent)) {
    env.TMPDIR = env.TMP = env.TEMP = '/tmp'
    return { env, cleanup: () => false }
  }

  const root = mkdtempSync(path.join(parent, PRIVATE_PREFIX))
  let closed = false
  env.TMPDIR = env.TMP = env.TEMP = root
  return {
    env,
    cleanup() {
      if (closed) return false
      closed = true
      try {
        if (path.dirname(root) !== parent || !path.basename(root).startsWith(PRIVATE_PREFIX)) return false
        rmSync(root, { recursive: true, force: true })
        return true
      } catch {
        return false
      }
    },
  }
}
