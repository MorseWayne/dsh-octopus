import * as React from 'react';
import { SimpleMarkdown } from './SimpleMarkdown.tsx';

type MarkdownProps = { text: string; streaming?: boolean; labels: { code: { copyLabel: string; copiedLabel: string }; footnotes: string } };
export type DisclosureRowProps = {
  keepContentWhenOpen?: boolean;
  contentClassName?: string;
  contentLayoutClassName?: string;
  titleClassName?: string;
  icon: React.ReactNode; title: string; open: boolean; expandable: boolean; onToggle: () => void; running?: boolean | undefined; previewChevron?: boolean | undefined; expandOnRowClick?: boolean | undefined; children?: React.ReactNode; className?: string | undefined; collapsedContent?: React.ReactNode };
export type StateDotProps = { state: 'done' | 'warning' | 'ongoing' | 'error' | 'idle'; size?: number | undefined; className?: string | undefined; appearance?: 'dot' | 'step' };
export type TerminalBlockLabels = { commandLine: (line: number) => string; signal: (signal: string) => string; exitCode: (code: number) => string; noExitCode: string; running: string; failed: string; done: string; copy: string; copied: string; noOutput: string; collapseAria: string; collapse: string; expandAria: (hidden: number) => string; expand: (hidden: number) => string };
export type TerminalBlockProps = { command: string; output?: string | undefined; exitCode?: number | null | undefined; running?: boolean | undefined; runStateDot?: boolean | undefined; labels: TerminalBlockLabels };
export type ImageLightboxProps = { src: string; alt: string; labels: { dialog: string; close: string }; onClose: () => void };
export type RetryNoticeState = {
  message: string | undefined;
  retryBusy: boolean;
  retryFailed: boolean;
  onRetry: () => void;
};
export type FailureNoticeProps = {
  readonly message: string;
  readonly retryLabel?: string | undefined;
  readonly retryAriaLabel?: string | undefined;
  readonly retryDisabled?: boolean | undefined;
  readonly retryBusy?: boolean | undefined;
  readonly retryFailed?: boolean | undefined;
  readonly onRetry?: (() => void) | undefined;
  readonly children?: React.ReactNode;
  readonly role?: 'alert' | 'status' | undefined;
  readonly className?: string | undefined;
} & Readonly<Record<`data-${string}`, true>>;
type Primitives = {
  MarkdownText?: React.ComponentType<MarkdownProps>;
  UserMessageBubble?: React.ComponentType<React.ComponentPropsWithoutRef<'div'>>;
  writeClipboard?: (text: string) => Promise<boolean>;
  DisclosureRow?: React.ComponentType<DisclosureRowProps>;
  StateDot?: React.ComponentType<StateDotProps>;
  TerminalBlock?: React.ComponentType<TerminalBlockProps>;
  ImageLightbox?: React.ComponentType<ImageLightboxProps>;
  FailureNotice?: React.ComponentType<FailureNoticeProps>;
  useRetryNotice?: (message: string | undefined, loading: boolean, retry: () => void) => RetryNoticeState;
};

// The host's factory supplies require; Node's ESM test runner does not.
let primitives: Primitives = {};
try {
  if (typeof require === 'function') primitives = require('@deepseek-ai/dsh-client-ui-primitives/client') as Primitives;
} catch { /* Older hosts and Node tests use the local fallbacks. */ }

