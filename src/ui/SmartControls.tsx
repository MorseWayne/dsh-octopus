import * as React from 'react';
import type { ReviewedPolicy } from '../core/reviewed-routing.ts';
import { routingEditorMode, stageRoutingMode, stageSmartReviewer, type SelectableRoutingMode } from './activation-draft.ts';
import type { ActivationFormBlock } from './activation-feedback.ts';
import { possibleReviewer, type ReviewerRoute } from './activation-request.ts';
import type { CatalogIndex } from './catalog-index.ts';
import { OctopusSelect, type OctopusSelectOption } from './OctopusSelect.tsx';
import type { FieldNode, RegisterField } from './RouteRow.tsx';
import type { RoutingDraft } from './routing-editor.ts';
import type { Translate } from './settings-copy.ts';

interface SmartControlsProps {
  t: Translate;
  draft: RoutingDraft;
  catalog: CatalogIndex;
  catalogReady: boolean;
  catalogBusy: boolean;
  formBlock: ActivationFormBlock | undefined;
  reviewerInvalid?: boolean | undefined;
  reviewerIssueId?: string | undefined;
  registerField?: RegisterField | undefined;
  onEdit(draft: RoutingDraft): void;
  onStaged?: ((before: RoutingDraft, after: RoutingDraft) => void) | undefined;
  onUndoStaging?: (() => void) | undefined;
  children?: React.ReactNode;
}

const reviewerKey = ({ provider, model }: ReviewerRoute): string => JSON.stringify([provider, model]);

const PREFERENCE_COPY = {
  balanced: { short: 'smartPrefBalancedShort', desc: 'smartPrefBalancedDesc' },
  quality: { short: 'smartPrefQualityShort', desc: 'smartPrefQualityDesc' },
  speed: { short: 'smartPrefSpeedShort', desc: 'smartPrefSpeedDesc' },
  cost: { short: 'smartPrefCostShort', desc: 'smartPrefCostDesc' },
} as const;

