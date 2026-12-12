import { closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, opendirSync, readdirSync, readFileSync, realpathSync, rmdirSync, statSync, unlinkSync, type Stats } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { codexAccountRoots, codexStoreInUse, isSensitivePathSegment } from './permission-manager.ts'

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

// Only a named, lease-verified account home may contribute AGY state mounts.
export function delegatedStateRoots(home: string, workspace: string): string[] {
  const within = (p: string, root: string) => p === root || p.startsWith(root.endsWith(path.sep) ? root : root + path.sep)
  if (within(home, workspace) || within(workspace, home)) throw new Error('Delegated workspace overlaps account HOME')
  if (!lstatSync(home, { throwIfNoEntry: false })?.isDirectory() || realpathSync.native(home) !== home) return []
  const roots: string[] = []
  // Anchor mkdir on Linux so substituting a symlink between inspection and creation
  // cannot make the host create a directory in the symlink target.
  function visit(parent: string, name: string, children?: readonly string[]) {
    const fd = process.platform === 'linux' ? openSync(parent, directoryFlags) : undefined
    try {
      const dir = path.join(parent, name)
      const anchored = fd === undefined ? dir : path.join('/proc/self/fd', String(fd), name)
      if (fd !== undefined && realpathSync.native('/proc/self/fd/' + fd) !== parent) throw new Error('Account directory changed')
      const entry = lstatSync(anchored, { throwIfNoEntry: false })
      if (entry && !entry.isDirectory()) return
      if (!entry) mkdirSync(anchored, { recursive: true, mode: 0o700 })
      if (realpathSync.native(dir) !== dir) return
      if (children) {
        for (const child of children) visit(dir, child, child === 'antigravity-cli'
          ? ['brain', 'conversations', 'daemon', 'log', 'cache', 'mcp', 'implicit', 'annotations'] : undefined)
      } else roots.push(dir)
    } finally { if (fd !== undefined) closeSync(fd) }
  }
  visit(home, '.gemini', ['antigravity-cli', 'config'])
  return roots
}

const PRIVATE_PREFIX = 'dsh-agy-'
const sameFile = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino
const directoryFlags = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW

function linuxMountId(fd: number): string | undefined {
  return /^mnt_id:\s*(\d+)$/m.exec(readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8'))?.[1]
}

/** Called after child close. On Linux, resolve child names relative to *open directories*,
 * never via a traversable symlink or a bind mount. Cap traversal; leave uncertain data alone. */
function emptyPrivateDirectory(fd: number, mountId: string, budget: { left: number }, depth = 0): boolean {
  if (depth > 32 || linuxMountId(fd) !== mountId) return false
  const anchored = `/proc/self/fd/${fd}`
  const dir = opendirSync(anchored)
  try {
    for (let item = dir.readSync(); item; item = dir.readSync()) {
      const name = item.name
      if (--budget.left < 0) return false
      const entry = path.join(anchored, name)
      const seen = lstatSync(entry)
      if (seen.isDirectory()) {
        const child = openSync(entry, directoryFlags)
        try {
          if (!sameFile(seen, fstatSync(child)) || !emptyPrivateDirectory(child, mountId, budget, depth + 1) ||
              !sameFile(seen, lstatSync(entry))) return false
          rmdirSync(entry)
        } finally { closeSync(child) }
      } else {
        // unlink removes only this directory entry, including for symlinks and hard links.
        unlinkSync(entry)
      }
    }
  } finally { dir.closeSync() }
  return true
}

/** Detects `bwrap ... --tmpfs /tmp ... -- <cmd>` where host `/tmp` is shadowed by a fresh tmpfs. */
export function hasPrivateTmpMount(argv: readonly string[] | undefined, hostTmpRoot: string): boolean {
  if (!argv?.length || path.basename(argv[0] ?? '') !== 'bwrap') return false
  const resolvedHostTmp = path.resolve(hostTmpRoot)
  for (let i = 1; i < argv.length; i++) {
    const arg = argv[i]!
    if (arg === '--') break
    if (arg === '--tmpfs' && i + 1 < argv.length) {
      const mountTarget = path.resolve(argv[++i]!)
      if (mountTarget === resolvedHostTmp || resolvedHostTmp.startsWith(mountTarget === path.sep ? path.sep : mountTarget + path.sep)) {
        return true
      }
    }
  }
  return false
}

const HOST_MASKED_DIRS = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
  path.join('.config', 'gh'),
  '.codex',
  '.gemini',
  '.claude',
] as const