export const MarkdownText: React.ComponentType<MarkdownProps> = primitives.MarkdownText ?? (({ text }) => <SimpleMarkdown text={text} />);
export const UserMessageBubble: React.ComponentType<React.ComponentPropsWithoutRef<'div'>> = primitives.UserMessageBubble ?? ((props) => <div {...props} />);
export const DisclosureRow: React.ComponentType<DisclosureRowProps> = primitives.DisclosureRow ?? (({
  icon, title, open, expandable, onToggle, children, className, collapsedContent,
  keepContentWhenOpen, contentClassName, contentLayoutClassName, titleClassName,
}) => <div className={className}>
  <button className="dtr-disclosure" type="button" onClick={onToggle} disabled={!expandable} aria-expanded={expandable ? open : undefined}>
    {icon}<span className={contentClassName}><span className={contentLayoutClassName}>
      <span className={titleClassName}>{title}</span>
      {(keepContentWhenOpen || !open) && collapsedContent}
    </span></span>
  </button>{open && children}
</div>);
export const StateDot: React.ComponentType<StateDotProps> = primitives.StateDot ?? (({ state, size = 10, className }) => <span aria-hidden className={className} data-state={state} style={{ display: 'inline-block', width: size, height: size, borderRadius: '50%', background: { done: 'var(--dsw-alias-state-success-primary, #3a9b63)', warning: 'var(--dsw-alias-state-warn-label, #c98a17)', error: 'var(--dsw-alias-state-error-primary, #d44)', ongoing: '#888', idle: '#888' }[state] }} />);
export const TerminalBlock: React.ComponentType<TerminalBlockProps> = primitives.TerminalBlock ?? (({ command, output, exitCode, labels }) => <div><pre><code>$ {command}{output ? `\n${output}` : ''}</code></pre>{exitCode !== undefined && <span>{exitCode === null ? labels.noExitCode : labels.exitCode(exitCode)}</span>}</div>);
function FallbackImageLightbox({ src, alt, labels, onClose }: ImageLightboxProps) {
  const closeRef = React.useRef<HTMLButtonElement>(null);
  React.useEffect(() => {
    if (typeof document === 'undefined') return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    closeRef.current?.focus();
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopImmediatePropagation(); onClose(); }
      if (event.key === 'Tab') { event.preventDefault(); event.stopImmediatePropagation(); closeRef.current?.focus(); }
    };
    document.addEventListener('keydown', key, true);
    return () => { document.removeEventListener('keydown', key, true); previous?.focus(); };
  }, [onClose]);
  return <div role="dialog" aria-modal="true" aria-label={labels.dialog} onClick={event => { if (event.target === event.currentTarget) onClose(); }} style={{ position: 'fixed', inset: 0, zIndex: 9999, background: 'rgba(0,0,0,.85)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}><button ref={closeRef} type="button" onClick={onClose} style={{ position: 'absolute', top: 16, right: 16 }}>{labels.close}</button><img src={src} alt={alt} style={{ maxWidth: '90vw', maxHeight: '90vh', objectFit: 'contain' }} /></div>;
}
export const ImageLightbox: React.ComponentType<ImageLightboxProps> = primitives.ImageLightbox ?? FallbackImageLightbox;
function fallbackUseRetryNotice(message: string | undefined, loading: boolean, retry: () => void): RetryNoticeState {
  const [held, setHeld] = React.useState<string | undefined>(undefined);
  const [elapsed, setElapsed] = React.useState(false);
  const [failed, setFailed] = React.useState(false);
  React.useEffect(() => {
    if (held === undefined) return;
    const timer = globalThis.setTimeout(() => { setElapsed(true); }, 400);
    return () => { globalThis.clearTimeout(timer); };
  }, [held]);
  if (held !== undefined && !loading && (elapsed || message === undefined)) {
    setHeld(undefined);
    setElapsed(false);
    setFailed(message !== undefined);
  }
  if (failed && (loading || message === undefined)) setFailed(false);
  return {
    message: message ?? held,
    retryBusy: held !== undefined || loading,
    retryFailed: failed,
    onRetry: () => {
      setFailed(false);
      setHeld(message);
      retry();
    },
  };
}
function FallbackFailureNotice({
  message, retryLabel, retryAriaLabel, retryDisabled, retryBusy, retryFailed, onRetry, children,
  role = 'alert', className, ...root
}: FailureNoticeProps) {
  const [expanded, setExpanded] = React.useState(false);
  return <div className={className} data-retry-failed={retryFailed ? 'true' : undefined} {...root}>
    <span role={role}>
      {children === undefined ? message : (
        <button type="button" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>{message}</button>
      )}
    </span>
    {children !== undefined && <div hidden={!expanded}>{children}</div>}
    {retryLabel !== undefined && onRetry !== undefined && (
      <button type="button" aria-label={retryAriaLabel ?? retryLabel} aria-busy={retryBusy}
        disabled={retryDisabled || retryBusy} onClick={onRetry}>{retryLabel}</button>
    )}
  </div>;
}
export const useRetryNotice: (message: string | undefined, loading: boolean, retry: () => void) => RetryNoticeState =
  primitives.useRetryNotice ?? fallbackUseRetryNotice;
export const FailureNotice: React.ComponentType<FailureNoticeProps> = primitives.FailureNotice ?? FallbackFailureNotice;
export const writeClipboard = primitives.writeClipboard ?? (async (text: string) => {
  try {
    if (!globalThis.navigator?.clipboard?.writeText) return false;
    await globalThis.navigator.clipboard.writeText(text);
    return true;
  } catch { return false; }
});
