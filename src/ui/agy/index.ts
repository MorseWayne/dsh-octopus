import type { Context } from '@deepseek-ai/cordis'
import React from 'react'
import ReactDOM from 'react-dom'
import { equalModelAccountRouting } from '../../core/agy-account-routing.ts'
import { effortLabel } from '../../core/agy-effort.ts'
import {
  MIRROR_TOOL_NAME,
  type AcpModelOption,
  type McpToolCatalogSnapshot,
  type ReviewProviderOption,
  type SessionSummary,
  type StatusSnapshot,
} from '../../core/agy-types.ts'
import { sessionAccountLabel } from './account-display.ts'
import { canNavigateToSharedTools, openSharedToolsSettings } from '../octopus-navigation.ts'
import { AccountsPanel } from './accounts-panel.ts'
import { ConfigFieldset, ConfigPanel, type ConfigPanelActions, type Operation } from './config-panel.ts'
import { EnvSetupBanner } from './env-setup-banner.ts'
import { AgyAcpToolRow, type AgyToolViewSlotProps, type PrimitivesModule } from './mirror-tool-view.ts'
import { postJson, resetSessions, type SessionResetTarget } from './panel-actions.ts'
import { accountAttention } from './runtime-display.ts'
import { SessionsPanel } from './sessions-panel.ts'
import { snapshotNotice, type SnapshotState } from './snapshot-state.ts'
import { getSharedStatusStore } from './status-store.ts'
import { ensureAgyAcpStyles, styles, theme } from './theme.ts'
import { formatTime, formatTokens } from './ui-primitives.ts'

export { ConfigFieldset }

export const name = 'dsh-agy-acp-client'
export const inject = ['slots']

const h = React.createElement

interface SlotOwnerProps {
  sessionId?: string | undefined
  view?: string
}

interface ClientContext extends Context {
  slots: {
    entries?(name: string): ReadonlyArray<{ options: { id?: string; key?: string } }>
    inject(name: string, register: () => () => void): () => void
    register(
      opts: { name: string; id?: string; key?: string; order?: number; label?: string | undefined; inject?: (sessionId: string) => SlotOwnerProps },
      Component: React.ComponentType<never>,
    ): () => void
  }
}

function contextLabel(s: SessionSummary): string {
  if (s.contextUsed == null) return '待上报'
  if (!(s.contextSize > 0)) return `${formatTokens(s.contextUsed)}（容量未知）`
  return `${formatTokens(s.contextUsed)} / ${formatTokens(s.contextSize)}（${((100 * s.contextUsed) / s.contextSize).toFixed(1)}%）`
}

function sameModels(a: AcpModelOption[], b: AcpModelOption[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!
    const y = b[i]!
    if (x.value !== y.value || x.name !== y.name || x.efforts.length !== y.efforts.length) return false
    for (let j = 0; j < x.efforts.length; j++) {
      if (x.efforts[j] !== y.efforts[j]) return false
    }
  }
  return true
}

function sameReviewProviders(a: ReviewProviderOption[], b: ReviewProviderOption[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i]!.id !== b[i]!.id || a[i]!.name !== b[i]!.name) return false
  }
  return true
}

function sameCatalog(a: McpToolCatalogSnapshot | undefined, b: McpToolCatalogSnapshot | undefined): boolean {
  if (a === b) return true
  if (!a || !b) return false
  if (
    a.source !== b.source ||
    a.eagerCount !== b.eagerCount ||
    a.lazyCount !== b.lazyCount ||
    a.offCount !== b.offCount ||
    a.estimatedEagerBytes !== b.estimatedEagerBytes ||
    a.budgetBytes !== b.budgetBytes ||
    a.tools.length !== b.tools.length
  ) {
    return false
  }
  for (let i = 0; i < a.tools.length; i++) {
    const x = a.tools[i]!
    const y = b.tools[i]!
    if (
      x.name !== y.name ||
      x.groupId !== y.groupId ||
      x.effectiveMode !== y.effectiveMode ||
      x.estimatedBytes !== y.estimatedBytes
    ) {
      return false
    }
  }
  return true
}

