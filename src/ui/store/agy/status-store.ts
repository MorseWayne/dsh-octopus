import { consumeSharedStream } from '../../shared-stream.ts'
import { watchStreamMode } from '../../stream-budget.ts'
import type { StatusSnapshot } from '../../../core/agy-types.ts'
import { initialSnapshot, reduceSnapshot, type SnapshotState } from './snapshot-state.ts'

export interface EventSourceLike {
  addEventListener(type: string, listener: (ev: MessageEvent<string>) => void): void
  removeEventListener(type: string, listener: (ev: MessageEvent<string>) => void): void
  close(): void
}

export interface StatusStoreDeps {
  fetchStatus?: (signal: AbortSignal) => Promise<StatusSnapshot | null>
  createEventSource?: (url: string) => EventSourceLike | null
  closeGraceMs?: number
  setTimeoutFn?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>
  clearTimeoutFn?: (id: ReturnType<typeof setTimeout>) => void
}

export interface StatusStore {
  getSnapshot(): SnapshotState
  subscribe(listener: () => void): () => void
  subscribePassive(listener: () => void): () => void
  applyStatus(next: StatusSnapshot): void
  dispose(): void
}

export function isValidSnapshot(v: unknown): v is StatusSnapshot {
  if (!v || typeof v !== 'object') return false
  const s = v as Partial<StatusSnapshot>
  return Number.isFinite(s.updatedAt) && Array.isArray(s.accounts) && Array.isArray(s.sessions)
    && s.sessions.every(row => row && typeof row.dshSessionKey === 'string' && row.dshSessionKey.trim().length > 0)
}

function resolveStoreApiUrl(path: string): string {
  if (
    path.startsWith('/') &&
    typeof document !== 'undefined' &&
    typeof document.querySelector === 'function' &&
    document.querySelector('base[href]') &&
    document.baseURI
  ) {
    try {
      return new URL(path.slice(1), document.baseURI).toString()
    } catch {
      // fall through
    }
  }
  return path
}

async function defaultFetchStatus(signal: AbortSignal): Promise<StatusSnapshot | null> {
  if (typeof fetch !== 'function') return null
  const res = await fetch(resolveStoreApiUrl('/plugins/agy-acp/status'), {
    signal,
    credentials: 'same-origin',
    cache: 'no-store',
  })
  if (!res.ok) return null
  const data: unknown = await res.json()
  return isValidSnapshot(data) ? data : null
}

function defaultCreateEventSource(url: string): EventSourceLike | null {
  const Ctor = (globalThis as unknown as { EventSource?: new (u: string) => EventSourceLike }).EventSource
  if (typeof Ctor !== 'function') return null
  return new Ctor(resolveStoreApiUrl(url))
}

/**
 * Shared singleton SSE + Snapshot store with ref-counted grace-period teardown.
 * Multiple UI mounts (header badge, modal, settings section, plugin row) share ONE EventSource.
 */