export function SmartControls({
  t, draft, catalog, catalogReady, catalogBusy, formBlock,
  reviewerInvalid = false, reviewerIssueId, registerField,
  onEdit, onStaged, onUndoStaging, children,
}: SmartControlsProps) {
  const mode = routingEditorMode(draft);
  const legacy = mode === 'legacy-reviewed';
  const smart = draft.smart;
  const isSmart = mode === 'smart';
  const priority = draft.reviewed?.priority ?? draft.preference ?? 'balanced';
  const disabled = formBlock !== undefined;
  const panel = React.useId();
  const [editingLegacy, setEditingLegacy] = React.useState(false);
  const [pendingMode, setPendingMode] = React.useState<SelectableRoutingMode>();
  const lastReviewer = React.useRef<ReviewerRoute | undefined>(smart?.reviewer);
  const disclosure = React.useRef<HTMLElement>(null);
  const toggleButton = React.useRef<HTMLButtonElement>(null);
  const modeInputs = React.useRef<Partial<Record<SelectableRoutingMode, HTMLInputElement | null>>>({});

  React.useEffect(() => {
    if (smart?.reviewer) {
      lastReviewer.current = { provider: smart.reviewer.provider, model: smart.reviewer.model };
    }
  }, [smart?.reviewer]);

  const registerReviewer = React.useCallback((node: FieldNode | null) => {
    registerField?.('default', 'reviewer', node);
  }, [registerField]);

  const reviewerGroups = React.useMemo(() => {
    if (!catalogReady) return [];
    return [...catalog.values()]
      .filter(p => !p.failed && possibleReviewer(p.id) && p.models.size > 0)
      .map(p => ({
        providerId: p.id,
        providerName: p.name && p.name !== p.id ? `${p.name} (${p.id})` : p.id,
        options: [...p.models.values()].map(m => ({
          provider: p.id,
          model: m.model.id,
          label: m.model.name || m.model.id,
          detail: m.model.name && m.model.name !== m.model.id ? m.model.id : undefined,
          key: reviewerKey({ provider: p.id, model: m.model.id }),
        })),
      }));
  }, [catalog, catalogReady]);

  const allReviewers = React.useMemo(
    () => reviewerGroups.flatMap(g => g.options),
    [reviewerGroups],
  );

  const currentReviewer = smart?.reviewer;
  const currentReviewerKey = currentReviewer ? reviewerKey(currentReviewer) : '';
  const currentInCatalog = currentReviewer ? allReviewers.some(r => r.key === currentReviewerKey) : false;

  const reviewerOptions = React.useMemo<OctopusSelectOption[]>(() => [
    { value: '', label: t('reviewOff') },
    ...(currentReviewer && !currentInCatalog
      ? [{
          value: currentReviewerKey,
          label: `${currentReviewer.provider} / ${currentReviewer.model}${catalogReady ? ` (${t('unavailableOption', { name: '' }).replace(/[()（）\s]/g, '')})` : ''}`,
        }]
      : []),
    ...reviewerGroups.flatMap(group =>
      group.options.map(option => ({
        value: option.key,
        label: option.label,
        detail: option.detail,
        group: group.providerName,
      })),
    ),
  ], [catalogReady, currentInCatalog, currentReviewer, currentReviewerKey, reviewerGroups, t]);

  const reviewerNotice = catalogBusy
    ? 'smartReviewerCatalogLoading'
    : !catalogReady
      ? 'smartReviewerCatalogUnavailable'
      : !allReviewers.length
        ? 'smartReviewerNoOptions'
        : !currentReviewer
          ? 'smartReviewerRequired'
          : undefined;

  const showDisclosure = legacy && pendingMode !== undefined && !disabled;

  React.useLayoutEffect(() => { if (showDisclosure) disclosure.current?.focus(); }, [showDisclosure]);

  function changeMode(nextMode: SelectableRoutingMode, confirmedLegacy = false) {
    if (disabled) return;
    if (legacy && !confirmedLegacy) {
      setPendingMode(nextMode);
      return;
    }
    const remembered = nextMode === 'smart' && !legacy ? lastReviewer.current : undefined;
    const next = stageRoutingMode(draft, nextMode, confirmedLegacy, remembered);
    if (!next) return;
    setPendingMode(undefined);
    onEdit(next);
    onStaged?.(draft, next);
  }

  function cancelModeConfirmation() {
    if (pendingMode) {
      (modeInputs.current[pendingMode] ?? toggleButton.current)?.focus();
    }
    setPendingMode(undefined);
  }

  function handleReviewerSelect(nextKey: string) {
    if (disabled || !smart) return;
    if (!nextKey) {
      lastReviewer.current = undefined;
      const next = stageSmartReviewer(draft, undefined, true);
      if (next) onEdit(next);
      return;
    }
    const picked = allReviewers.find(r => r.key === nextKey);
    const route = picked
      ? { provider: picked.provider, model: picked.model }
      : currentReviewer && nextKey === currentReviewerKey
        ? { provider: currentReviewer.provider, model: currentReviewer.model }
        : undefined;
    if (!route) return;
    lastReviewer.current = route;
    const next = stageSmartReviewer(draft, route, true);
    if (next) onEdit(next);
  }

  const priorityOptions = (['balanced', 'quality', 'speed', ...(priority === 'cost' ? ['cost' as const] : [])] as const);

  return (
    <section className={`dtr-card dtr-smart-card${isSmart ? ' dtr-smart-card-active' : ''}`} aria-labelledby={`${panel}-title`}>
      <div className="dtr-smart-header">
        <div className="dtr-smart-header-copy">
          <div className="dtr-inline dtr-smart-title-row">
            <h3 id={`${panel}-title`}>{t('routingModeLegend')}</h3>
            {isSmart && (
              <span className={`dtr-pill ${currentReviewer ? 'dtr-pill-success' : 'dtr-pill-warn'}`}>
                {currentReviewer ? t('smartReviewerConfigured') : t('smartReviewerNotConfigured')}
              </span>
            )}
            {legacy && <span className="dtr-pill dtr-pill-warn">{t('legacyMode')}</span>}
          </div>
          <p className="dtr-muted">
            {legacy
              ? t('legacyStrictPolicy')
              : isSmart
                ? t('routingModeSmartHint')
                : t('routingModeFixedHint')}
          </p>
        </div>

        {!legacy ? (
          <div className="dtr-smart-toggle-wrap">
            <span>{t('smartToggleLabel')}</span>
            <button
              ref={toggleButton}
              type="button"
              role="switch"
              aria-checked={isSmart}
              aria-label={t('smartToggleLabel')}
              className="dtr-switch dtr-switch-lg"
              disabled={disabled}
              onClick={() => changeMode(isSmart ? 'fixed' : 'smart')}
            />
          </div>
        ) : (
          !editingLegacy && (
            <button type="button" disabled={disabled} onClick={() => setEditingLegacy(true)}>
              {t('changeLegacyMode')}
            </button>
          )
        )}
      </div>

      {legacy && (
        <div className="dtr-smart-legacy-bar" hidden={!editingLegacy}>
          <fieldset disabled={disabled || !editingLegacy} aria-label={t('routingModeLegend')}>
            <div className="dtr-inline">
              {(['fixed', 'smart'] as const).map(option => (
                <label className="dtr-check-line" key={option}>
                  <input
                    type="radio"
                    name={`${panel}-mode`}
                    value={option}
                    checked={(pendingMode ?? mode) === option}
                    ref={element => { modeInputs.current[option] = element; }}
                    onChange={() => changeMode(option)}
                  />
                  <span>
                    <strong>{t(option === 'fixed' ? 'routingModeFixed' : 'routingModeSmart')}</strong>
                  </span>
                </label>
              ))}
            </div>
          </fieldset>
        </div>
      )}

      {showDisclosure && (
        <section
          className="dtr-dialog"
          aria-labelledby={`${panel}-confirmation`}
          tabIndex={-1}
          ref={disclosure}
          onKeyDown={event => {
            if (event.key === 'Escape' && !event.defaultPrevented && !event.nativeEvent.isComposing) {
              event.preventDefault();
              event.stopPropagation();
              cancelModeConfirmation();
            }
          }}
        >
          <h4 id={`${panel}-confirmation`}>{t('legacySwitchTitle')}</h4>
          <p>{t(pendingMode === 'fixed' ? 'legacySwitchFixed' : 'legacySwitchSmart')}</p>
          <div className="dtr-inline">
            <button type="button" onClick={cancelModeConfirmation}>{t('cancel')}</button>
            <button type="button" className="dtr-primary" onClick={() => changeMode(pendingMode, true)}>
              {t('legacySwitchConfirm')}
            </button>
          </div>
        </section>
      )}

      {formBlock && <p role="status" className="dtr-muted dtr-smart-block-note">{t(formBlock)}</p>}
      {onUndoStaging && (
        <div className="dtr-inline">
          <button type="button" disabled={disabled} onClick={() => { setPendingMode(undefined); onUndoStaging(); }}>
            {t('activationUndoStaging')}
          </button>
        </div>
      )}

      {legacy && draft.reviewed && (
        <div className="dtr-smart-body">
          <div className="dtr-smart-controls-grid">
            <div className="dtr-smart-field-block">
              <span className="dtr-smart-label">{t('reviewSelect')}</span>
              <p className="dtr-smart-static-val">{draft.reviewed.reviewer.provider} / {draft.reviewed.reviewer.model}</p>
            </div>
            <div className="dtr-smart-field-block">
              <span className="dtr-smart-label">{t('preferenceTitle')}</span>
              <p className="dtr-muted">{t('legacyPreferenceLocked')}</p>
            </div>
          </div>
          {children}
        </div>
      )}

      {!isSmart && !legacy && <div className="dtr-smart-field-block dtr-quick-preference">
        <span id={`${panel}-fixed-pref-label`} className="dtr-smart-label">{t('preferenceTitle')}</span>
        <div className="dtr-segmented" role="radiogroup" aria-labelledby={`${panel}-fixed-pref-label`}>
          {priorityOptions.map(value => <button key={value} type="button" role="radio" aria-checked={priority === value} disabled={disabled} className="dtr-seg-btn" onClick={() => onEdit({ ...draft, preference: value })}>{t(PREFERENCE_COPY[value].short)}</button>)}
        </div>
      </div>}
      {isSmart && smart && (
        <div className="dtr-smart-body">
          <div className="dtr-smart-controls-grid">
            <div className="dtr-smart-field-block">
              <label className="dtr-smart-label" htmlFor={`${panel}-reviewer`}>
                <span>{t('smartReviewerTitle')}</span>
                <span className="dtr-required-mark" aria-hidden="true">*</span>
              </label>
              <OctopusSelect
                triggerRef={registerReviewer}
                id={`${panel}-reviewer`}
                className={`dtr-reviewer-select${!currentReviewer || reviewerInvalid ? ' dtr-field-attention' : ''}`}
                disabled={disabled || (!catalogReady && !currentReviewer)}
                aria-required="true"
                aria-invalid={reviewerInvalid || undefined}
                aria-describedby={reviewerIssueId ? `${reviewerIssueId} ${panel}-reviewer-hint` : `${panel}-reviewer-hint`}
                searchPlaceholder={t('searchModels')}
                emptyText={t('noModels')}
                minMenuWidth={280}
                showDetailInTrigger
                value={currentReviewerKey}
                onChange={handleReviewerSelect}
                options={reviewerOptions}
              />
              <p id={`${panel}-reviewer-hint`} className={`dtr-smart-micro${!currentReviewer ? ' dtr-text-warn' : ' dtr-muted'}`}>
                {reviewerNotice && <>{t(reviewerNotice)} </>}{t('smartReviewerHint')}
              </p>
              {catalogReady && catalog.has('openai-codex') && (
                <p className="dtr-smart-micro dtr-muted">{t('codexReviewerUnavailable')}</p>
              )}
            </div>

            <div className="dtr-smart-field-block">
              <span id={`${panel}-pref-label`} className="dtr-smart-label">{t('preferenceTitle')}</span>
              <div className="dtr-segmented" role="radiogroup" aria-labelledby={`${panel}-pref-label`}>
                {priorityOptions.map(value => {
                  const active = priority === value;
                  return (
                    <button
                      key={value}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      disabled={disabled}
                      className="dtr-seg-btn"
                      onClick={() => onEdit({ ...draft, preference: value })}
                    >
                      {t(PREFERENCE_COPY[value].short)}
                    </button>
                  );
                })}
              </div>
              <p className="dtr-smart-micro dtr-muted">{t(PREFERENCE_COPY[priority].desc)}</p>
            </div>
          </div>

          {children}
        </div>
      )}
    </section>
  );
}