function useStableValue<T>(value: T, isEqual: (a: T, b: T) => boolean): T {
  const [stable, setStable] = React.useState(() => value)
  if (isEqual(stable, value)) return stable
  setStable(() => value)
  return value
}

function sameConfig(a: StatusSnapshot['config'] | undefined, b: StatusSnapshot['config'] | undefined): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.agyBin === b.agyBin &&
    a.workspaceRoot === b.workspaceRoot &&
    a.defaultModel === b.defaultModel &&
    a.defaultEffort === b.defaultEffort &&
    a.autoReviewProvider === b.autoReviewProvider &&
    a.autoReviewModel === b.autoReviewModel &&
    a.autoReviewEffort === b.autoReviewEffort &&
    a.mcpBridge === b.mcpBridge &&
    a.mcpExposeOverlappingTools === b.mcpExposeOverlappingTools &&
    equalModelAccountRouting(a.modelAccountRouting, b.modelAccountRouting) &&
    a.quotaAwareScheduling === b.quotaAwareScheduling &&
    a.sessionIdleTtlMs === b.sessionIdleTtlMs &&
    a.requestTimeoutMs === b.requestTimeoutMs &&
    a.geoFenceMode === b.geoFenceMode &&
    JSON.stringify(a.mcpToolPolicy ?? null) === JSON.stringify(b.mcpToolPolicy ?? null)
  )
}

export interface StatusView extends SnapshotState {
  applyStatus: (next: StatusSnapshot) => void
}

function useAgyAcpStatus(): StatusView {
  const store = getSharedStatusStore()
  const snapshot: SnapshotState =
    typeof React.useSyncExternalStore === 'function'
      ? React.useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
      : (() => {
          const [snap, setSnap] = React.useState(store.getSnapshot)
          React.useEffect(() => {
            setSnap(store.getSnapshot())
            return store.subscribe(() => setSnap(store.getSnapshot()))
          }, [store])
          return snap
        })()
  const applyStatus = React.useCallback((next: StatusSnapshot) => store.applyStatus(next), [store])
  return { ...snapshot, applyStatus }
}

function resolveAgyLocale(locale?: 'en' | 'zh'): 'en' | 'zh' {
  if (locale === 'en' || locale === 'zh') return locale
  if (typeof document !== 'undefined') {
    const lang = document.documentElement?.lang?.toLowerCase() ?? ''
    if (lang.startsWith('en')) return 'en'
  }
  return 'zh'
}

export type AgyEntryTarget =
  | { section: 'accounts'; focus?: 'accounts' | 'add-personal' | 'add-enterprise' }
  | { section: 'env'; focus?: 'check' | 'install' }
  | { section: 'config'; focus?: 'agy-bin' }

export interface AgyUnsavedGuard {
  requestLeave(proceed: () => void): void
  openTarget?(target: AgyEntryTarget): void
}

export function leaveAgy(guard: AgyUnsavedGuard | null | undefined, proceed: () => void) {
  if (guard) guard.requestLeave(proceed)
  else proceed()
}

/** Embedded accounts and runtime settings console. */
export function AgyAcpSettingsSection(props?: {
  locale?: 'en' | 'zh'
  onOpenDelegationSharedTools?: (() => void) | undefined
  guardRef?: React.MutableRefObject<AgyUnsavedGuard | null> | undefined
}): React.ReactNode {
  const customJump = props?.onOpenDelegationSharedTools
  const handleOpenDelegationSharedTools = React.useCallback(() => {
    if (customJump) customJump()
    else openSharedToolsSettings()
  }, [customJump])
  return h(SettingsView, {
    ...useAgyAcpStatus(),
    initialPanel: 'accounts',
    locale: resolveAgyLocale(props?.locale),
    onOpenDelegationSharedTools: handleOpenDelegationSharedTools,
    ...(props?.guardRef ? { guardRef: props.guardRef } : {}),
  })
}

type Panel = 'sessions' | 'accounts' | 'config'

