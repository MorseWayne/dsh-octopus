import * as React from 'react';
import { COORDINATOR_PRESET } from '../core/coordinator.ts';
import { getSharedStatusStore } from './store/agy/status-store.ts';
import { isMode, MODES, type createPresetDefault } from './preset-default.ts';
import type { createPresetSession } from './preset-session.ts';
import type { Translate } from './settings-copy.ts';

interface Props {
  t: Translate;
  defaults: ReturnType<typeof createPresetDefault>;
  session: ReturnType<typeof createPresetSession>;
  onStart: (id: string) => void;
}

export function PresetModes({ t, defaults, session, onStart }: Props) {
  const group = React.useId();
  const state = React.useSyncExternalStore(defaults.subscribe, defaults.getSnapshot, defaults.getSnapshot);
  const { seat, switching, error, canStart } = React.useSyncExternalStore(session.subscribe, session.getSnapshot, session.getSnapshot);
  const agy = getSharedStatusStore();
  const { status: engine } = React.useSyncExternalStore(agy.subscribe, agy.getSnapshot, agy.getSnapshot);
  const find = (id: string) => state.presets.find(row => row.id === id);
  const label = (id: string) => id === 'standard' ? t('standardMode') : id === COORDINATOR_PRESET
    ? t('coordinatorMode') : find(id)?.name || id;
  const selected = state.presets.find(row => row.isDefault)?.id;
  const ready = state.status === 'ready' && !state.saving;
  const available = (id: string) => {
    const row = find(id);
    return !!row && row.broken === undefined;
  };
  const alternatives = seat?.blank && seat.binding && seat.preset
    ? MODES.filter(id => id !== seat.preset && available(id)) : [];
  const start = canStart && isMode(selected) && available(selected);
  const disabled = !ready || !state.writable;
  const feedback = state.saving ? t('saving') : state.status === 'loading' ? t('presetLoading')
    : state.status === 'unavailable' ? t('presetUnavailable') : state.status === 'error' ? t('presetReadError')
    : state.error || state.unconfirmed ? t('presetWriteError') : !state.writable ? t('readOnly')
    : state.saved === selected && selected ? t('presetSaved', { mode: label(selected) }) : '';
  return <section className="dtr-presets" data-octopus-presets="" aria-labelledby={`${group}-title`}>
    <div className="dtr-preset-heading">
      <h3 id={`${group}-title`}>{t('behaviorTitle')}</h3>
      <span id={`${group}-scope`}>{t('presetScope')}</span>
    </div>
    {ready && !isMode(selected) && <p>{selected ? t('presetOther', { mode: label(selected) }) : t('presetUnset')}</p>}
    <div className="dtr-preset-options" role="radiogroup" aria-labelledby={`${group}-title`} aria-describedby={`${group}-scope`}>
      {MODES.map(id => {
        const missing = state.status === 'ready' && !available(id);
        return <label key={id} className="dtr-preset-choice" data-selected={selected === id}>
          <input type="radio" name={group} value={id} checked={selected === id} disabled={disabled || missing}
            aria-labelledby={`${group}-${id}`} aria-describedby={`${group}-${id}-note`} onChange={() => void defaults.select(id)}/>
          <span><strong id={`${group}-${id}`}>{label(id)}</strong>
            <span id={`${group}-${id}-note`}>{missing ? t('presetMissing') : t(id === 'standard' ? 'standardModeNote' : 'coordinatorModeNote')}</span>
          </span>
        </label>;
      })}
    </div>
    <div className="dtr-preset-feedback" role="status" aria-live="polite">
      {feedback && <span title={state.error}>{feedback}</span>}
      {(state.status === 'error' || state.unconfirmed || state.error) &&
        <button type="button" onClick={defaults.refresh}>{t('presetRetry')}</button>}
    </div>
    {(seat || start) && <div className="dtr-preset-session">
      <div aria-live="polite">
        {seat && <>{t('presetCurrent', { mode: seat.preset ? label(seat.preset) : t('octopusUnknown') })}
          {!seat.blank && <span> · {t('presetLocked')}</span>}</>}
      </div>
      {seat && alternatives.length > 0
        ? <div className="dtr-inline">{alternatives.map(other => <button key={other} type="button" data-preset-action="switch"
          disabled={!ready || switching} onClick={() => void session.switchBlank(seat, other)}>
          {switching ? t('presetSwitching') : t('presetSwitch', { mode: label(other) })}
        </button>)}</div>
        : start && selected && <button type="button" data-preset-action="start" disabled={!ready || switching}
          onClick={() => onStart(selected)}>{t('presetStart', { mode: label(selected) })}</button>}
    </div>}
    {error && error !== 'locked' && <p role="alert">{t(error === 'workspace' ? 'presetWorkspace' : error === 'changed' ? 'presetChanged' : 'presetRefused')}</p>}
    {engine && (!engine.enabled || engine.config?.mcpBridge === false) && available(COORDINATOR_PRESET) &&
      <p className="dtr-preset-warning" role="note">{t('presetAgyBridge')}</p>}
  </section>;
}
