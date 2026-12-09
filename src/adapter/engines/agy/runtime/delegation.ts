import { randomUUID } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, realpathSync, statSync } from 'node:fs'
import type { Context } from '@deepseek-ai/cordis'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import { policyKey, type SessionPolicy } from './permission-manager.ts'
import type { AcpSessionPool, DelegatedTurnOptions } from './session-pool.ts'

type Agent = NonNullable<ToolExecution['agent']>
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
  ctx.on('session/disposed', session => revoke(session.id), { global: true })
  ctx.effect(() => () => lifetime.abort())
  async function runReadOnly({ parent, accountId, model, cwd, prompt, signal }: ReadOnlyRequest, options?: DelegatedTurnOptions) {
    if (!parent?.session || !(signal instanceof AbortSignal) || typeof prompt !== 'string' || !prompt.trim() ||
        typeof accountId !== 'string' || !accountId || typeof model !== 'string' || !model.trim() || typeof cwd !== 'string')
      throw new Error('Invalid read-only delegation request')
    const parentId = parent.session.id
    const controller = new AbortController()
    const scoped = AbortSignal.any([signal, controller.signal, lifetime.signal])
    const policy = (owner: Agent): SessionPolicy => {
      scoped.throwIfAborted()
      if (ctx.agents.get(owner.session.id) !== owner) throw new Error('Delegation requires a live local Agent')
      const p = pool.policy(owner.session.id)
      if (ctx.get('workingDirectory')?.get(owner.session) !== cwd || p.workspaceRoot !== cwd || realpathSync.native(cwd) !== cwd) {
        throw new Error('Delegation requires the exact physical session cwd')
      }
      return p
    }
    const original = policyKey(policy(parent))
    const fd = openSync(cwd, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW)
    const identity = fstatSync(fd, { bigint: true })
    const checkParent = () => {
      const current = statSync(cwd, { bigint: true })
      if (policyKey(policy(parent)) !== original || current.dev !== identity.dev || current.ino !== identity.ino)
        throw new Error('Delegation authority changed')
    }
    const childId = randomUUID() as Agent['session']['id']
    const owners = new Set<string>([parentId])
    active.set(controller, owners)
    try {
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
          session.append('sandbox/mode', { mode: 'read-only', source: 'delegation' })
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
        const authority = () => {
          checkParent()
          const p = policy(child)
          if (child === parent || child.session.id !== childId || child.session.header.parentSession !== parentId ||
              p.mode !== 'read-only' || p.approval !== 'never') throw new Error('Read-only child authority unavailable')
          return p
        }
        receipt = await pool.runDelegatedPrompt(accountId, model, prompt, authority, () => policy(parent), scoped, options)
      } finally {
        owners.delete(childId)
        await handle.dispose()
      }
      checkParent()
      return receipt
    } finally {
      closeSync(fd)
      active.delete(controller)
    }
  }
  ctx.provide('agyAcpDelegation', { version: 1, runReadOnly: request => runReadOnly(request) } satisfies AgyAcpDelegation)
  async function withParentAuthority<T>(parent: Agent, signal: AbortSignal, run: (scoped: AbortSignal) => Promise<T>) {
    signal.throwIfAborted()
    if (ctx.agents.get(parent.session.id) !== parent) throw new Error('Delegation requires a live local Agent')
    const controller = new AbortController()
    active.set(controller, new Set([parent.session.id]))
    try {
      return await run(AbortSignal.any([lifetime.signal, signal, controller.signal]))
    } finally {
      active.delete(controller)
    }
  }
  return { runReadOnly, withParentAuthority }
}
