import * as React from 'react';
import type { ReviewedPolicy } from '../core/reviewed-routing.ts';
import { routingEditorMode, stageRoutingMode, stageSmartReviewer, type SelectableRoutingMode } from './activation-draft.ts';
import type { ActivationFormBlock } from './activation-feedback.ts';
import { possibleReviewer, sameReviewerRoute, type ReviewerRoute } from './activation-request.ts';
import type { CatalogIndex } from './catalog-index.ts';
import type { RoutingDraft } from './routing-editor.ts';
import type { Translate } from './settings-copy.ts';

interface SmartControlsProps {
  t: Translate;
  draft: RoutingDraft;
  catalog: CatalogIndex;
  catalogReady: boolean;
  catalogBusy: boolean;
  formBlock: ActivationFormBlock | undefined;
  onEdit(draft: RoutingDraft): void;
  onStaged?: ((before: RoutingDraft, after: RoutingDraft) => void) | undefined;
  onUndoStaging?: (() => void) | undefined;
  children?: React.ReactNode;
}

const reviewerKey = ({ provider, model }: ReviewerRoute): string => JSON.stringify([provider, model]);

export function SmartControls({ t, draft, catalog, catalogReady, catalogBusy, formBlock, onEdit, onStaged, onUndoStaging, children }: SmartControlsProps) {
  const mode = routingEditorMode(draft);
  const legacy = mode === 'legacy-reviewed';
  const smart = draft.smart;
  const priority = draft.reviewed?.priority ?? draft.preference ?? 'balanced';
  const disabled = formBlock !== undefined;
  const panel = React.useId();
  const [editingLegacy, setEditingLegacy] = React.useState(false);
  const [pendingMode, setPendingMode] = React.useState<SelectableRoutingMode>();
  const [choice, setChoice] = React.useState(smart?.reviewer ? reviewerKey(smart.reviewer) : '');
  const [consent, setConsent] = React.useState(false);
  const disclosure = React.useRef<HTMLElement>(null);
  const modeInputs = React.useRef<Partial<Record<SelectableRoutingMode, HTMLInputElement | null>>>({});
  const reviewerSelect = React.useRef<HTMLSelectElement>(null);

  const reviewers = catalogReady ? [...catalog.values()].filter(p => !p.failed && possibleReviewer(p.id))
    .flatMap(p => [...p.models.keys()].map(model => ({ provider: p.id, model, key: reviewerKey({ provider: p.id, model }) }))) : [];
  const selected = reviewers.find(r => r.key === choice);
  const candidateChosen = selected !== undefined && !sameReviewerRoute(selected, smart?.reviewer);
  const reviewerStatus = catalogBusy ? 'smartReviewerCatalogLoading' : !catalogReady ? 'smartReviewerCatalogUnavailable'
    : !reviewers.length ? 'smartReviewerNoOptions' : candidateChosen ? 'smartReviewerStagedPending' : undefined;
  const showDisclosure = legacy && pendingMode !== undefined && !disabled;

  React.useLayoutEffect(() => { if (showDisclosure) disclosure.current?.focus(); }, [showDisclosure]);

  function changeMode(nextMode: SelectableRoutingMode, confirmedLegacy = false) {
    if (disabled) return;
    if (legacy && !confirmedLegacy) {
      setPendingMode(nextMode);
      return;
    }
    const next = stageRoutingMode(draft, nextMode, confirmedLegacy);
    if (!next) return;
    setPendingMode(undefined);
    setChoice('');
    setConsent(false);
    onEdit(next);
    onStaged?.(draft, next);
  }

  function cancelModeConfirmation() {
    if (pendingMode) modeInputs.current[pendingMode]?.focus();
    setPendingMode(undefined);
  }

  function changeReviewer(reviewer: ReviewerRoute | undefined) {
    if (disabled) return;
    const next = stageSmartReviewer(draft, reviewer, consent);
    if (!next) return;
    setConsent(false);
    setChoice(reviewer ? reviewerKey(reviewer) : '');
    onEdit(next);
    reviewerSelect.current?.focus();
  }

  return <>
    <section className="dtr-section">
      <h3>{t('routingModeLegend')}</h3>
      {legacy && !editingLegacy && <button type="button" disabled={disabled} onClick={() => setEditingLegacy(true)}>{t('changeLegacyMode')}</button>}
      <fieldset hidden={legacy && !editingLegacy} disabled={disabled || (legacy && !editingLegacy)} aria-label={t('routingModeLegend')}>
        <div className="dtr-inline">
          {(['fixed', 'smart'] as const).map(option => <label className="dtr-check-line" key={option}>
            <input type="radio" name={`${panel}-mode`} value={option} checked={(pendingMode ?? mode) === option}
              ref={element => { modeInputs.current[option] = element; }} onChange={() => changeMode(option)} />
            <span><strong>{t(option === 'fixed' ? 'routingModeFixed' : 'routingModeSmart')}</strong><br />
              {t(option === 'fixed' ? 'routingModeFixedHint' : 'routingModeSmartHint')}</span>
          </label>)}
        </div>
      </fieldset>
      <p className="dtr-muted">{t('routingBindingsRetained')}</p>
      {formBlock && <p role="status" className="dtr-muted">{t(formBlock)}</p>}
      {legacy && <p role="status" className="dtr-warning">{t('legacyStrictPolicy')}</p>}
      {showDisclosure && <section className="dtr-dialog" aria-labelledby={`${panel}-confirmation`} tabIndex={-1} ref={disclosure}
        onKeyDown={event => {
          if (event.key === 'Escape' && !event.defaultPrevented && !event.nativeEvent.isComposing) {
            event.preventDefault(); event.stopPropagation(); cancelModeConfirmation();
          }
        }}>
        <h4 id={`${panel}-confirmation`}>{t('legacySwitchTitle')}</h4>
        <p>{t(pendingMode === 'fixed' ? 'legacySwitchFixed' : 'legacySwitchSmart')}</p>
        <div className="dtr-inline">
          <button type="button" onClick={cancelModeConfirmation}>{t('cancel')}</button>
          <button type="button" className="dtr-primary" onClick={() => changeMode(pendingMode, true)}>{t('legacySwitchConfirm')}</button>
        </div>
      </section>}
      {onUndoStaging && <button type="button" disabled={disabled} onClick={() => {
        setPendingMode(undefined); setConsent(false); setChoice(''); onUndoStaging();
      }}>{t('activationUndoStaging')}</button>}
    </section>
    {children}
    {(smart || legacy) && <details className="dtr-section dtr-fold">
      <summary>{t('preferenceTitle')} · {t(priority === 'speed' ? 'reviewSpeed' : priority === 'quality' ? 'reviewQuality' : priority === 'cost' ? 'reviewCost' : 'reviewBalanced')}</summary><p className="dtr-muted">{t(legacy ? 'legacyPreferenceLocked' : 'preferenceHint')}</p>
      <label className="dtr-field">{t('reviewPolicy')}
        <select disabled={disabled || legacy} value={priority} onChange={event => {
          onEdit({ ...draft, preference: event.currentTarget.value as ReviewedPolicy['priority'] });
        }}>
          {(['balanced', 'speed', 'quality', ...(priority === 'cost' ? ['cost' as const] : [])] as const).map(value =>
            <option key={value} value={value}>{t(value === 'speed' ? 'reviewSpeed' : value === 'quality' ? 'reviewQuality' : value === 'cost' ? 'reviewCost' : 'reviewBalanced')}</option>)}
        </select>
      </label>
    </details>}
    {legacy && draft.reviewed && <section className="dtr-section">
      <h3>{t('reviewTitle')}</h3>
      <p>{t('reviewSelect')}: {draft.reviewed.reviewer.provider} / {draft.reviewed.reviewer.model}</p>
    </section>}
    {smart && <details className="dtr-section dtr-fold">
      <summary>{t('smartReviewerTitle')} · {t(smart.reviewer ? 'smartReviewerConfigured' : 'smartReviewerNotConfigured')}</summary>
      <p>{t('smartReviewerHint')}</p><p className="dtr-muted">{t('reviewerRoles')}</p>
      {catalogReady && catalog.has('openai-codex') && <p className="dtr-muted">{t('codexReviewerUnavailable')}</p>}
      <p role="status">{smart.reviewer ? t('smartReviewerDraft', { route: `${smart.reviewer.provider} / ${smart.reviewer.model}` }) : t('smartReviewerNone')}</p>
      <fieldset disabled={disabled}>
        <label className="dtr-field">{t('reviewSelect')}
          <select ref={reviewerSelect} disabled={!catalogReady || !reviewers.length} value={selected ? choice : ''}
            aria-describedby={reviewerStatus ? `${panel}-reviewer-status` : undefined}
            onChange={event => { setChoice(event.currentTarget.value); setConsent(false); }}>
            <option value="">{t('reviewOff')}</option>
            {reviewers.map(reviewer => <option value={reviewer.key} key={reviewer.key}>{reviewer.provider} / {reviewer.model}</option>)}
          </select>
        </label>
        {reviewerStatus && <p id={`${panel}-reviewer-status`} role="status" className="dtr-muted">{t(reviewerStatus)}</p>}
        {candidateChosen && <label className="dtr-check-line">
          <input type="checkbox" checked={consent} onChange={event => setConsent(event.currentTarget.checked)} />
          <span>{t('smartReviewerConsent')}</span>
        </label>}
        <div className="dtr-inline">
          {candidateChosen && <button type="button" disabled={!consent} onClick={() => changeReviewer(selected)}>{t('smartReviewerApply')}</button>}
          {smart.reviewer && <button type="button" onClick={() => changeReviewer(undefined)}>{t('smartReviewerRemove')}</button>}
        </div>
      </fieldset>
    </details>}
  </>;
}