const HOST_MASKED_FILES = [
  '.npmrc',
  '.netrc',
  '.pypirc',
  '.git-credentials',
  '.bashrc',
  '.bash_profile',
  '.zshrc',
  '.zprofile',
  '.profile',
] as const

const WORKSPACE_SCAN_SKIP_DIRS = new Set(['node_modules', 'dist', 'build', '.next', 'target', 'vendor'])
const MAX_WORKSPACE_MASK_DEPTH = 4
const MAX_WORKSPACE_MASK_ENTRIES = 4_000

export interface DelegatedBwrapMaskOptions {
  workspaceRoot: string
  mode: 'read-only' | 'workspace-write' | 'danger-full-access'
  stateDir?: string | undefined
  hostHome?: string | undefined
  activeAccountHome?: string | undefined
  executablePath?: string | undefined
  additionalWritableRoots?: readonly string[] | undefined
  additionalReadRoots?: readonly string[] | undefined
  privateTmpRoot?: string | undefined
}

function canonicalIfExists(target: string | undefined): string | null {
  if (!target) return null
  try {
    return realpathSync.native(target)
  } catch {
    return null
  }
}

function isSubpath(child: string, parent: string): boolean {
  const rel = path.relative(parent, child)
  return rel !== '' && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`)
}

// Apply to all AGY sessions. A keep-visible mount must never override this mask.
export function codexAccountMasks(options: DelegatedBwrapMaskOptions): string[] {
  const visible = [options.workspaceRoot, options.activeAccountHome, options.executablePath,
    ...(options.additionalWritableRoots ?? []), ...(options.additionalReadRoots ?? [])]
    .map(canonicalIfExists).filter((p): p is string => p !== null)
  const tmp = canonicalIfExists(options.privateTmpRoot)
  const masks: string[] = []
  const masked = new Set<string>()
  for (const root of codexAccountRoots(options.stateDir, options.hostHome)) {
    if (!codexStoreInUse(root)) continue
    const store = realpathSync.native(root)
    if (masked.has(store)) continue
    if (visible.some(p => p === store || isSubpath(p, store)))
      throw new Error('AGY launch path overlaps protected Codex account storage')
    // A subtree explicitly rebound under a private /tmp can expose the store again.
    if (tmp && isSubpath(store, tmp) && !visible.some(p => isSubpath(p, tmp) && isSubpath(store, p))) continue
    masks.push('--tmpfs', store, '--remount-ro', store)
    masked.add(store)
  }
  return masks
}

const bwrap = '/usr/bin/bwrap'
const isolationArgs = ['--unshare-user', '--disable-userns', '--cap-drop', 'ALL', '--unshare-pid', '--proc', '/proc', '--die-with-parent']

// Never let the account's PATH select the program that hides the other accounts.
export function trustedBwrap(): string {
  if (process.platform !== 'linux') throw new Error('Linux bwrap required for managed account isolation')
  for (const file of ['/', '/usr', '/usr/bin', bwrap]) {
    const st = lstatSync(file)
    if (st.uid !== 0 || (st.mode & 0o022) ||
        (file === bwrap ? !st.isFile() || (st.mode & 0o6000) || !(st.mode & 0o001) : !st.isDirectory()))
      throw new Error('Untrusted system bwrap')
  }
  return bwrap
}

export async function probeCodexIsolation(signal: AbortSignal) {
  // Exercise namespace creation and the read-only overlay without granting writes.
  await promisify(execFile)(trustedBwrap(), ['--ro-bind', '/', '/', ...isolationArgs,
    '--tmpfs', '/tmp', '--remount-ro', '/tmp', '--', '/usr/bin/true'],
    { cwd: '/', env: {}, timeout: 3000, signal, maxBuffer: 4096 })
}

/** Only the unchanged command of a full-access primary session may inherit host writes.
 * Existing Host profiles keep all their original mounts and restrictions. */
export function maskCodexAccounts(argv: string[], command: string[], options: DelegatedBwrapMaskOptions, delegated: boolean) {
  const masks = codexAccountMasks(options)
  if (!masks.length) return argv
  if (!delegated && options.mode === 'danger-full-access' && argv.length === command.length && argv.every((arg, i) => arg === command[i]))
    return [trustedBwrap(), '--bind', '/', '/', ...isolationArgs, ...masks, '--', ...command]
  const separator = argv.indexOf('--')
  if (separator < 1 || !isSystemBwrapCommand(argv))
    throw new Error('AGY cannot isolate protected Codex account storage without bwrap')
  return [trustedBwrap(), ...argv.slice(1, separator), ...masks, ...argv.slice(separator)]
}

export function isSystemBwrapCommand(argv: string[]) {
  return argv[0] === 'bwrap' || argv[0] === bwrap || (argv[0] === '/bin/bwrap' && canonicalIfExists(argv[0]) === bwrap)
}

/**
 * Builds Linux bubblewrap mount arguments that hide host credential stores, sibling AGY accounts,
 * and workspace sensitive files (such as `.env*`) inside the mount namespace, while remounting
 * workspace `.git` entries read-only in `workspace-write` mode.
 */
export function buildDelegatedBwrapMaskArgs(options: DelegatedBwrapMaskOptions): string[] {
  const keepVisible = [
    options.workspaceRoot,
    options.activeAccountHome,
    options.executablePath,
    ...(options.additionalWritableRoots ?? []),
    ...(options.additionalReadRoots ?? []),
  ]
    .map(canonicalIfExists)
    .filter((entry): entry is string => entry !== null)

  const realPrivateTmp = canonicalIfExists(options.privateTmpRoot)
  const mountedUnderTmp = [options.workspaceRoot, ...(options.additionalWritableRoots ?? [])]
    .map(canonicalIfExists)
    .filter((entry): entry is string => entry !== null)

  const blocksKeepVisible = (realTarget: string) =>
    keepVisible.some(root => realTarget === root || isSubpath(root, realTarget))

  const hiddenByPrivateTmp = (realTarget: string) =>
    Boolean(
      realPrivateTmp &&
      isSubpath(realTarget, realPrivateTmp) &&
      !mountedUnderTmp.some(root => realTarget === root || isSubpath(realTarget, root)),
    )

  const args = codexAccountMasks(options)
  const seen = new Set(args.filter(arg => path.isAbsolute(arg)))

  const canMount = (targetPath: string): { realPath: string; stats: Stats } | null => {
    const realPath = canonicalIfExists(targetPath)
    if (!realPath || seen.has(realPath) || blocksKeepVisible(realPath) || hiddenByPrivateTmp(realPath)) {
      return null
    }
    try {
      return { realPath, stats: statSync(realPath) }
    } catch {
      return null
    }
  }

  const maskEntry = (targetPath: string, expectedKind?: 'dir' | 'file') => {
    const resolved = canMount(targetPath)
    if (!resolved) return
    const isDir = resolved.stats.isDirectory()
    if (expectedKind === 'dir' && !isDir) return
    if (expectedKind === 'file' && isDir) return
    seen.add(resolved.realPath)
    if (isDir) args.push('--tmpfs', resolved.realPath, '--remount-ro', resolved.realPath)
    else args.push('--ro-bind', '/dev/null', resolved.realPath)
  }

  const protectReadOnly = (targetPath: string) => {
    const resolved = canMount(targetPath)
    if (!resolved) return
    seen.add(resolved.realPath)
    args.push('--ro-bind', resolved.realPath, resolved.realPath)
  }

  const maskAgyRoot = (agyRoot: string) => {
    try {
      for (const entry of readdirSync(agyRoot, { withFileTypes: true })) {
        const entryPath = path.join(agyRoot, entry.name)
        if (entry.name === 'accounts') {
          try {
            for (const acct of readdirSync(entryPath, { withFileTypes: true })) {
              maskEntry(path.join(entryPath, acct.name))
            }
          } catch { /* ignore unreadable accounts directory */ }
          continue
        }
        if (!entry.isDirectory()) maskEntry(entryPath, 'file')
      }
    } catch { /* ignore missing host agy-acp directory */ }
  }

  const hostHome = canonicalIfExists(options.hostHome ?? os.homedir())
  if (hostHome) {
    for (const rel of HOST_MASKED_DIRS) maskEntry(path.join(hostHome, rel), 'dir')
    for (const rel of HOST_MASKED_FILES) maskEntry(path.join(hostHome, rel), 'file')
    maskAgyRoot(path.join(hostHome, '.dsh', 'agy-acp'))
    maskAgyRoot(path.join(hostHome, '.dsh', 'storages', 'octopus', 'agy-acp'))
  }
  const customDshHome = canonicalIfExists(process.env.DSH_HOME?.trim())
  if (customDshHome) {
    maskAgyRoot(path.join(customDshHome, 'agy-acp'))
    maskAgyRoot(path.join(customDshHome, 'storages', 'octopus', 'agy-acp'))
  }
  const realActiveAccount = canonicalIfExists(options.activeAccountHome)
  if (realActiveAccount && path.basename(path.dirname(realActiveAccount)) === 'accounts') {
    maskAgyRoot(path.dirname(path.dirname(realActiveAccount)))
  }

  const realWorkspace = canonicalIfExists(options.workspaceRoot)
  if (realWorkspace) {
    let remaining = MAX_WORKSPACE_MASK_ENTRIES
    const scanWorkspace = (dir: string, depth: number) => {
      if (depth > MAX_WORKSPACE_MASK_DEPTH || remaining <= 0) return
      let entries
      try {
        entries = readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        if (--remaining < 0) return
        const fullPath = path.join(dir, entry.name)
        if (entry.name === '.git') {
          if (options.mode === 'workspace-write') protectReadOnly(fullPath)
          continue
        }
        if (isSensitivePathSegment(entry.name)) {
          maskEntry(fullPath)
          continue
        }
        if (entry.isDirectory() && !entry.isSymbolicLink() && !WORKSPACE_SCAN_SKIP_DIRS.has(entry.name)) {
          scanWorkspace(fullPath, depth + 1)
        }
      }
    }
    scanWorkspace(realWorkspace, 0)
  }

  return args
}

/** Each process gets an exclusive temp root. Never use an account's TMP, scan sibling roots,
 * or delete shared agy profile artifacts: a session UUID and matching cwd alone do not prove ownership.
 * When `bwrap --tmpfs /tmp` already isolates `/tmp`, keep `/tmp` inside the mount namespace instead
 * of pointing TMPDIR at a host-only directory invisible inside the sandbox.
 * Call cleanup exactly when the child has exited (or launch definitively failed). */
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

  const parentInfo = lstatSync(parent)
  if (!parentInfo.isDirectory() || (process.getuid &&
      ((parentInfo.uid !== 0 && parentInfo.uid !== process.getuid()) || ((parentInfo.mode & 0o022) && !(parentInfo.mode & 0o1000))))) {
    throw new Error('无法建立私有 agy 临时目录')
  }
  const root = mkdtempSync(path.join(parent, PRIVATE_PREFIX))
  const identity = lstatSync(root)
  if (!identity.isDirectory() || (process.getuid && (identity.uid !== process.getuid() || (identity.mode & 0o077)))) {
    throw new Error('无法确认 agy 临时目录归属')
  }
  // Keep the inode alive until cleanup, including if a path is removed and recreated.
  const pinned = process.platform === 'linux' ? openSync(root, directoryFlags) : undefined
  let closed = false
  env.TMPDIR = env.TMP = env.TEMP = root
  return { env, cleanup() {
    if (closed) return false
    closed = true
    const ours = () => realpathSync(parent) === parent && sameFile(parentInfo, lstatSync(parent)) &&
      realpathSync(root) === root && sameFile(identity, lstatSync(root)) && path.dirname(root) === parent
    try {
      if (!ours()) return false
      if (pinned !== undefined) {
        if (!sameFile(identity, fstatSync(pinned))) return false
        const mount = linuxMountId(pinned)
        if (!mount || !emptyPrivateDirectory(pinned, mount, { left: 40_000 }) || !ours()) return false
      }
      // Without a safe dirfd-relative traversal, clear empty roots only (never recurse by pathname).
      rmdirSync(root)
      return true
    } catch { return false } finally { if (pinned !== undefined) closeSync(pinned) }
  } }
}
