import { randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync, watch } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { isWithinRoots, policyKey, type SessionPolicy } from './permission-manager.ts'
import type { AcpSessionPool, DelegatedTurnOptions } from './session-pool.ts'

type Agent = NonNullable<ToolExecution['agent']>

const POINTER_BYTES = 8192

function readGitPointer(path: string): string | undefined {
  const entry = lstatSync(path)
  if (!entry.isFile() || entry.size > POINTER_BYTES) return
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const file = fstatSync(fd)
    if (!file.isFile() || file.size > POINTER_BYTES) return
    const buffer = Buffer.alloc(POINTER_BYTES + 1)
    let size = 0
    while (size < buffer.length) {
      const bytes = readSync(fd, buffer, size, buffer.length - size, null)
      if (!bytes) break
      size += bytes
    }
    if (size <= POINTER_BYTES) return buffer.toString('utf8', 0, size).trim() || undefined
  } finally {
    closeSync(fd)
  }
}

function within(root: string, path: string): boolean {
  const rest = relative(root, path)
  return rest !== '..' && !rest.startsWith(`..${sep}`) && !isAbsolute(rest)
}

function linkedWorktreeCommonGitDir(cwd: string): string | undefined {
  try {
    const gitFile = join(cwd, '.git')
    const pointer = /^gitdir:[ \t]*(.+?)[ \t\r]*$/m.exec(readGitPointer(gitFile) ?? '')?.[1]
    if (!pointer) return
    const administration = realpathSync.native(resolve(cwd, pointer))
    if (!statSync(administration).isDirectory() || basename(dirname(administration)) !== 'worktrees') return
    const common = realpathSync.native(dirname(dirname(administration)))
    if (!statSync(common).isDirectory() || within(common, cwd) || within(cwd, common)) return
    const commondir = readGitPointer(join(administration, 'commondir'))
    const gitdir = readGitPointer(join(administration, 'gitdir'))
    if (!commondir || !gitdir || realpathSync.native(resolve(administration, commondir)) !== common ||
        realpathSync.native(resolve(administration, gitdir)) !== gitFile) return
    if (lstatSync(join(common, 'HEAD')).isFile() && lstatSync(join(common, 'objects')).isDirectory() &&
        lstatSync(join(common, 'refs')).isDirectory()) return common
  } catch {
    return undefined
  }
}

// Use exact-string provenance only for absent paths. An existing entry that cannot
// be resolved (including a dangling symlink) cannot match either allowlist.
function canonicalWritableRoot(path: string): string | null | undefined {
  try {
    return realpathSync.native(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return
    try {
      lstatSync(path)
    } catch (statError) {
      if ((statError as NodeJS.ErrnoException).code === 'ENOENT') return null
    }
  }
}

export interface ReadOnlyRequest {
  parent: Agent
  accountId: string
  model: string
  cwd: string
  prompt: string
  signal: AbortSignal
}
export interface ReadOnlyReceipt {
  accountId: string
  model: string
  cwd: string
  text: string
  acpSessionId: string
}

/** Native DSH read-only denies filesystem writes. Host-readable files remain visible to the OS process. */
export interface AgyAcpDelegation {
  readonly version: 1
  runReadOnly(request: ReadOnlyRequest): Promise<ReadOnlyReceipt>
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    agyAcpDelegation: AgyAcpDelegation
  }
}

