import * as React from 'react';
import type { AgyVersionReport } from '../../../core/agy-version.ts';
import type { StatusSnapshot } from '../../../core/agy-types.ts';
import { ActionButton, formatShortTime, StatusDot, type Tone } from '../../design/primitives.tsx';
import { postJson } from '../../store/agy/panel-actions.ts';

interface Props {
  status: StatusSnapshot;
  locale: 'zh' | 'en';
  children: React.ReactNode;
}

export function AgyCliVersions({ status, locale, children }: Props) {
  const t = (cn: string, en: string) => locale === 'zh' ? cn : en;
  const [report, setReport] = React.useState<AgyVersionReport | null>(null);
  const [checking, setChecking] = React.useState(true);
  const sequence = React.useRef(0);
  const configured = status.config?.agyBin ?? '';
  const resolved = status.environment?.agyBinPath;
  const install = status.environment?.installTask;
  const installedAt = install?.state === 'succeeded' ? install.finishedAt ?? install.startedAt ?? 0 : null;

  const previous = React.useRef<{ configured: string; resolved: string | null | undefined } | null>(null);

  async function check(force: boolean) {
    const id = ++sequence.current;
    setChecking(true);
    if (!force) {
      setReport(null);
      // Let a superseding render or Strict Mode cleanup cancel the pending mount check.
      await Promise.resolve();
      if (id !== sequence.current) return;
    }
    const res = await postJson<{ ok?: boolean; versions?: AgyVersionReport }>(
      '/plugins/agy-acp/env/versions', { force },
    );
    if (id !== sequence.current) return;
    const v = res.data?.versions;
    setReport(res.ok && res.data?.ok === true && v && Number.isFinite(v.checkedAt)
      && (v.current === null || typeof v.current === 'string')
      && (v.latest === null || typeof v.latest === 'string') ? v : null);
    setChecking(false);
  }

  React.useEffect(() => {
    // Starting another install clears the previous success timestamp. Wait for its result.
    const sameBin = previous.current !== null && previous.current.configured === configured && previous.current.resolved === resolved;
    previous.current = { configured, resolved };
    if (sameBin && installedAt === null) return;
    void check(false);
  }, [configured, resolved, installedAt]);

  React.useEffect(() => () => {
    sequence.current++;
    previous.current = null;
  }, []);

  let label = t('无法比较版本', 'Comparison unavailable');
  let tone: Tone = 'neutral';
  if (checking) {
    label = t('检查中…', 'Checking…');
  } else if (!report) {
    label = t('检查失败，请重试', 'Check failed. Try again.');
    tone = 'warn';
  } else if (report.current && report.latest) {
    if (report.state === 'current') {
      label = t('已是最新版', 'Up to date');
      tone = 'ok';
    } else if (report.state === 'update') {
      label = t('有可用更新', 'Update available');
      tone = 'warn';
    } else if (report.state === 'ahead') {
      label = t('高于官方版本', 'Ahead of official release');
    }
  }
  const missing = checking ? '—' : t('未知', 'Unknown');

  return (
    <div className="oct-ds-row">
      <div className="oct-ds-inline oct-ds-num" role="status" aria-busy={checking} style={{ overflowWrap: 'anywhere' }}>
        <strong>AGY CLI</strong>
        <span title={resolved || undefined}>{t('当前', 'Current')} {report?.current || missing}</span>
        <span>{t('官方最新', 'Official latest')} {report?.latest || missing}</span>
        <span className="oct-ds-inline"><StatusDot tone={tone} />{label}</span>
        {report ? <span className="oct-ds-hint">{t('检查于', 'Checked')} {formatShortTime(report.checkedAt)}</span> : null}
      </div>
      <div className="oct-ds-inline">
        <ActionButton size="sm" disabled={checking} onClick={() => check(true)}>
          {t('检查版本', 'Check versions')}
        </ActionButton>
        {children}
      </div>
    </div>
  );
}