function renderConnectionPill(
  status: StatusSnapshot,
  stream: SnapshotState['stream'],
  notice: string,
): React.ReactNode {
  const connected = !notice && status.enabled && status.connected
  const dotColor = notice
    ? theme.stateWarn
    : !status.enabled
      ? theme.stateIdle
      : connected
        ? theme.stateSuccess
        : theme.stateIdle
  const label = notice
    ? stream === 'offline'
      ? '实时连接中断'
      : '等待实时连接'
    : !status.enabled
      ? '插件已停用'
      : connected
        ? `ACP 已连接 · ${[status.agentName, status.agentVersion, status.tierName].filter(Boolean).join(' · ') || 'agy acp'}`
        : status.accounts.some(a => a.enabled) ? 'ACP 待机（首轮对话自动建连）' : '等待添加或启用账号'
  return h(
    'span',
    { className: 'agy-acp-pill' },
    h('span', { className: 'agy-acp-dot', style: { backgroundColor: dotColor } }),
    label,
  )
}

export function SettingsView({
  status,
  stream,
  failed,
  applyStatus,
  initialPanel = 'sessions',
  inModal = false,
  locale,
  onOpenDelegationSharedTools,
  guardRef,
}: StatusView & {
  initialPanel?: Panel
  inModal?: boolean
  locale?: 'en' | 'zh' | undefined
  onOpenDelegationSharedTools?: (() => void) | undefined
  guardRef?: React.MutableRefObject<AgyUnsavedGuard | null> | undefined
}): React.ReactNode {
  const activeLocale = resolveAgyLocale(locale)
  const isEn = activeLocale === 'en'
  React.useEffect(() => {
    ensureAgyAcpStyles()
  }, [])

  const [panel, setPanel] = React.useState(initialPanel)
  const [operation, setOperation] = React.useState(null as Operation)
  const [sessionMsg, setSessionMsg] = React.useState('')
  const [modelMsg, setModelMsg] = React.useState('')
  const [refreshingModels, setRefreshingModels] = React.useState(false)
  const busy = operation !== null || refreshingModels
  const [configState, setConfigState] = React.useState({ dirty: false, validationError: '' })
  const onDirtyChange = React.useCallback((dirty: boolean, validationError: string) => {
    setConfigState(prev => prev.dirty === dirty && prev.validationError === validationError ? prev : { dirty, validationError })
  }, [])
  const currentDirty = panel === 'config' && configState.dirty
  const [pendingLeave, setPendingLeave] = React.useState<{
    proceed: () => void; origin: HTMLElement | null; error?: string
  } | null>(null)
  const [busyBlocked, setBusyBlocked] = React.useState(false)
  const configActionsRef = React.useRef<ConfigPanelActions | null>(null)
  const guardBannerRef = React.useRef<HTMLDivElement | null>(null)
  const [envFocusRequest, setEnvFocusRequest] = React.useState<{ seq: number; focus: 'check' | 'install' } | undefined>(undefined)
  const [accountsFocusRequest, setAccountsFocusRequest] = React.useState<{ seq: number; focus: 'accounts' | 'add-personal' | 'add-enterprise' } | undefined>(undefined)
  const [focusAgyBinSeq, setFocusAgyBinSeq] = React.useState(0)
  const focusSeqRef = React.useRef(0)
  const pendingTargetRef = React.useRef<AgyEntryTarget | null>(null)

  React.useLayoutEffect(() => {
    if (!busy) setBusyBlocked(false)
    if (!currentDirty) setPendingLeave(null)
  }, [busy, currentDirty])

  React.useLayoutEffect(() => {
    if (pendingLeave) guardBannerRef.current?.focus()
  }, [pendingLeave])

  const requestLeave = React.useCallback((proceed: () => void) => {
    if (busy) {
      setBusyBlocked(true)
      return
    }
    if (!currentDirty) {
      proceed()
      return
    }
    const origin = typeof document !== 'undefined' && typeof HTMLElement !== 'undefined' && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null
    setPendingLeave({ proceed, origin })
  }, [busy, currentDirty])

  const triggerTargetFocus = React.useCallback((target: AgyEntryTarget) => {
    const seq = ++focusSeqRef.current
    if (target.section === 'env') {
      setEnvFocusRequest({ seq, focus: target.focus ?? 'check' })
    } else if (target.section === 'accounts') {
      setAccountsFocusRequest({ seq, focus: target.focus ?? 'accounts' })
    } else if (target.section === 'config') {
      setFocusAgyBinSeq(seq)
    }
  }, [])

  const openTarget = React.useCallback((target: AgyEntryTarget) => {
    if (busy) {
      setBusyBlocked(true)
      return
    }
    if (!status) {
      pendingTargetRef.current = target
      return
    }
    if (target.section === 'env') {
      triggerTargetFocus(target)
      return
    }
    if (panel === target.section) {
      triggerTargetFocus(target)
      return
    }
    requestLeave(() => {
      setPanel(target.section)
      triggerTargetFocus(target)
    })
  }, [busy, status, panel, requestLeave, triggerTargetFocus])

  React.useEffect(() => {
    if (!status || !pendingTargetRef.current) return
    const queued = pendingTargetRef.current
    pendingTargetRef.current = null
    openTarget(queued)
  }, [status, openTarget])

  React.useImperativeHandle(guardRef, () => ({ requestLeave, openTarget }), [requestLeave, openTarget])

  const guardedDelegationJump = React.useMemo(() => onOpenDelegationSharedTools
    ? () => requestLeave(onOpenDelegationSharedTools)
    : undefined, [onOpenDelegationSharedTools, requestLeave])

  async function resolveLeave(action: 'keep' | 'discard' | 'save') {
    const actions = configActionsRef.current
    if (busy || !pendingLeave || !actions) return
    if (action === 'save') {
      const result = await actions.save()
      if (!configActionsRef.current) return // The owning slot closed while saving.
      if (!result.ok) {
        setPendingLeave({ ...pendingLeave, error: result.error || (isEn ? 'Save failed. Draft kept.' : '保存失败，草稿已保留。') })
        return
      }
    }
    if (action === 'discard') actions.discard()
    setPendingLeave(null)
    pendingLeave.origin?.focus()
    if (action !== 'keep') pendingLeave.proceed()
  }

  // Keep low-frequency config slices stable across SSE usage and session ticks.
  const stableConfig = useStableValue(status?.config, sameConfig)
  const stableModels = useStableValue(status?.models ?? [], sameModels)
  const stableReviewProviders = useStableValue(status?.reviewProviders ?? [], sameReviewProviders)
  const stableCatalog = useStableValue(status?.mcpToolCatalog, sameCatalog)

  const handleRefreshModels = React.useCallback(async (): Promise<void> => {
    setRefreshingModels(true)
    setModelMsg('')
    try {
      const res = await postJson('/plugins/agy-acp/models/refresh', {})
      if (res.status) applyStatus(res.status)
      setModelMsg(
        res.ok && Array.isArray(res.status?.models)
          ? `模型目录已刷新（共 ${res.status.models.length} 个模型）`
          : res.error || '模型目录刷新失败',
      )
    } finally {
      setRefreshingModels(false)
    }
  }, [applyStatus])

  const handleResetSessions = React.useCallback(
    async (target: SessionResetTarget): Promise<void> => {
      setOperation('resetSessions')
      setSessionMsg('')
      try {
        const res = await resetSessions(target)
        if (res.status) applyStatus(res.status)
        setSessionMsg(res.message)
      } finally {
        setOperation(null)
      }
    },
    [applyStatus],
  )

  const compatibilityNote = h('p', { className: 'agy-acp-muted' },
    '原生 Windows 支持尚不完整，建议在 Linux 上运行 DSH。使用 Windows 电脑通过浏览器或 SSH 连接 Linux 服务器不受影响。')
  if (!status) {
    return h(React.Fragment, null, compatibilityNote,
      h('p', { role: 'status', className: 'agy-acp-muted' },
        stream === 'offline' || failed ? '暂时无法读取 ACP 状态，等待连接恢复。' : '正在读取 ACP 状态…'))
  }

  const notice = snapshotNotice({ status, stream })
  const sessions = status.sessions
  const accounts = status.accounts
  const canRefreshModels = accounts.some(account => account.enabled)
  const attentionCount = accounts.filter(a => accountAttention(a, status.updatedAt, status.config?.geoFenceMode)).length

  return h(
    'div',
    { className: 'agy-acp-root', style: { padding: inModal ? '0' : '6px 4px', color: theme.textPrimary } },
    !inModal
      ? h(
          'div',
          { className: 'agy-acp-header' },
          h(
            'div',
            null,
            h('h2', { className: 'agy-acp-title' }, 'Antigravity ACP'),
            h('div', { className: 'agy-acp-subtitle' }, `运行控制台 · 快照更新于 ${formatTime(status.updatedAt)}`),
          ),
          renderConnectionPill(status, stream, notice),
        )
      : null,
    compatibilityNote,

    notice
      ? h('div', { role: 'status', className: 'agy-acp-notice agy-acp-notice--warn' }, notice)
      : null,

    h(EnvSetupBanner, {
      environment: status.environment,
      agentVersion: status.agentVersion,
      applyStatus,
      onOpenConfig: () => openTarget({ section: 'config', focus: 'agy-bin' }),
      onOpenAccounts: () => openTarget({ section: 'accounts', focus: 'accounts' }),
      focusRequest: envFocusRequest,
    }),

    !notice && status.enabled && !accounts.length && panel !== 'accounts'
      ? h('div', { className: 'agy-acp-notice', role: 'status' },
          h('span', null, '尚未添加账号。添加账号后才能使用 Antigravity 模型。'),
          h('button', { type: 'button', className: 'agy-acp-btn agy-acp-btn--sm', onClick: () => requestLeave(() => setPanel('accounts')) }, '前往添加账号'))
      : null,

    // Diagnostic error banner (from Phase 2 sanitized lastError)
    status.lastError
      ? h(
          'div',
          { role: 'alert', className: 'agy-acp-notice agy-acp-notice--error' },
          h(
            'div',
            { style: { flex: '1 1 280px', overflowWrap: 'anywhere' } },
            h('strong', { style: { color: theme.stateError } }, '目录/连接诊断：'),
            status.lastError,
          ),
          h(
            'button',
            {
              type: 'button',
              disabled: !canRefreshModels || refreshingModels || busy,
              onClick: () => void handleRefreshModels(),
              className: 'agy-acp-btn agy-acp-btn--sm',
            },
            refreshingModels ? '探测中…' : '重新探测目录',
          ),
        )
      : null,

    modelMsg
      ? h('div', { role: 'status', className: 'agy-acp-notice', style: { padding: '8px 12px' } }, modelMsg)
      : null,

    busyBlocked && busy
      ? h('div', { role: 'alert', className: 'agy-acp-notice agy-acp-notice--warn' },
          isEn ? 'Wait for the AGY operation to finish.' : '请等待 AGY 操作完成。')
      : null,

    pendingLeave && currentDirty
      ? h('div', {
          ref: guardBannerRef,
          tabIndex: -1,
          role: 'alertdialog',
          'aria-label': isEn ? 'Unsaved AGY configuration' : 'AGY 配置有未保存修改',
          className: 'agy-acp-guard-banner',
          'data-agy-unsaved-guard': 'true',
          onKeyDown: (event: React.KeyboardEvent) => {
            if (event.key !== 'Escape') return
            event.preventDefault()
            event.stopPropagation()
            void resolveLeave('keep')
          },
        },
        h('strong', null, isEn ? 'Save AGY main-chat changes before leaving?' : '离开前保存 AGY 主对话设置？'),
        h('span', null, isEn ? 'AGY saves separately from Octopus.' : 'AGY 与 Octopus 派单设置独立保存。'),
        (pendingLeave.error || configState.validationError)
          ? h('div', { role: 'alert', style: { color: theme.stateError } }, pendingLeave.error || configState.validationError)
          : null,
        h('div', { className: 'agy-acp-guard-actions' },
          h('button', {
            type: 'button', disabled: busy, className: 'agy-acp-btn agy-acp-btn--sm',
            onClick: () => void resolveLeave('keep'),
          }, isEn ? 'Keep editing' : '继续编辑'),
          h('button', {
            type: 'button', disabled: busy, className: 'agy-acp-btn agy-acp-btn--sm agy-acp-btn--danger',
            onClick: () => void resolveLeave('discard'),
          }, isEn ? 'Discard & leave' : '放弃修改并离开'),
          h('button', {
            type: 'button', disabled: busy || Boolean(configState.validationError),
            className: 'agy-acp-btn agy-acp-btn--sm agy-acp-btn--primary',
            onClick: () => void resolveLeave('save'),
          }, operation === 'save' ? (isEn ? 'Saving…' : '保存中…') : (isEn ? 'Save & leave' : '先保存再离开')),
        ))
      : null,

    // Segmented console navigation tabs
    h(
      'div',
      { role: 'group', 'aria-label': '控制台分区', className: 'agy-acp-tabs' },
      ...([
        ['sessions', `会话与用量 · ${sessions.length}${status.mcpBridge?.lastError ? '（桥接告警）' : ''}`],
        ['accounts', `账号与配额 · ${accounts.length}${attentionCount ? `（${attentionCount} 个快照告警）` : ''}`],
        ['config', `桥接配置${currentDirty ? ' · 未保存' : ''}`],
      ] as const).map(([key, label]) =>
        h(
          'button',
          {
            key,
            type: 'button',
            'aria-pressed': panel === key,
            onClick: () => {
              if (key === panel) return
              requestLeave(() => setPanel(key))
            },
            className: 'agy-acp-tab',
          },
          label,
        ),
      ),
    ),

    // Conditional mounting: only the active tab is mounted in the DOM.
    panel === 'sessions'
      ? h(SessionsPanel, {
          notice,
          sessions,
          persistedSessions: status.persistedSessions,
          accounts,
          capabilities: status.capabilities,
          mcpBridge: status.mcpBridge,
          usageTotals: status.usageTotals,
          busy,
          resettingSessions: operation === 'resetSessions',
          sessionMsg,
          onResetSessions: (target: SessionResetTarget) => void handleResetSessions(target),
          locale: activeLocale,
          onOpenDelegationSharedTools: guardedDelegationJump,
        })
      : panel === 'accounts'
        ? h(AccountsPanel, {
            accounts,
            accountUsage: status.accountUsage,
            models: stableModels,
            modelAccountRouting: stableConfig?.modelAccountRouting,
            refreshingModels,
            onRefreshModels: canRefreshModels ? handleRefreshModels : undefined,
            preferredAccountId: status.preferredAccountId,
            geoFenceMode: status.config?.geoFenceMode,
            agyFound: status.environment?.agyFound ?? true,
            activeLogin: status.activeLogin,
            serverPlatform: status.serverPlatform,
            applyStatus,
            focusRequest: accountsFocusRequest,
          })
        : stableConfig
          ? h(ConfigPanel, {
              config: stableConfig,
              hasPersistedConfig: Boolean(status.hasPersistedConfig),
              models: stableModels,
              reviewProviders: stableReviewProviders,
              mcpToolCatalog: stableCatalog,
              activeSessionCount: sessions.length,
              operation,
              refreshingModels,
              setOperation,
              onRefreshModels: canRefreshModels ? handleRefreshModels : undefined,
              onResetSessions: (target: SessionResetTarget) => void handleResetSessions(target),
              applyStatus,
              onDirtyChange,
              locale: activeLocale,
              onOpenDelegationSharedTools: guardedDelegationJump,
              actionsRef: configActionsRef,
              focusAgyBinSeq,
            })
          : null,
  )
}

