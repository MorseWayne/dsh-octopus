import { randomUUID } from 'node:crypto'
import { lstatSync, realpathSync } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import { buildSessionHeader, checkSessionLog } from '@deepseek-ai/dsh-session'
import { ArraySessionData } from '@deepseek-ai/dsh-session-data'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import type { ProtectedRootOptions } from '../../../sandbox/paths.ts'
import { classifyWorkspaceRoot, hasSensitiveTargetInRoots } from '../../../sandbox/path-policy.ts'
import { resolveLinkedWorktreeGit } from '../../../sandbox/worktree-git.ts'
import { isWithinRoots, policyKey, type SessionPolicy } from './permission-manager.ts'
import type { AcpSessionPool, DelegatedTurnOptions } from './session-pool.ts'

type Agent = NonNullable<ToolExecution['agent']>

function linkedWorktreeCommonGitDir(cwd: string): string | undefined {
  return resolveLinkedWorktreeGit(cwd)?.commonDir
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
  const active = new Map<AbortController, { parentId: string; childId?: string }>()
  const lifetime = new AbortController()
  const revoke = (id: string, childOnly = false) => {
    for (const [run, owners] of active) {
      if (owners.childId === id || (!childOnly && owners.parentId === id)) run.abort()
    }
  }
  ctx.on('session/event', (session, event) => {
    // Workspace root changes revoke both parent and child; child sandbox/approval mutations revoke only the child.
    // Toggling main-session approval/preset/sandbox never aborts already-confined background subtasks.
    if (event.type === 'workspace-root/change') revoke(session.id)
    else if (['sandbox/mode', 'approval/policy'].includes(event.type)) revoke(session.id, true)
  }, { global: true })
  ctx.on('workspace/session-stop', ({ sessionIds }) => {
    for (const id of new Set(sessionIds)) revoke(id)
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
    const protectedOpts = () =>
      (ctx.get('octopusProtectedRoots') as (() => ProtectedRootOptions) | undefined)?.()
    const policy = (owner: Agent, allowParentReadOnlyInWorktree = false): SessionPolicy => {
      scoped.throwIfAborted()
      if (ctx.get('workspaceRegistry')?.archivedSessionIds?.includes(parentId))
        throw new Error('Cannot delegate from an archived session')
      if (ctx.agents.get(owner.session.id) !== owner) throw new Error('Delegation requires a live local Agent')
      const p = pool.policy(owner.session.id)
      if (realpathSync.native(cwd) !== cwd || ctx.get('workingDirectory')?.get(owner.session) !== p.workspaceRoot) {
        throw new Error('Delegation requires a physical local workspace')
      }
      if (owner === parent && mode === 'workspace-write') {
        const blockReadOnlyParent = !(inWorktree && allowParentReadOnlyInWorktree)
        if ((blockReadOnlyParent && p.mode === 'read-only') || (!inWorktree && !isWithinRoots([cwd], p.workspaceRoot, p.additionalWritableRoots)))
          throw new Error('Delegated workspace is outside the parent write policy')
      } else if (owner === parent && mode === 'read-only') {
        const opts = protectedOpts()
        if (classifyWorkspaceRoot(cwd, { ...opts, requirePhysical: true }) !== 'project') {
          throw new Error('Delegation requires a safe physical project directory')
        }
        const allowedReadRoots = [p.workspaceRoot, ...(p.additionalWritableRoots ?? [])]
        if (
          !allowedReadRoots.includes(cwd) &&
          (!isWithinRoots([cwd], p.workspaceRoot, p.additionalWritableRoots) ||
            hasSensitiveTargetInRoots([cwd], p.workspaceRoot, p.additionalWritableRoots))
        ) {
          throw new Error('Delegated read-only workspace must stay within the parent workspace without sensitive segments')
        }
      } else if (p.workspaceRoot !== cwd) {
        throw new Error('Delegation requires the exact physical session cwd')
      }
      return p
    }
    const parentInitial = policy(parent, false)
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
    const owners: { parentId: string; childId?: string } = { parentId }
    active.set(controller, owners)
    try {
      const checkParent = () => {
        // Switching the main session into Plan (read-only) mode must never kill an already-running
        // confined background worktree subtask; only workspace-root relocation or disposal revokes it.
        const currentParent = policy(parent, true)
        if (currentParent.workspaceRoot !== parentInitial.workspaceRoot)
          throw new Error('Delegation workspace root changed')
      }
      const childId = randomUUID() as Agent['session']['id']
      checkParent()
      const childMeta = {
        parentSession: parentId,
        origin: 'subagent' as const,
        cwd,
        delegationDepth: (parent.session.header.delegationDepth ?? 0) + 1,
      }
      const setup = (childCtx: Context, child: Agent) => {
        checkParent()
        if (child === parent || child.session === parent.session || child.session.id !== childId ||
            child.session.header.parentSession !== parentId) throw new Error('Invalid delegation child')
        childCtx.tools.restrict({ allow: [] })
        // Sandbox event types are contributed by host plugins outside this bundle's peer dependencies.
        const session: { append(type: string, data: object): unknown } = child.session
        session.append('sandbox/mode', { mode, source: 'delegation' })
        session.append('approval/policy', { policy: 'never', source: 'delegation' })
        return { commit: checkParent }
      }
      // Prefer DSH's standard in-memory ArraySessionData so ephemeral policy-probe child agents
      // pass the full host setup pipeline without polluting ~/.dsh/sessions/ on disk.
      const sessionData = ctx.get('sessionData')
      if (!sessionData || typeof ctx.agents.createFromData !== 'function')
        throw new Error('AGY requires in-memory DSH session support')
      const handle = await ctx.agents.createFromData(
        new ArraySessionData(
          checkSessionLog(childId, buildSessionHeader(childId, childMeta), undefined, undefined, 'snapshot'),
          sessionData,
        ),
        { signal: scoped, setup },
      )
      let receipt: Awaited<ReturnType<AcpSessionPool['runDelegatedPrompt']>>
      try {
        const child = handle.agent
        // Initial agent/created hooks may record the preset matching the two knobs above.
        // No prompt has started. Arm revocation after creation and verify the final policy before execution.
        owners.childId = childId
        const childPolicy = policyKey(narrowChildPolicy(policy(child)))
        const authority = () => {
          checkParent()
          const confined = narrowChildPolicy(policy(child))
          if (child === parent || child.session.id !== childId || child.session.header.parentSession !== parentId ||
              policyKey(confined) !== childPolicy || confined.mode !== mode || confined.approval !== 'never' ||
              (mode === 'workspace-write' && confined.additionalWritableRoots?.length)) throw new Error('Confined child authority unavailable')
          return confined
        }
        receipt = await pool.runDelegatedPrompt(accountId, model, prompt, authority, () => policy(parent), scoped, options)
      } finally {
        try { options?.onPhase?.('teardown') } catch { /* Always dispose the child. */ }
        delete owners.childId
        await handle.dispose()
      }
      checkParent()
      return receipt
    } finally {
      active.delete(controller)
    }
  }
  const runReadOnly = (request: ReadOnlyRequest, options?: DelegatedTurnOptions) => runConfined(request, 'read-only', options)
  const runWorktree = (request: ReadOnlyRequest & { inWorktree?: boolean }, options?: DelegatedTurnOptions) =>
    runConfined(request, 'workspace-write', options)
  ctx.provide('agyAcpDelegation', { version: 1, runReadOnly: request => runReadOnly(request) } satisfies AgyAcpDelegation)
  return { runReadOnly, runWorktree }
}
