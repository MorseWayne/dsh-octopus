import * as React from 'react';
import type { Context } from '@deepseek-ai/cordis';
import ReactDOM from 'react-dom';
import { isAgyAccountAuthenticated } from '../../../core/agy-account-routing.ts';
import { MIRROR_TOOL_NAMES } from '../../../core/agy-types.ts';
import { effortLabel } from '../../../core/agy-effort.ts';
import { DisclosureRow, StateDot, TerminalBlock } from '../../dsh-primitives.tsx';
import {
  ActionButton,
  StatusDot,
  formatShortTime,
  useDesignSystem,
  type Tone,
} from '../../design/primitives.tsx';
import { canNavigateToSharedTools, openSharedToolsSettings } from '../../octopus-navigation.ts';
import { sessionAccountLabel } from '../../store/agy/account-display.ts';
import { deriveAgyMirrorRowModel, type AgyToolBlockLike } from '../../store/agy/mirror-tool-model.ts';
import { accountAttention } from '../../store/agy/runtime-display.ts';
import { getSharedStatusStore } from '../../store/agy/status-store.ts';
import { AgyAcpSettingsSection, leaveAgy, type AgyUnsavedGuard } from './AgyConsoleSection.tsx';

const AGY_PANEL_TITLE = 'Octopus 内置 AGY';

interface SlotOwnerProps {
  sessionId?: string | undefined;
  view?: string;
}

interface ClientContext extends Context {
  slots: {
    entries?(name: string): ReadonlyArray<{ options: { id?: string; key?: string } }>;
    inject(name: string, register: () => () => void): () => void;
    register(
      opts: { name: string; id?: string; key?: string; order?: number; label?: string | undefined; inject?: (sessionId: string) => SlotOwnerProps },
      Component: React.ComponentType<never>,
    ): () => void;
  };
}

interface MirrorToolSlotProps {
  block?: AgyToolBlockLike;
  locale?: string;
}