function portalToBody(node: React.ReactNode): React.ReactNode {
  if (typeof document !== 'undefined' && document.body && typeof ReactDOM?.createPortal === 'function') {
    return ReactDOM.createPortal(node, document.body)
  }
  return node
}

/** Compact header badge + body-portaled console modal (`conversation.session.header.actions`). */
function AgyAcpConsoleWidget(props?: SlotOwnerProps): React.ReactNode {
  const [open, setOpen] = React.useState(false)
  const modalGuardRef = React.useRef<AgyUnsavedGuard | null>(null)
  const state = useAgyAcpStatus()
  const { status, stream } = state

  const dialogRef = React.useRef<HTMLDivElement>(null)
  const badgeRef = React.useRef<HTMLButtonElement>(null)
  const jumpAfterClose = React.useRef(false)
  const requestModalClose = React.useCallback(() => {
    leaveAgy(modalGuardRef.current, () => setOpen(false))
  }, [])

  React.useLayoutEffect(() => {
    if (!open) {
      if (jumpAfterClose.current) {
        jumpAfterClose.current = false
        openSharedToolsSettings()
      }
      return
    }
    const trigger = badgeRef.current
    dialogRef.current?.querySelector<HTMLButtonElement>('.agy-acp-modal-close')?.focus()
    return () => { if (!jumpAfterClose.current) trigger?.focus() }
  }, [open])

  React.useEffect(() => {
    ensureAgyAcpStyles()
  }, [])

  React.useEffect(() => {
    if (!open || typeof window === 'undefined') return
    const onKey = (ev: KeyboardEvent): void => {
      if (ev.key === 'Escape' && !ev.defaultPrevented) {
        ev.preventDefault()
        requestModalClose()
      }
    }
    window.addEventListener('keydown', onKey)
    const prevOverflow = typeof document !== 'undefined' && document.body ? document.body.style.overflow : ''
    if (typeof document !== 'undefined' && document.body) {
      document.body.style.overflow = 'hidden'
    }
    return () => {
      window.removeEventListener('keydown', onKey)
      if (typeof document !== 'undefined' && document.body) {
        document.body.style.overflow = prevOverflow
      }
    }
  }, [open, requestModalClose])

  const notice = snapshotNotice(state)
  const current = !notice ? status?.sessions.find(s => s.dshSessionKey === props?.sessionId) : undefined
  const enabledAccounts = status?.accounts.filter(a => a.enabled) ?? []
  const activeAcc =
    status?.accounts.find(a => a.isEffectiveActive) ??
    (status?.preferredAccountId
      ? status.accounts.find(a => a.id === status.preferredAccountId && a.enabled)
      : undefined) ??
    (enabledAccounts.length === 1 ? enabledAccounts[0] : undefined)
  const badgeLabel = notice
    ? `AGY·ACP · ${stream === 'offline' ? '实时连接中断' : '连接中'}`
    : current
      ? `AGY·ACP · 上下文 ${current.contextUsed == null ? '待上报' : formatTokens(current.contextUsed)}`
      : 'AGY·ACP'
  const hasGeoAlert = Boolean(
    status?.config?.geoFenceMode !== 'off' &&
      status?.accounts.some(a => a.enabled && a.egress?.status === 'unsupported'),
  )
  const missingAgy = status?.environment?.agyFound === false
  const dotColor =
    status?.lastError || hasGeoAlert
      ? theme.stateError
      : missingAgy
        ? theme.stateWarn
        : current
          ? theme.stateSuccess
          : theme.stateIdle

  const modal = open
    ? portalToBody(
        h(
          'div',
          {
            onClick: (ev: { target: unknown; currentTarget: unknown }) => {
              if (ev.target === ev.currentTarget) requestModalClose()
            },
            style: styles.modalOverlay,
          },
          h(
            'div',
            {
              ref: dialogRef,
              role: 'dialog',
              onKeyDown: (ev: React.KeyboardEvent<HTMLDivElement>) => {
                if (ev.key !== 'Tab' || ev.defaultPrevented) return
                const controls = Array.from(ev.currentTarget.querySelectorAll<HTMLElement>(
                  'button, input, a[href], select, textarea, summary, [tabindex="0"]',
                )).filter(el => el.tabIndex >= 0 && !el.matches(':disabled') && el.getClientRects().length)
                const first = controls[0], last = controls.at(-1)
                if (first && last && ev.target === (ev.shiftKey ? first : last)) {
                  ev.preventDefault()
                  const target = ev.shiftKey ? last : first
                  target.focus()
                }
              },
              'aria-modal': 'true',
              'aria-label': 'Antigravity ACP 控制台',
              style: styles.modalDialog,
            },
            // Fixed Modal Header
            h(
              'div',
              { className: 'agy-acp-modal-header' },
              h(
                'div',
                { style: { minWidth: 0 } },
                h('h2', { className: 'agy-acp-title', style: { fontSize: '16px' } }, 'Antigravity ACP'),
                status
                  ? h('div', { className: 'agy-acp-caption' }, `运行控制台 · 快照更新于 ${formatTime(status.updatedAt)}`)
                  : null,
              ),
              h(
                'div',
                { style: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' } },
                status ? renderConnectionPill(status, stream, notice) : null,
                h(
                  'button',
                  {
                    type: 'button',
                    onClick: requestModalClose,
                    title: '关闭 (Esc)',
                    'aria-label': '关闭控制台',
                    className: 'agy-acp-modal-close',
                  },
                  '×',
                ),
              ),
            ),
            // Scrollable Modal Body
            h(
              'div',
              { className: 'agy-acp-modal-body' },
              h(SettingsView, {
                ...state,
                inModal: true,
                guardRef: modalGuardRef,
                ...(canNavigateToSharedTools()
                  ? {
                      onOpenDelegationSharedTools: () => {
                        jumpAfterClose.current = true
                        setOpen(false)
                      },
                    }
                  : {}),
              }),
            ),
          ),
        ),
      )
    : null

  return h(
    React.Fragment,
    null,
    h(
      'button',
      {
        type: 'button',
        ref: badgeRef,
        className: 'agy-acp-header-badge',
        onClick: (ev: { stopPropagation?: () => void }) => {
          ev.stopPropagation?.()
          if (open) requestModalClose()
          else setOpen(true)
        },
        title: current
          ? `${current.currentModel} · 使用账号 ${sessionAccountLabel(current.accountId, status?.accounts ?? [])} · 推理强度 ${effortLabel(current.currentEffort) || '未报告'} · ACP 上下文 ${contextLabel(current)}`
          : status?.lastError ||
            notice ||
            (activeAcc ? `当前账号：${activeAcc.label} · 点击打开 Antigravity ACP 控制台` : '打开 Antigravity ACP 控制台'),
        style: {
          opacity: current || status?.lastError ? 0.96 : 0.8,
        },
      },
      h('span', {
        style: {
          width: '6px',
          height: '6px',
          borderRadius: '50%',
          backgroundColor: dotColor,
        },
      }),
      badgeLabel,
    ),
    modal,
  )
}

export function apply(ctx: ClientContext): void {
  ensureAgyAcpStyles()

  const slots = ctx.slots
  const register: typeof slots.register = (options, component) => {
    if (slots.entries?.(options.name).some(entry => options.key
      ? entry.options.key === options.key : entry.options.id === options.id)) return () => {}
    return slots.register(options, component)
  }

  // Top session header quick badge + popover console
  ctx.effect(() => ctx.slots.inject('conversation.session.header.actions', () =>
    register(
      {
        name: 'conversation.session.header.actions',
        id: 'agy-acp-status',
        inject: sessionId => ({ sessionId }),
        order: 12,
        label: 'Antigravity ACP',
      },
      AgyAcpConsoleWidget,
    ),
  ))

  // Native DSH conversation-panel tool row renderer for `agy_acp_tool`
  ctx.effect(() => ctx.slots.inject('tool.call.toolview', () =>
    register(
      {
        name: 'tool.call.toolview',
        key: MIRROR_TOOL_NAME,
      },
      (props: AgyToolViewSlotProps) => {
        const modules = ctx.get?.('modules') as { loadCache?: Map<string, { exports: PrimitivesModule }> } | undefined
        const primitives = modules?.loadCache?.get('@deepseek-ai/dsh-client-ui-primitives')?.exports
        return h(AgyAcpToolRow, { ...props, ...(primitives ? { primitives } : {}) })
      },
    ),
  ))
}