export function registerDelegation(ctx: Context, pool: AcpSessionPool) {
  const active = new Map<AbortController, Set<string>>()
  const lifetime = new AbortController()
  const revoke = (id: string) => {
    for (const [run, owners] of active) if (owners.has(id)) run.abort()
  }
  ctx.on('session/event', (session, event) => {
    if (['workspace-root/change', 'sandbox/mode', 'approval/policy', 'permission/preset'].includes(event.type)) revoke(session.id)
  }, { global: true })
  ctx.on('agent/disposed', ({ agent }) => revoke(agent.session.id), { global: true })
  ctx.on('session/disposed', session => revoke(session.id), { global: true })
  ctx.effect(() => () => lifetime.abort())
  async function runConfined({ parent, accountId, model, cwd, prompt, signal, inWorktree }: ReadOnlyRequest & { inWorktree?: boolean },
    mode: 'read-only' | 'workspace-write', options?: DelegatedTurnOptions) {
    if (!parent?.session || !(signal instanceof AbortSignal) || typeof prompt !== 'string' || (!prompt.trim() && !options?.images?.length) ||
        typeof accountId !== 'string' || !accountId || typeof model !== 'string' || !model.trim() || typeof cwd !== 'string')
      throw new Error('Invalid confined delegation request')
    const parentId = parent.session.id
    const controller = new AbortController()
    const scoped = AbortSignal.any([signal, controller.signal, lifetime.signal])
    const policy = (owner: Agent): SessionPolicy => {
      scoped.throwIfAborted()
      if (ctx.agents.get(owner.session.id) !== owner) throw new Error('Delegation requires a live local Agent')
      const p = pool.policy(owner.session.id)
      if (realpathSync.native(cwd) !== cwd || ctx.get('workingDirectory')?.get(owner.session) !== p.workspaceRoot) {
        throw new Error('Delegation requires a physical local workspace')
      }
      if (owner === parent && mode === 'workspace-write') {
        if (p.mode === 'read-only' || (!inWorktree && !isWithinRoots([cwd], p.workspaceRoot, p.additionalWritableRoots)))
          throw new Error('Delegated workspace is outside the parent write policy')
      } else if (p.workspaceRoot !== cwd) {
        throw new Error('Delegation requires the exact physical session cwd')
      }
      return p
    }
    const parentInitial = policy(parent)
    const original = policyKey(parentInitial)
    const canonicalRoots = new Set<string>()
    const missingRoots = new Set<string>()
    if (mode === 'workspace-write') {
      for (const root of parentInitial.additionalWritableRoots ?? []) {
        const canonical = canonicalWritableRoot(root)
        if (canonical === null) missingRoots.add(root)
        else if (canonical !== undefined) canonicalRoots.add(canonical)
      }
      const common = inWorktree === true ? linkedWorktreeCommonGitDir(cwd) : undefined
      if (common !== undefined) canonicalRoots.add(common)
    }
    const narrowChildPolicy = (p: SessionPolicy): SessionPolicy => {
      if (mode !== 'workspace-write') return p
      for (const root of p.additionalWritableRoots ?? []) {
        const canonical = canonicalWritableRoot(root)
        if (canonical === undefined || !(canonical === null ? missingRoots.has(root) : canonicalRoots.has(canonical)))
          throw new Error('Confined child authority unavailable')
      }
      return { ...p, additionalWritableRoots: [] }
    }
    const fd = openSync(cwd, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    let watcher: ReturnType<typeof watch> | undefined
    let timer: ReturnType<typeof setInterval> | undefined
    const owners = new Set<string>([parentId])
    active.set(controller, owners)
    try {
      const identity = fstatSync(fd, { bigint: true })
      const checkParent = () => {
        const current = statSync(cwd, { bigint: true })
        if (policyKey(policy(parent)) !== original || current.dev !== identity.dev || current.ino !== identity.ino)
          throw new Error('Delegation authority changed')
      }
      const childId = randomUUID() as Agent['session']['id']
      let verify = checkParent
      const recheck = () => { try { verify() } catch { controller.abort() } }
      timer = setInterval(recheck, 1000).unref()
      const cwdBase = basename(cwd)
      watcher = watch(dirname(cwd), { persistent: false }, (event, name) => {
        if (event === 'rename' && name === cwdBase) controller.abort()
        else if (!name || name === cwdBase) recheck()
      })
      watcher.on('error', () => controller.abort())
      checkParent()
      const handle = await ctx.agents.create({
        sessionId: childId, meta: { parentSession: parentId, origin: 'subagent', cwd,
          delegationDepth: (parent.session.header.delegationDepth ?? 0) + 1 },
        signal: scoped,
        setup(childCtx, child) {
          checkParent()
          if (child === parent || child.session === parent.session || child.session.id !== childId ||
              child.session.header.parentSession !== parentId) throw new Error('Invalid delegation child')
          childCtx.tools.restrict({ allow: [] })
          // Sandbox event types are contributed by host plugins outside this bundle's peer dependencies.
          const session: { append(type: string, data: object): unknown } = child.session
          session.append('sandbox/mode', { mode, source: 'delegation' })
          session.append('approval/policy', { policy: 'never', source: 'delegation' })
          return { commit: checkParent }
        },
      })
      let receipt: Awaited<ReturnType<AcpSessionPool['runDelegatedPrompt']>>
      try {
        const child = handle.agent
        // Initial agent/created hooks may record the preset matching the two knobs above.
        // No prompt has started. Arm revocation after creation and verify the final policy before execution.
        owners.add(childId)
        const childPolicy = policyKey(narrowChildPolicy(policy(child)))
        const authority = () => {
          checkParent()
          const confined = narrowChildPolicy(policy(child))
          if (child === parent || child.session.id !== childId || child.session.header.parentSession !== parentId ||
              policyKey(confined) !== childPolicy || confined.mode !== mode || confined.approval !== 'never' ||
              (mode === 'workspace-write' && confined.additionalWritableRoots?.length)) throw new Error('Confined child authority unavailable')
          return confined
        }
        verify = authority
        receipt = await pool.runDelegatedPrompt(accountId, model, prompt, authority, () => policy(parent), scoped, options)
      } finally {
        try { options?.onPhase?.('teardown') } catch { /* Always dispose the child. */ }
        verify = checkParent
        owners.delete(childId)
        await handle.dispose()
      }
      checkParent()
      return receipt
    } finally {
      clearInterval(timer)
      watcher?.close()
      closeSync(fd)
      active.delete(controller)
    }
  }
  const runReadOnly = (request: ReadOnlyRequest, options?: DelegatedTurnOptions) => runConfined(request, 'read-only', options)
  const runWorktree = (request: ReadOnlyRequest & { inWorktree?: boolean }, options?: DelegatedTurnOptions) =>
    runConfined(request, 'workspace-write', options)
  ctx.provide('agyAcpDelegation', { version: 1, runReadOnly: request => runReadOnly(request) } satisfies AgyAcpDelegation)
  return { runReadOnly, runWorktree }
}