function AgyHeaderWidget({ sessionId }: SlotOwnerProps) {
  useDesignSystem();
  const store = getSharedStatusStore();
  const snap = React.useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  const [open, setOpen] = React.useState(false);
  const guardRef = React.useRef<AgyUnsavedGuard | null>(null);

  const status = snap.status;
  const now = Date.now();
  const current = sessionId ? status?.sessions.find(s => s.dshSessionKey === sessionId) : undefined;
  const activeAcc =
    status?.accounts.find(a => a.id === status.preferredAccountId) ??
    status?.accounts.find(a => a.isPreferred) ??
    status?.accounts.find(a => a.enabled);
  const attentionText = activeAcc ? accountAttention(activeAcc, now, status?.config.geoFenceMode) : '';

  const tone: Tone = status?.lastError
    ? 'danger'
    : attentionText
      ? 'warn'
      : current || (activeAcc ? isAgyAccountAuthenticated(activeAcc) : false)
        ? 'ok'
        : 'neutral';

  const label = current
    ? `${current.currentModel}${current.currentEffort ? ` · ${effortLabel(current.currentEffort)}` : ''}`
    : activeAcc
      ? `AGY · ${activeAcc.label}`
      : 'AGY';

  const closeModal = React.useCallback(() => {
    leaveAgy(guardRef.current, () => setOpen(false));
  }, []);

  React.useEffect(() => {
    if (!open || typeof document === 'undefined') return;
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') closeModal();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, closeModal]);

  const modal = open && typeof document !== 'undefined'
    ? ReactDOM.createPortal(
        <div
          className="oct-ds-modal-backdrop"
          onClick={e => {
            if (e.target === e.currentTarget) closeModal();
          }}
        >
          <div className="oct-ds-modal-dialog" role="dialog" aria-modal="true" aria-label={AGY_PANEL_TITLE}>
            <div className="oct-ds-modal-head">
              <div>
                <h2 className="oct-ds-section-title" style={{ margin: 0 }}>{AGY_PANEL_TITLE}</h2>
                {status ? <div className="oct-ds-hint">Updated {formatShortTime(status.updatedAt)}</div> : null}
              </div>
              <ActionButton size="sm" onClick={closeModal} aria-label="Close">×</ActionButton>
            </div>
            <div className="oct-ds-modal-body">
              <AgyAcpSettingsSection
                inModal
                initialPanel="sessions"
                guardRef={guardRef}
                onOpenDelegationSharedTools={
                  canNavigateToSharedTools()
                    ? () => {
                        setOpen(false);
                        openSharedToolsSettings();
                      }
                    : undefined
                }
              />
            </div>
          </div>
        </div>,
        document.body,
      )
    : null;

  return (
    <>
      <button
        type="button"
        className="oct-ds-header-trigger"
        onClick={ev => {
          ev.stopPropagation();
          if (open) closeModal();
          else setOpen(true);
        }}
        title={
          current
            ? `${current.currentModel} · ${sessionAccountLabel(current.accountId, status?.accounts ?? [])}`
            : status?.lastError || attentionText || AGY_PANEL_TITLE
        }
      >
        <StatusDot tone={tone} />
        <span>{label}</span>
      </button>
      {modal}
    </>
  );
}

function AgyMirrorToolView(props: MirrorToolSlotProps) {
  const [open, setOpen] = React.useState(false);
  const model = React.useMemo(
    () => (props.block ? deriveAgyMirrorRowModel(props.block, { locale: props.locale === 'en' ? 'en' : 'zh' }) : null),
    [props.block, props.locale],
  );
  if (!model) return null;

  const running = model.state === 'preparing' || model.state === 'running';
  const dotState = running ? 'ongoing' : model.state === 'error' ? 'error' : model.state === 'stopped' ? 'warning' : 'done';
  const title = model.summary ? `${model.title} · ${model.summary}` : model.title;

  return (
    <DisclosureRow
      icon={<StateDot state={dotState} />}
      title={title}
      open={open}
      expandable={model.expandable}
      running={running}
      onToggle={() => setOpen(v => !v)}
    >
      {model.terminal ? (
        <TerminalBlock
          command={model.terminal.command}
          output={model.terminal.output}
          exitCode={model.terminal.exitCode}
          running={running}
          labels={{
            commandLine: l => `Line ${l}`,
            signal: s => `Signal ${s}`,
            exitCode: c => `Exit ${c}`,
            noExitCode: 'No exit code',
            running: 'Running',
            failed: 'Failed',
            done: 'Done',
            copy: 'Copy',
            copied: 'Copied',
            noOutput: 'No output',
            collapseAria: 'Collapse',
            collapse: 'Collapse',
            expandAria: n => `Expand ${n} lines`,
            expand: n => `Show ${n} more lines`,
          }}
        />
      ) : model.outputText ? (
        <pre className="oct-ds-mono" style={{ margin: 0, whiteSpace: 'pre-wrap', fontSize: 12 }}>
          {model.outputText}
        </pre>
      ) : null}
    </DisclosureRow>
  );
}

export function registerAgyConsole(ctx: ClientContext): void {
  const slots = ctx.slots;
  const register: typeof slots.register = (options, component) => {
    if (slots.entries?.(options.name).some(entry => (options.key ? entry.options.key === options.key : entry.options.id === options.id))) {
      return () => {};
    }
    return slots.register(options, component);
  };

  ctx.effect(() =>
    ctx.slots.inject('conversation.session.header.actions', () =>
      register(
        {
          name: 'conversation.session.header.actions',
          id: 'agy-acp-status',
          inject: sessionId => ({ sessionId }),
          order: 12,
          label: AGY_PANEL_TITLE,
        },
        AgyHeaderWidget as React.ComponentType<never>,
      ),
    ),
  );

  // Historical calls need a view only. Respect an existing standalone renderer.
  for (const key of MIRROR_TOOL_NAMES) {
    ctx.effect(() =>
      ctx.slots.inject('tool.call.toolview', () =>
        register({ name: 'tool.call.toolview', key }, AgyMirrorToolView as React.ComponentType<never>),
      ),
    );
  }
}
