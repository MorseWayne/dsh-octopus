import * as React from 'react';
import type { NativeCleanup } from '../core/local-agents.ts';
import { OctopusSelect } from './OctopusSelect.tsx';
import type { Translate } from './settings-copy.ts';

const hints = {
  archive: 'sessionCleanupArchiveHint',
  delete: 'sessionCleanupDeleteHint',
  none: 'sessionCleanupNoneHint',
} as const;

export function nativeCleanupHint(t: Translate, value: NativeCleanup) {
  return t(hints[value]);
}

export function NativeCleanupSelect({ t, value, onChange, disabled, setting = false }: {
  t: Translate; value: NativeCleanup; onChange: (value: NativeCleanup) => void; disabled: boolean; setting?: boolean;
}) {
  const id = React.useId();
  const label = t(setting ? 'sessionCleanupDefault' : 'sessionCleanupLabel');
  return <div className={setting ? 'dtr-storage-row' : 'oct-sm-cleanup'} data-cleanup={value}>
    <label htmlFor={id}>{label}</label>
    <OctopusSelect id={id} aria-label={label} aria-describedby={id + '-hint'} disabled={disabled}
      searchable={false} menuClassName="oct-cleanup-options" minMenuWidth={340}
      value={value} onChange={next => onChange(next as NativeCleanup)}
      options={[
        { value: 'archive', label: t('sessionCleanupArchive'), detail: t('sessionCleanupRecommended') },
        { value: 'delete', label: t('sessionCleanupDelete') },
        { value: 'none', label: t('sessionCleanupNone') },
      ]}/>
    <p id={id + '-hint'} aria-live="polite">{nativeCleanupHint(t, value)}</p>
  </div>;
}
