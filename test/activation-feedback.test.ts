import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canRequestActivation, checkActivationCatalog, possibleReviewer, type ProfileCatalog } from '../src/ui/activation-request.ts';
import { activationCatalogFeedback, activationFormBlock, activationKeepsReviewer, activationPreviewBlock, activationSaveFeedback } from '../src/ui/activation-feedback.ts';
import { en, zh, type Translate } from '../src/ui/settings-copy.ts';

const group = (provider: string, model: string) => ({ id: provider, name: provider, models: [{ id: model, name: model }] });
const api: ProfileCatalog = { default: { provider: 'api', model: 'judge' }, groups: [group('api', 'judge')], failures: [] };
const failed: ProfileCatalog = { ...api, failures: [{ id: 'other-api', name: 'Other', message: 'RAW_ADAPTER_ERROR' }] };
const codex: ProfileCatalog = { ...api, groups: [...api.groups, group('openai-codex', 'subscribed')] };

function translator(messages: typeof en | typeof zh): Translate {
  return (key, params = {}) => messages[key].replace(/\{(\w+)\}/g, (original, name: string) => String(params[name] ?? original));
}

test('catalog reasons distinguish loading, lookup failure, default shape and visible bridge routes', () => {
  assert.deepEqual(checkActivationCatalog(api, false, true), { kind: 'loading' });
  assert.deepEqual(checkActivationCatalog(api, false), { kind: 'unavailable' });
  assert.deepEqual(checkActivationCatalog(undefined, true), { kind: 'unavailable' });
  assert.deepEqual(checkActivationCatalog(failed, true), { kind: 'providerFailures', providers: ['other-api'] });
  assert.deepEqual(checkActivationCatalog({ ...api, default: { provider: 'api', model: '' } }, true), { kind: 'defaultMissing' });
  assert.deepEqual(checkActivationCatalog({ ...codex, default: { provider: 'openai-codex', model: 'subscribed' } }, true), { kind: 'defaultUnsupported', provider: 'openai-codex' });
  assert.deepEqual(checkActivationCatalog({ ...api, default: { provider: 'api', model: 'gone' } }, true), { kind: 'defaultNotListed', provider: 'api', model: 'gone' });
  assert.deepEqual(checkActivationCatalog({
    ...api, groups: [...api.groups, group('Antigravity-test', 'model')], routableProviders: ['test-acp', 'Antigravity-test'],
  }, true), { kind: 'bridgePresent', providers: ['test-acp', 'Antigravity-test'] });
});

test('catalog evidence is an early veto, not a new readiness gate or an assertion of transport support', () => {
  assert.equal(canRequestActivation(api, true), true);
  assert.equal(canRequestActivation(codex, true), true, 'non-default Codex is allowed in the catalog');
  assert.equal(possibleReviewer('openai-codex'), false, 'it is not an eligible reviewer');
  assert.equal(canRequestActivation(failed, true), false, 'any catalog failure still blocks');
  assert.equal(canRequestActivation(api, false), false, 'old or unavailable catalog still blocks');
  const opaque = { ...api, groups: [...api.groups, group('unknown-registration', 'opaque')] };
  assert.deepEqual(checkActivationCatalog(opaque, true), { kind: 'ready' }, 'Host still owns transport attestation');
});

test('catalog feedback uses safe provider identifiers, not raw adapter messages, in both languages', () => {
  for (const messages of [en, zh]) {
    const t = translator(messages);
    const text = activationCatalogFeedback(checkActivationCatalog(failed, true), t)!;
    assert.match(text, /other-api/);
    assert.doesNotMatch(text, /RAW_ADAPTER_ERROR|\{providers\}/);
    assert.equal(activationCatalogFeedback(checkActivationCatalog(api, true), t), undefined);
  }
});

test('preview follows the same form, reviewer and consent gates and identifies draft-only state', () => {
  const writable = { status: 'ready', writable: true } as const;
  const ordinary = { saving: false, stale: false, previewOpen: false, staged: false };
  assert.equal(activationFormBlock(writable, ordinary), undefined);
  assert.equal(activationFormBlock(writable, { ...ordinary, staged: true }), 'activationFormStaged');
  assert.equal(activationFormBlock(writable, { ...ordinary, previewOpen: true }), 'activationFormPreviewOpen');
  assert.equal(activationFormBlock(writable, { ...ordinary, stale: true, staged: true }), 'activationFormStale');
  assert.equal(activationFormBlock(writable, { ...ordinary, saving: true, staged: true }), 'activationFormSaving');
  assert.equal(activationFormBlock({ ...writable, writable: false }, ordinary), 'activationFormReadOnly');
  assert.equal(activationFormBlock({ status: 'unavailable', writable: false }, ordinary), 'activationFormUnavailable');
  assert.equal(activationFormBlock({ status: 'loading', writable: false }, ordinary), 'activationFormLoading');
  assert.equal(activationPreviewBlock(undefined, false, false, false), 'activationNoReviewers');
  assert.equal(activationPreviewBlock(undefined, true, false, false), 'chooseReview');
  assert.equal(activationPreviewBlock(undefined, true, true, false), 'activationNeedsConsent');
  assert.equal(activationPreviewBlock(undefined, true, true, true), undefined);
  assert.equal(activationPreviewBlock('activationFormStaged', true, true, true), 'activationFormStaged');
  assert.equal(activationPreviewBlock(undefined, true, true, true, true), 'activationUnchangedReviewer');
});

test('identical automatic reviewer is a no-op but a legacy fixed policy still has a migration preview', () => {
  const reviewer = { provider: 'api', model: 'judge', allowScenarioData: true } as const;
  const policy = { reviewer, mode: 'required', priority: 'balanced' } as const;
  const automatic = { ...policy, useAutomaticPool: true } as const;
  assert.equal(activationKeepsReviewer(policy, reviewer), false);
  assert.equal(activationKeepsReviewer(automatic, reviewer), true);
  assert.equal(activationKeepsReviewer(automatic, { provider: 'other', model: reviewer.model }), false);
  assert.equal(activationKeepsReviewer(automatic, { provider: reviewer.provider, model: 'other' }), false);
});

test('activation saves distinguish a changed revision, unconfirmed transport and unknown refusal without guessing an idle-root error', () => {
  assert.equal(activationSaveFeedback('refused', 1, 2), 'activationSaveStale');
  assert.equal(activationSaveFeedback('refused', 1, 1), 'activationSaveUnknown');
  assert.equal(activationSaveFeedback('refused', 1, undefined), 'activationSaveUnknown');
  assert.equal(activationSaveFeedback('refused', undefined, 1), 'activationSaveUnknown');
  assert.equal(activationSaveFeedback('transport', 1, 2), 'activationSaveUnconfirmed');
  assert.equal(activationSaveFeedback('refused', 1, 2, 'mode'), 'modeSaveStale');
  assert.equal(activationSaveFeedback('refused', 1, 1, 'mode'), 'modeSaveUnknown');
  assert.doesNotMatch(en.modeSaveUnknown, /\bidle\b/);
  assert.doesNotMatch(zh.modeSaveUnknown, /空闲/);
  assert.equal(activationSaveFeedback('validation', 1, 1), undefined);
  assert.match(en.activationSaveUnknown, /did not confirm.+wait for all.*idle/);
  assert.match(zh.activationSaveUnknown, /未确认.+也未提供.+请等所有根会话空闲/);
});