export function createStatusStore(deps: StatusStoreDeps = {}): StatusStore {
  const fetchStatus = deps.fetchStatus ?? defaultFetchStatus
  const createEventSource = deps.createEventSource ?? defaultCreateEventSource
  const closeGraceMs = deps.closeGraceMs ?? 1_500
  const setTimer = deps.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms))
  const clearTimer = deps.clearTimeoutFn ?? ((id) => clearTimeout(id))

  let state: SnapshotState = initialSnapshot
  const listeners = new Set<() => void>()
  const passiveListeners = new Set<() => void>()
  let es: EventSourceLike | null = null
  let onStatusHandler: ((ev: MessageEvent<string>) => void) | null = null
  let onErrorHandler: (() => void) | null = null
  let closeTimer: ReturnType<typeof setTimeout> | null = null
  let generation = 0
  let unwatch: (() => void) | undefined
  let shared: AbortController | undefined
  let read: AbortController | undefined
  let pollTimer: ReturnType<typeof setTimeout> | undefined
  let disposed = false

  const emit = (): void => {
    for (const listener of new Set([...listeners, ...passiveListeners])) {
      try {
        listener()
      } catch {
        // isolate subscriber errors
      }
    }
  }

  const commit = (next: SnapshotState): void => {
    if (next.status === state.status && next.stream === state.stream && next.failed === state.failed) {
      return
    }
    state = next
    emit()
  }

  const dispatch = (event: Parameters<typeof reduceSnapshot>[1]): void => {
    if (disposed) return
    commit(reduceSnapshot(state, event))
  }

  const closeConnection = (): void => {
    generation++
    shared?.abort()
    shared = undefined
    read?.abort()
    read = undefined
    if (pollTimer !== undefined) clearTimer(pollTimer)
    pollTimer = undefined
    if (es) {
      if (onStatusHandler) es.removeEventListener('status', onStatusHandler)
      if (onErrorHandler) es.removeEventListener('error', onErrorHandler)
      try {
        es.close()
      } catch {
        // ignore close errors
      }
      es = null
      onStatusHandler = null
      onErrorHandler = null
    }
    if (!disposed && (state.stream === 'live' || state.stream === 'polling')) {
      // Never show a stale snapshot as live after closing SSE during idle grace teardown.
      commit({ ...state, stream: 'connecting' })
    }
  }

  const readStatus = async (poll: boolean): Promise<void> => {
    if (read || disposed) return
    const controller = new AbortController()
    read = controller
    try {
      const snap = await fetchStatus(controller.signal)
      if (!controller.signal.aborted) {
        dispatch(snap ? { type: poll ? 'poll' : 'initial', value: snap } : { type: 'readFailed' })
      }
    } catch {
      if (!controller.signal.aborted) dispatch({ type: 'readFailed' })
    } finally {
      if (read === controller) {
        read = undefined
        if (poll) pollTimer = setTimer(() => void readStatus(true), 15_000)
      }
    }
  }

  const ensureConnected = (): void => {
    const controller = new AbortController()
    const subscription = consumeSharedStream({ kind: 'agy' }, controller.signal, {
      onEvent: (event, data) => {
        if (event === 'status' && isValidSnapshot(data)) dispatch({ type: 'sse', value: data })
      },
    })
    if (subscription) {
      shared = controller
      void subscription.then(result => {
        if (controller.signal.aborted || disposed) return
        shared = undefined
        dispatch({ type: 'disconnect' })
        if (result === 'poll') void readStatus(true)
        else pollTimer = setTimer(ensureConnected, 3_000)
      })
      return
    }
    if (!es) {
      // With no EventSource, another subscriber must not invalidate an in-flight GET.
      const gen = generation
      const created = createEventSource('/plugins/agy-acp/events')
      if (created) {
        es = created
        onStatusHandler = (ev: MessageEvent<string>): void => {
          if (disposed || gen !== generation) return
          try {
            const parsed: unknown = JSON.parse(ev.data)
            if (isValidSnapshot(parsed)) {
              dispatch({ type: 'sse', value: parsed })
            }
          } catch {
            // ignore malformed frame
          }
        }
        onErrorHandler = (): void => {
          if (disposed || gen !== generation) return
          dispatch({ type: 'disconnect' })
        }
        created.addEventListener('status', onStatusHandler)
        created.addEventListener('error', onErrorHandler)
      }
    }

    if (!state.status || !es) void readStatus(false)
  }

  const detach = (): void => {
    closeConnection()
    unwatch?.()
    unwatch = undefined
  }

  return {
    getSnapshot(): SnapshotState {
      return state
    },
    subscribe(listener: () => void): () => void {
      if (disposed) return () => {}
      listeners.add(listener)
      if (closeTimer !== null) {
        clearTimer(closeTimer)
        closeTimer = null
      }
      unwatch ??= watchStreamMode('agy', mode => {
        closeConnection()
        if (mode === 'stream') ensureConnected()
        if (mode === 'poll') void readStatus(true)
      })
      let active = true
      return () => {
        if (!active) return
        active = false
        listeners.delete(listener)
        if (listeners.size === 0 && closeTimer === null && !disposed) {
          closeTimer = setTimer(() => {
            closeTimer = null
            if (listeners.size === 0) {
              detach()
            }
          }, closeGraceMs)
        }
      }
    },
    subscribePassive(listener: () => void): () => void {
      passiveListeners.add(listener)
      return () => {
        passiveListeners.delete(listener)
      }
    },
    applyStatus(next: StatusSnapshot): void {
      if (isValidSnapshot(next)) {
        dispatch({ type: 'action', value: next })
      }
    },
    dispose(): void {
      disposed = true
      if (closeTimer !== null) {
        clearTimer(closeTimer)
        closeTimer = null
      }
      detach()
      listeners.clear()
      passiveListeners.clear()
    },
  }
}

let sharedStore: StatusStore | null = null

export function getSharedStatusStore(): StatusStore {
  if (!sharedStore) {
    sharedStore = createStatusStore()
  }
  return sharedStore
}
