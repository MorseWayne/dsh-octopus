import * as React from 'react';
import { ensureUnifiedDesignStyles } from './styles.ts';

export type Tone = 'neutral' | 'ok' | 'warn' | 'danger' | 'accent';

export function useDesignSystem(): void {
  React.useEffect(() => {
    ensureUnifiedDesignStyles();
  }, []);
}

export function StatusDot({ tone = 'neutral', title }: { tone?: Tone; title?: string }) {
  return <span className="oct-ds-dot" data-tone={tone} title={title} aria-hidden={!title} />;
}

export const ActionButton = React.forwardRef<
  HTMLButtonElement,
  React.ButtonHTMLAttributes<HTMLButtonElement> & { tone?: 'neutral' | 'primary' | 'danger'; size?: 'sm' | 'md' }
>(function ActionButton({ tone = 'neutral', size = 'md', className, type = 'button', ...rest }, ref) {
  return (
    <button
      ref={ref}
      type={type}
      className={className ? `oct-ds-btn ${className}` : 'oct-ds-btn'}
      data-tone={tone}
      data-size={size}
      {...rest}
    />
  );
});

export function Surface({
  flat = false,
  className,
  children,
}: {
  flat?: boolean;
  className?: string;
  children: React.ReactNode;
}) {
  const base = flat ? 'oct-ds-surface-flat' : 'oct-ds-surface';
  return <div className={className ? `${base} ${className}` : base}>{children}</div>;
}

export function SectionHeader({
  title,
  description,
  actions,
}: {
  title: React.ReactNode;
  description?: React.ReactNode;
  actions?: React.ReactNode;
}) {
  return (
    <div className="oct-ds-section-head">
      <div>
        <h3 className="oct-ds-section-title">{title}</h3>
        {description ? <p className="oct-ds-section-desc">{description}</p> : null}
      </div>
      {actions ? <div className="oct-ds-inline">{actions}</div> : null}
    </div>
  );
}

export function SegmentedTabs<T extends string>({
  items,
  value,
  onChange,
  ariaLabel,
}: {
  items: ReadonlyArray<{ id: T; label: React.ReactNode; count?: number | undefined }>;
  value: T;
  onChange: (next: T) => void;
  ariaLabel: string;
}) {
  return (
    <div className="oct-ds-segmented" role="tablist" aria-label={ariaLabel}>
      {items.map(item => {
        const active = item.id === value;
        return (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={active}
            className="oct-ds-seg-item"
            onClick={() => onChange(item.id)}
          >
            <span>{item.label}</span>
            {item.count !== undefined && item.count > 0 ? (
              <span className="oct-ds-hint oct-ds-num">({item.count})</span>
            ) : null}
          </button>
        );
      })}
    </div>
  );
}

export function NoticeBanner({
  tone = 'neutral',
  children,
  action,
}: {
  tone?: Tone;
  children: React.ReactNode;
  action?: React.ReactNode;
}) {
  return (
    <div className="oct-ds-notice" data-tone={tone} role={tone === 'danger' ? 'alert' : 'status'}>
      <div style={{ flex: '1 1 auto', minWidth: 0 }}>{children}</div>
      {action ? <div className="oct-ds-inline">{action}</div> : null}
    </div>
  );
}

export function QuotaBar({
  label,
  remainingPercent,
  valueText,
  detail,
  detailTitle,
}: {
  label: string;
  remainingPercent: number;
  valueText?: string | undefined;
  detail?: string | undefined;
  detailTitle?: string | undefined;
}) {
  const safePercent = Number.isFinite(remainingPercent) ? Math.max(0, Math.min(100, remainingPercent)) : 0;
  const clamped = Math.round(safePercent);
  const tone: Tone = safePercent <= 0 ? 'danger' : safePercent <= 20 ? 'warn' : 'ok';
  return (
    <div className="oct-ds-stack" style={{ gap: 4 }}>
      <div className="oct-ds-row">
        <span className="oct-ds-hint">{label}</span>
        <span className="oct-ds-hint oct-ds-num">
          {valueText ?? `${clamped}%`}
          {detail ? (
            <>
              {' · '}
              <span title={detailTitle}>{detail}</span>
            </>
          ) : null}
        </span>
      </div>
      <div className="oct-ds-bar-track">
        <div className="oct-ds-bar-fill" data-tone={tone} style={{ width: `${safePercent}%` }} />
      </div>
    </div>
  );
}

export function Field({
  label,
  hint,
  children,
}: {
  label: React.ReactNode;
  hint?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <label className="oct-ds-field">
      <span className="oct-ds-label">{label}</span>
      {children}
      {hint ? <span className="oct-ds-hint">{hint}</span> : null}
    </label>
  );
}

export function formatShortTime(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return '—';
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function formatCompactTokens(n: number | null | undefined): string {
  if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}
