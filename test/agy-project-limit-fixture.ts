import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createEmbeddedAgyAdapter } from '../src/adapter/agents/agy-adapter.ts'
import type { SessionUpdatePayload, SessionPromptResult } from '../src/adapter/acp/protocol.ts'
import { runAgyDelegatedPrompt, type DelegatedRunnerHost } from '../src/adapter/engines/agy/runtime/delegated-runner.ts'
import type { DelegatedTurnOptions } from '../src/adapter/engines/agy/runtime/session-pool-helpers.ts'

export const spendingLimit = 'Your project has reached its spending limit. Contact your administrator to increase the limit.'
export const diagnostic = 'RESOURCE_EXHAUSTED (code 429): ' + spendingLimit
export const notice = '\n⚠ ' + spendingLimit + '\n'
export const neon = 'gemini-4-neon'

function varint(value: number) {
  const bytes = []
  while (value >= 128) {
    bytes.push((value & 127) | 128)
    value >>>= 7
  }
  return Buffer.from([...bytes, value])
}

export function field(id: number, value: string | Buffer) {
  const data = Buffer.from(value)
  return Buffer.concat([varint(id * 8 + 2), varint(data.length), data])
}

export function nativeErrorDetail({ message = spendingLimit, status = diagnostic, copy = diagnostic, raw = 'HTTP 429' } = {}) {
  return Buffer.concat([field(1, message), field(2, status), field(3, raw), field(9, copy)])
}

export function nativeErrorPayload(detail = nativeErrorDetail()) {
  return Buffer.concat([
    Buffer.from([8, 17]), field(5, 'metadata'),
    field(24, Buffer.concat([field(3, detail), field(4, 'context')])),
    Buffer.from([16, 128, 1]),
  ])
}

type Request = { accountId: string; prompt: string; signal: AbortSignal; model: string; cwd: string }
type Turn = Request & {
  emit(update: SessionUpdatePayload): void
  permission(): Promise<unknown>
  reject(steps?: number[], payload?: string | Buffer): void
  say(text: string): void
}
export function projectLimitFixture(dir: string) {
  const conversations = join(dir, 'conversations')
  mkdirSync(conversations, { recursive: true })
  const accounts = ['alpha-project', 'alpha-project', undefined, 'beta-project', 'gamma-project'].map((gcpProjectId, i) => ({
    id: 'abcde'[i]!, gcpProjectId, enabled: true, authStatus: 'logged_in', families: {},
  }))
  const blocked = new Set<string>()
  const calls: Request[] = []
  const failures: { id: string; message: string; code?: string; resetAt?: number }[] = []
  const releases: string[] = []
  const state = {
    strict: false, active: true, image: true, effort: 'high', acquire() {}, recordUsage() {},
    async prompt(turn: Turn): Promise<SessionPromptResult> {
      if (turn.accountId === 'a') {
        turn.reject()
        turn.say(notice)
      } else turn.say('completed by ' + turn.accountId)
      return { stopReason: 'end_turn' }
    },
  }
  const isAccountEligible = (id: string) => !blocked.has(id)
  const run = (request: Request, options: DelegatedTurnOptions) => {
    const { accountId, model, prompt, signal, cwd } = request
    calls.push(request)
    const sessionId = options.resumeThreadId ?? accountId + '-' + calls.length
    const configOptions = [['mode', 'default'], ['model', model], ['thought_level', 'high']]
      .map(([id, currentValue]) => ({ id, currentValue, type: 'select' }))
    const host = {
      accountProvider: {
        isAccountEligible,
        getProfile: () => accounts.find(a => a.id === accountId),
        acquireQuotaLease: async () => {
          state.acquire()
          return { accountId, env: { ANTIGRAVITY_APP_DATA_DIR: dir }, release() { releases.push(sessionId) } }
        },
      },
      lifetimeSignal: new AbortController().signal,
      getAccountGenerationSignal: () => new AbortController().signal,
      getConfig: () => ({ enabled: true }),
      resolveBin: () => process.execPath,
      getQuotaSample: () => undefined,
      selectAdvertisedModel: async () => ({ currentModel: model, configOptions, route: {} }),
      recordTurnUsage: state.recordUsage, reportAccountSuccess() {},
      reportAccountFailure(id: string, _model: string, error: Error, opts: object) {
        failures.push({ id, message: error.message, ...opts })
        blocked.add(id)
      },
      async newClient(...args: Parameters<DelegatedRunnerHost['newClient']>) {
        let emit: Turn['emit']
        const client = {
          pid: process.pid, dispose() {},
          sessionNew: async () => ({ sessionId, configOptions }),
          sessionLoad: async () => ({ sessionId, configOptions }),
          onSessionUpdate(_id: string, listener: Turn['emit']) { emit = listener },
          sessionPrompt() {
            return state.prompt({
              ...request, emit,
              permission: () => args[4]({ sessionId, toolCall: { toolCallId: 'x', name: 'read_file' }, options: [] }),
              say: text => emit({ sessionUpdate: 'agent_message_chunk', messageId: sessionId, content: { type: 'text', text } }),
              reject(steps = [14, 17], payload: string | Buffer = nativeErrorPayload()) {
                const db = new DatabaseSync(join(conversations, sessionId + '.db'))
                try {
                  db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)')
                  const insert = db.prepare('INSERT INTO steps VALUES(?, ?, ?)')
                  steps.forEach((type, idx) => insert.run(idx, type, Buffer.from(type === 17 ? payload : '')))
                } finally { db.close() }
              },
            })
          },
        }
        return { initResult: { agentCapabilities: { loadSession: true } }, client, closed: Promise.resolve() }
      },
    } as unknown as DelegatedRunnerHost
    return runAgyDelegatedPrompt(host, accountId, model, prompt, () => ({
      workspaceRoot: cwd, mode: 'workspace-write', approval: 'never',
    } as never), signal, options)
  }
  const adapter = createEmbeddedAgyAdapter({
    active: true, canConfine: () => true, getConfig: () => ({ enabled: true }), resolveBin: () => process.execPath,
    accounts: { getAccountStates: () => accounts, isAccountEligible,
      getModelRouting: () => state.strict ? { models: { [neon]: { accountId: 'a', fallback: 'strict' } } } : undefined },
    pool: {
      getAccountHealthSnapshots: () => structuredClone(accounts), refreshAccountQuota: async () => {}, refreshModels: async () => {},
      getStatus: () => ({ models: [{ value: neon, name: 'Neon', efforts: ['high'] }] }),
      getAccountCatalogSnapshot: (id: string) => ({ models: [neon], complete: true, unsupportedModels: [],
        modelEfforts: { [neon]: [id === 'd' ? state.effort : 'high'] }, image: id !== 'd' || state.image }),
    },
    delegation: { runWorktree: run },
  } as never)
  const execute = (signal = new AbortController().signal, options: { resumeThreadId?: string; requiresImage?: boolean } = {}) => adapter.executeTurn({
    agent: 'agy', command: process.execPath, accountId: 'a', allowWrite: true, parentAgent: {} as never,
    cliModel: neon, cliEffort: 'high', prompt: 'hello', cwd: dir, timeoutMs: 10_000, signal, ...options,
    agyLiveTerminalPolicy: () => ({ active: state.active, allowWrite: true, reviewEnabled: false }),
  })
  return { adapter, accounts, state, blocked, calls, releases, failures, execute }
}
