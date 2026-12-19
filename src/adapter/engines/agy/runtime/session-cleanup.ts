import { lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { AGY_CLI_STORE, credentialStoreOverrides } from './account-credentials.ts'
import { hasPrivateTmpMount, isSystemBwrapCommand, trustedBwrap } from '../../../sandbox/bwrap-masks.ts'

export {
  buildCoordinatorBwrapMaskArgs,
  buildDelegatedBwrapMaskArgs,
  codexAccountMasks,
  extractBwrapMountDestinations,
  hasPrivateTmpMount,
  isSystemBwrapCommand,
  maskCodexAccounts,
  trustedBwrap,
} from '../../../sandbox/bwrap-masks.ts'
export type { CoordinatorBwrapMaskOptions, DelegatedBwrapMaskOptions } from '../../../sandbox/types.ts'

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
  // A store may not exist yet. Resolve symlinks in its existing prefix before comparing paths.
  return Array.from(credentialStoreOverrides(env), dir => {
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
  const cliDir = path.join(geminiDir, AGY_CLI_STORE)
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

/** AGY 1.6 writes an executable agentapi helper before running even a read-only
 * command. Install the private mount after the account masks have rebound HOME. */
export function withDelegatedShellBin(
  argv: string[], home: string, writableRoots: readonly string[], env: NodeJS.ProcessEnv,
): string[] {
  const store = path.join(home, '.gemini', AGY_CLI_STORE)
  // A shared HOME or an unverified store must never supply new mounts.
  if (!isSystemBwrapCommand(argv) || env.HOME !== home || !writableRoots.some(root => path.dirname(root) === store)) return argv
  const separator = argv.indexOf('--')
  const bin = path.join(store, 'bin')
  const existing = lstatSync(bin, { throwIfNoEntry: false })
  if (separator < 1 || realpathSync.native(store) !== store || (existing && !existing.isDirectory()) ||
      credentialStorePaths(env).some(dir => dir === bin || dir.startsWith(bin + path.sep))) {
    throw new Error('Unsafe AGY shell helper directory')
  }
  const mounts: string[] = []
  if (!existing) {
    // bwrap cannot mkdir a missing mountpoint on the read-only host store.
    // Rebuild its immediate entries on tmpfs without following symlinks or
    // widening any of the already approved persistent write grants.
    // Never re-expose a subtree already masked by the host or by Octopus.
    for (let i = 1; i < separator; i++) {
      const target = argv[i] === '--tmpfs' ? argv[i + 1] : argv[i] === '--ro-bind' ? argv[i + 2] : undefined
      if (target === store || target?.startsWith(store + path.sep))
        throw new Error('AGY shell helper overlaps a protected mount')
    }
    mounts.push('--perms', '0700', '--tmpfs', store)
    for (const entry of readdirSync(store, { withFileTypes: true })) {
      if (entry.name === 'bin' || !(entry.isFile() || entry.isDirectory())) continue
      const target = path.join(store, entry.name)
      const writable = entry.isDirectory() && writableRoots.includes(target)
      mounts.push(writable ? '--bind' : '--ro-bind', target, target)
    }
  }
  mounts.push('--perms', '0700', '--tmpfs', bin)
  if (!existing) mounts.push('--remount-ro', store)
  return [trustedBwrap(), ...argv.slice(1, separator), ...mounts, ...argv.slice(separator)]
}

const PRIVATE_PREFIX = 'dsh-octopus-agy-'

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
