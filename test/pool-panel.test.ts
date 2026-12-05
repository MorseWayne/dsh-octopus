import assert from 'node:assert/strict';
import {test} from 'node:test';
import {ATLAS_MODELS, atlasForMappedRoute, atlasForRoute} from '../src/core/capability-atlas.ts';
import type {ModelEvidence} from '../src/core/model-evidence.ts';
import {createDefaultRoutingConfig, MAX_CANDIDATE_POOL_SIZE} from '../src/core/routing-policy.ts';
import type {ModelCatalog} from '../src/core/recommendations.ts';
import {indexCatalog, searchCatalog} from '../src/ui/catalog-index.ts';
import {poolEn, poolZh} from '../src/ui/pool-copy.ts';
import {
  buildChipViewModels, buildPickerGroups, checkPoolEditLimit, computePickerPlacement,
  createRouteEvidenceLookup, defaultRouteEvidence, describePoolCatalog,
  findDuplicateProviderNames, flattenPickerOptions, moveActiveIndex, partitionUnlistedSelections,
  resolveFocusAfterChipRemove, resolveFocusAfterConvertToAll,
} from '../src/ui/pool-panel-feedback.ts';
import {
  convertModelToAllEfforts, explicitPool, isModelSelected, pairKey, removeModel, rowsForModel,
  selectedModelPairs, selectionMode, selectModel, toggleModel, type Pool,
} from '../src/ui/pool-selection.ts';
import type {GrantSnapshot} from '../src/ui/preview-evidence.ts';
import {describeSelection} from '../src/ui/selection-status.ts';

const readyGrants = (allowed: readonly {provider: string; model: string}[]): GrantSnapshot => ({
  status: 'ready',
  revision: 1,
  writable: true,
  value: {enabled: true, allowedModels: [...allowed]},
});

const unknownGrants: GrantSnapshot = {
  status: 'unavailable',
  revision: undefined,
  writable: false,
  value: undefined,
};

test('explicit selection never materializes built-in defaults and explicit empty never falls back', () => {
  assert.equal(selectionMode(undefined), 'unset');
  assert.deepEqual(explicitPool(undefined), []);
  assert.equal(selectionMode([]), 'empty');
  assert.deepEqual(explicitPool([]), []);

  // First user pick from unset starts from [] and adds a wildcard entry with no effort field.
  const first = selectModel(explicitPool(undefined), 'openai-codex', 'gpt-6.2-astra');
  assert.deepEqual(first, [{provider: 'openai-codex', model: 'gpt-6.2-astra'}]);
  assert.equal(Object.hasOwn(first[0]!, 'effort'), false);
  assert.equal(selectionMode(first), 'selected');

  // Removing the last selected model produces explicit [], never undefined.
  const afterRemove = removeModel(first, 'openai-codex', 'gpt-6.2-astra');
  assert.deepEqual(afterRemove, []);
  assert.equal(selectionMode(afterRemove), 'empty');
  assert.equal(isModelSelected(afterRemove, 'openai-codex', 'gpt-6.2-astra'), false);
});

test('new picks have no effort while legacy pinned efforts stay preserved until intentionally converted', () => {
  const initial: Pool = [
    {provider: 'openai-codex', model: 'gpt-6.2-astra', effort: 'high'},
    {provider: 'openai-codex', model: 'gpt-6.2-astra', effort: 'xhigh'},
    {provider: 'custom-api', model: 'legacy-model', effort: 'gone'},
  ];

  // Re-selecting an already-selected legacy model must not silently strip or expand its efforts.
  assert.equal(selectModel(initial, 'openai-codex', 'gpt-6.2-astra'), initial);

  // Adding a new model adds a wildcard entry without touching existing legacy rows.
  const withAdded = toggleModel(initial, 'anthropic', 'claude-sonnet-4');
  assert.deepEqual(rowsForModel(withAdded, 'openai-codex', 'gpt-6.2-astra'), [
    {provider: 'openai-codex', model: 'gpt-6.2-astra', effort: 'high'},
    {provider: 'openai-codex', model: 'gpt-6.2-astra', effort: 'xhigh'},
  ]);
  assert.deepEqual(rowsForModel(withAdded, 'custom-api', 'legacy-model'), [
    {provider: 'custom-api', model: 'legacy-model', effort: 'gone'},
  ]);
  const addedRow = rowsForModel(withAdded, 'anthropic', 'claude-sonnet-4')[0]!;
  assert.deepEqual(addedRow, {provider: 'anthropic', model: 'claude-sonnet-4'});
  assert.equal(Object.hasOwn(addedRow, 'effort'), false);

  // Intentional conversion replaces only the target model in place with a single wildcard row.
  const converted = convertModelToAllEfforts(withAdded, 'openai-codex', 'gpt-6.2-astra');
  assert.deepEqual(selectedModelPairs(converted), [
    {provider: 'openai-codex', model: 'gpt-6.2-astra'},
    {provider: 'custom-api', model: 'legacy-model'},
    {provider: 'anthropic', model: 'claude-sonnet-4'},
  ]);
  assert.deepEqual(rowsForModel(converted, 'openai-codex', 'gpt-6.2-astra'), [
    {provider: 'openai-codex', model: 'gpt-6.2-astra'},
  ]);
  assert.deepEqual(rowsForModel(converted, 'custom-api', 'legacy-model'), [
    {provider: 'custom-api', model: 'legacy-model', effort: 'gone'},
  ]);

  // Converting an already-wildcard model is a no-op.
  assert.equal(convertModelToAllEfforts(converted, 'openai-codex', 'gpt-6.2-astra'), converted);

  // Toggling off removes all legacy rows for that model while preserving others.
  const removedLegacy = toggleModel(converted, 'custom-api', 'legacy-model');
  assert.deepEqual(rowsForModel(removedLegacy, 'custom-api', 'legacy-model'), []);
  assert.equal(isModelSelected(removedLegacy, 'openai-codex', 'gpt-6.2-astra'), true);
});

test('saved strategy distinguishes fixed, inherited, inactive and reviewed policies', () => {
  const config = createDefaultRoutingConfig();
  assert.equal(describeSelection(config).mode, 'selectionDefault');
  config.builtins.quick = {enabled: true, binding: {mode: 'explicit', provider: 'A', model: 'm'}};
  config.builtins.deep = {enabled: false, binding: {mode: 'explicit', provider: 'B', model: 'm'}};
  assert.deepEqual(describeSelection(config), {mode: 'selectionFixed', bindings: 'fixedCount', count: 1});
  config.reviewed = {mode: 'required', priority: 'balanced', reviewer: {provider: 'API', model: 'judge', allowScenarioData: true}};
  assert.equal(describeSelection(config).mode, 'selectionReviewed');
  config.reviewed.useAutomaticPool = true;
  assert.deepEqual(describeSelection(config), {mode: 'selectionAutomatic', bindings: 'fixedDormant', count: 1});
  delete config.reviewed;
  assert.equal(describeSelection(config).mode, 'selectionFixed');
});

test('picker groups and chips disambiguate duplicate provider and model names and flag unrecorded models', () => {
  const catalog = indexCatalog({
    groups: [
      {
        id: 'openai-a',
        name: 'OpenAI',
        models: [
          {id: 'gpt-6.2-astra', name: 'GPT-6.2 Astra', reasoning: {efforts: [{id: 'high', name: 'High'}, {id: 'xhigh', name: 'XHigh'}]}},
          {id: 'gpt-dup-1', name: 'Shared Name'},
          {id: 'gpt-dup-2', name: 'Shared Name'},
        ],
      },
      {
        id: 'openai-b',
        name: 'OpenAI',
        models: [
          {id: 'gpt-dup-1', name: 'Shared Name'},
        ],
      },
      {
        id: 'flaky',
        name: 'Flaky Provider',
        models: [
          {id: 'flaky-model', name: 'Flaky Model'},
        ],
      },
    ],
    failures: [
      {id: 'flaky', name: 'Flaky Provider', message: 'timeout'},
    ],
  });

  assert.deepEqual([...findDuplicateProviderNames(catalog)], ['OpenAI']);

  const evidence = new Map<string, readonly string[]>([
    [pairKey('openai-a', 'gpt-6.2-astra'), ['high', 'xhigh']],
  ]);
  const grants = readyGrants([
    {provider: 'openai-a', model: 'gpt-6.2-astra'},
    {provider: 'openai-a', model: 'gpt-dup-1'},
  ]);
  const pool: Pool = [
    {provider: 'openai-a', model: 'gpt-6.2-astra', effort: 'high'},
    {provider: 'openai-a', model: 'gpt-6.2-astra', effort: 'obsolete'},
    {provider: 'openai-a', model: 'gpt-dup-1'},
    {provider: 'openai-a', model: 'gpt-dup-2'},
    {provider: 'openai-b', model: 'gpt-dup-1'},
  ];

  const {groups} = searchCatalog(catalog, '', 48);
  const pickerGroups = buildPickerGroups(groups, pool, catalog, grants, evidence);
  assert.equal(pickerGroups.length, 3);
  assert.equal(pickerGroups[0]!.showProviderId, true);
  assert.equal(pickerGroups[1]!.showProviderId, true);
  assert.equal(pickerGroups[2]!.failed, true);
  assert.equal(pickerGroups[2]!.options[0]!.disabled, true);
  const cached = {provider:'flaky',model:'flaky-model'};
  assert.equal(buildChipViewModels([cached], catalog, true, false, readyGrants([cached]))[0]!.catalogStatus, 'providerUnverified');

  // Unrecorded model is selectable (disabled: false) and flagged recorded: false.
  const unrecordedOpt = pickerGroups[0]!.options[1]!;
  assert.equal(unrecordedOpt.model, 'gpt-dup-1');
  assert.equal(unrecordedOpt.disabled, false);
  assert.equal(unrecordedOpt.recorded, false);
  assert.equal(unrecordedOpt.showModelId, true);
  assert.equal(unrecordedOpt.selected, true);

  // Recorded model with legacy efforts reports recorded: true and surfaces pinned efforts.
  const recordedOpt = pickerGroups[0]!.options[0]!;
  assert.equal(recordedOpt.recorded, true);
  assert.deepEqual(recordedOpt.legacyEfforts, ['high', 'obsolete']);

  // Chip view models preserve disambiguation, legacy effort verification, unrecorded & grant status.
  const chips = buildChipViewModels(pool, catalog, true, false, grants, evidence);
  assert.equal(chips.length, 4);

  const astraChip = chips[0]!;
  assert.equal(astraChip.showProviderId, true);
  assert.equal(astraChip.effortMode, 'legacy');
  assert.equal(astraChip.canConvertToAll, true);
  assert.deepEqual(astraChip.legacyEfforts, [
    {id: 'high', verified: true},
    {id: 'obsolete', verified: false},
  ]);
  assert.equal(astraChip.recorded, true);
  assert.equal(astraChip.hasEffortEvidenceMatch, true);
  assert.equal(astraChip.grantStatus, 'profileListed');

  const dupA1 = chips[1]!;
  const dupA2 = chips[2]!;
  const dupB1 = chips[3]!;
  assert.equal(dupA1.showModelId, true);
  assert.equal(dupA2.showModelId, true);
  assert.equal(dupA1.recorded, false);
  assert.equal(dupA2.grantStatus, 'profileMissing');
  assert.notEqual(dupA1.routeLabel, dupA2.routeLabel);
  assert.notEqual(dupA1.routeLabel, dupB1.routeLabel);
  assert.equal(dupB1.showProviderId, true);
});

test('chip view models keep selections intact across loading, catalog failure, provider failure, and absence', () => {
  const catalog = indexCatalog({
    groups: [
      {id: 'healthy', name: 'Healthy', models: [{id: 'listed', name: 'Listed'}]},
    ],
    failures: [
      {id: 'down', name: 'Down Provider', message: '503'},
    ],
  });
  const pool: Pool = [
    {provider: 'healthy', model: 'listed'},
    {provider: 'down', model: 'kept-on-down', effort: 'high'},
    {provider: 'healthy', model: 'removed-model'},
  ];
  const emptyEvidence = new Map<string, readonly string[]>();

  // While loading or catalog unavailable, every chip reports catalogUnverified (never falsely unavailable).
  const loadingChips = buildChipViewModels(pool, catalog, false, true, unknownGrants, emptyEvidence);
  assert.deepEqual(loadingChips.map(c => c.catalogStatus), ['catalogUnverified', 'catalogUnverified', 'catalogUnverified']);
  assert.deepEqual(loadingChips.map(c => c.grantStatus), ['grantUnknown', 'grantUnknown', 'grantUnknown']);

  // Once ready, chips distinguish listed, providerUnverified, and unavailable cleanly.
  const readyChips = buildChipViewModels(pool, catalog, true, false, unknownGrants, emptyEvidence);
  assert.deepEqual(readyChips.map(c => c.catalogStatus), ['listed', 'providerUnverified', 'unavailable']);
  // Legacy effort on an unverified provider is not falsely marked unverified-effort.
  assert.deepEqual(readyChips[1]!.legacyEfforts, [{id: 'high', verified: true}]);
});

test('describePoolCatalog distinguishes loading, failed, all-failed, empty, partial, and search misses', () => {
  const emptyCatalog = indexCatalog({groups: [], failures: []});
  assert.deepEqual(describePoolCatalog(emptyCatalog, false, true, '', 0), {
    state: 'loading', showSearch: false, showUnlisted: false, retryable: false,
    failedProviders: [], emptyResult: 'none', matchedFailedProviders: [],
  });
  assert.deepEqual(describePoolCatalog(emptyCatalog, true, true, '', 0).state, 'loading');
  assert.deepEqual(describePoolCatalog(emptyCatalog, false, false, '', 0), {
    state: 'failed', showSearch: false, showUnlisted: false, retryable: true,
    failedProviders: [], emptyResult: 'none', matchedFailedProviders: [],
  });
  assert.deepEqual(describePoolCatalog(emptyCatalog, true, false, '', 0), {
    state: 'empty', showSearch: false, showUnlisted: true, retryable: false,
    failedProviders: [], emptyResult: 'noCatalog', matchedFailedProviders: [],
  });

  const allFailedCatalog = indexCatalog({
    groups: [],
    failures: [{id: 'openai-codex', name: 'OpenAI Codex', message: 'timeout'}],
  });
  assert.deepEqual(describePoolCatalog(allFailedCatalog, true, false, '', 0), {
    state: 'allFailed', showSearch: false, showUnlisted: true, retryable: true,
    failedProviders: ['OpenAI Codex'], emptyResult: 'none', matchedFailedProviders: [],
  });

  const partialData: ModelCatalog = {
    groups: [{id: 'anthropic', name: 'Anthropic', models: [{id: 'claude-sonnet', name: 'Claude Sonnet'}]}],
    failures: [{id: 'openai-codex', name: 'OpenAI Codex', message: 'offline'}],
  };
  const partialCatalog = indexCatalog(partialData);
  const allMatches = searchCatalog(partialCatalog, '', 24);
  assert.deepEqual(describePoolCatalog(partialCatalog, true, false, '', allMatches.groups.length), {
    state: 'partial', showSearch: true, showUnlisted: true, retryable: true,
    failedProviders: ['OpenAI Codex'], emptyResult: 'none', matchedFailedProviders: [],
  });

  const failedNameQuery = 'codex';
  const failedNameMatches = searchCatalog(partialCatalog, failedNameQuery, 24);
  assert.deepEqual(describePoolCatalog(partialCatalog, true, false, failedNameQuery, failedNameMatches.groups.length), {
    state: 'partial', showSearch: true, showUnlisted: true, retryable: true,
    failedProviders: ['OpenAI Codex'], emptyResult: 'failedProvider', matchedFailedProviders: ['OpenAI Codex'],
  });

  const unrelatedQuery = 'nonexistent';
  const unrelatedMatches = searchCatalog(partialCatalog, unrelatedQuery, 24);
  assert.deepEqual(describePoolCatalog(partialCatalog, true, false, unrelatedQuery, unrelatedMatches.groups.length), {
    state: 'partial', showSearch: true, showUnlisted: true, retryable: true,
    failedProviders: ['OpenAI Codex'], emptyResult: 'noModels', matchedFailedProviders: [],
  });

  const readyCatalog = indexCatalog({
    groups: [{id: 'anthropic', name: 'Anthropic', models: [{id: 'claude-sonnet', name: 'Claude Sonnet'}]}],
    failures: [],
  });
  assert.deepEqual(describePoolCatalog(readyCatalog, true, false, '', 1), {
    state: 'ready', showSearch: true, showUnlisted: true, retryable: false,
    failedProviders: [], emptyResult: 'none', matchedFailedProviders: [],
  });
  assert.deepEqual(describePoolCatalog(readyCatalog, true, false, 'other', 0), {
    state: 'ready', showSearch: true, showUnlisted: true, retryable: false,
    failedProviders: [], emptyResult: 'noModels', matchedFailedProviders: [],
  });
});

test('partitionUnlistedSelections separates failed-provider routes from confirmed missing routes', () => {
  const catalog = indexCatalog({
    groups: [
      {id: 'healthy', name: 'Healthy', models: [{id: 'listed-model', name: 'Listed'}]},
      {id: 'flaky', name: 'Flaky', models: [{id: 'partial-listed', name: 'Partial Listed'}]},
    ],
    failures: [
      {id: 'down', name: 'Down', message: '503'},
      {id: 'flaky', name: 'Flaky', message: 'partial'},
    ],
  });
  const pool: Pool = [
    {provider: 'healthy', model: 'listed-model', effort: 'high'},
    {provider: 'flaky', model: 'partial-listed'},
    {provider: 'down', model: 'unverified-a', effort: 'low'},
    {provider: 'down', model: 'unverified-a', effort: 'high'},
    {provider: 'flaky', model: 'unverified-b'},
    {provider: 'healthy', model: 'removed-model'},
    {provider: 'removed-provider', model: 'old-model', effort: 'medium'},
    {provider: 'removed-provider', model: 'old-model', effort: 'high'},
  ];
  const {unverified, missing} = partitionUnlistedSelections(pool, catalog);
  assert.deepEqual(unverified.map(r => `${r.provider}/${r.model}`), ['down/unverified-a', 'flaky/unverified-b']);
  assert.deepEqual(missing.map(r => `${r.provider}/${r.model}`), ['healthy/removed-model', 'removed-provider/old-model']);
});

test('keyboard navigation skips disabled options and focus restoration tracks chip removal and conversion', () => {
  const options = [
    {disabled: true},
    {disabled: false},
    {disabled: true},
    {disabled: false},
    {disabled: false},
    {disabled: true},
  ];
  assert.equal(moveActiveIndex(options, -1, 'ArrowDown'), 1);
  assert.equal(moveActiveIndex(options, 1, 'ArrowDown'), 3);
  assert.equal(moveActiveIndex(options, 3, 'ArrowDown'), 4);
  assert.equal(moveActiveIndex(options, 4, 'ArrowDown'), 4);
  assert.equal(moveActiveIndex(options, 4, 'ArrowUp'), 3);
  assert.equal(moveActiveIndex(options, 3, 'ArrowUp'), 1);
  assert.equal(moveActiveIndex(options, -1, 'ArrowUp'), 4);
  assert.equal(moveActiveIndex(options, 1, 'End'), 4);
  assert.equal(moveActiveIndex(options, 4, 'Home'), 1);
  assert.equal(moveActiveIndex([{disabled: true}], -1, 'ArrowDown'), -1);
  assert.equal(moveActiveIndex([], -1, 'ArrowDown'), -1);

  const flatCheck = flattenPickerOptions([
    {providerId: 'p1', providerLabel: 'P1', showProviderId: false, failed: false, options: []},
  ]);
  assert.equal(flatCheck.length, 0);

  const chips = [{key: 'a'}, {key: 'b'}, {key: 'c'}];
  assert.deepEqual(resolveFocusAfterChipRemove(chips, 'a'), {kind: 'chip', key: 'b'});
  assert.deepEqual(resolveFocusAfterChipRemove(chips, 'b'), {kind: 'chip', key: 'c'});
  assert.deepEqual(resolveFocusAfterChipRemove(chips, 'c'), {kind: 'chip', key: 'b'});
  assert.deepEqual(resolveFocusAfterChipRemove([{key: 'only'}], 'only'), {kind: 'trigger'});
  assert.deepEqual(resolveFocusAfterConvertToAll('b'), {kind: 'chip', key: 'b'});
});

test('checkPoolEditLimit blocks additions over 128 while allowing legacy collapse and removals', () => {
  const filler: Pool = Array.from({length: MAX_CANDIDATE_POOL_SIZE - 2}, (_, i) => ({
    provider: 'p', model: `m-${i}`,
  }));
  const fullWithLegacy: Pool = [
    ...filler,
    {provider: 'openai', model: 'astra', effort: 'high'},
    {provider: 'openai', model: 'astra', effort: 'xhigh'},
  ];
  assert.equal(fullWithLegacy.length, MAX_CANDIDATE_POOL_SIZE);

  // Adding a 129th entry is rejected with ordinary limit feedback.
  const addedModel = selectModel(fullWithLegacy, 'anthropic', 'new-model');
  assert.deepEqual(
    checkPoolEditLimit(fullWithLegacy, addedModel, {provider: 'anthropic', model: 'new-model'}),
    {kind: 'limit', max: MAX_CANDIDATE_POOL_SIZE},
  );

  // Collapsing legacy efforts to all-efforts reduces length (128 -> 127) and succeeds.
  const collapsed = convertModelToAllEfforts(fullWithLegacy, 'openai', 'astra');
  assert.equal(collapsed.length, MAX_CANDIDATE_POOL_SIZE - 1);
  assert.equal(checkPoolEditLimit(fullWithLegacy, collapsed, {provider: 'openai', model: 'astra'}), undefined);

  // Clearing to explicit empty always succeeds.
  assert.equal(checkPoolEditLimit(fullWithLegacy, []), undefined);
});

test('pool copy keys have matching en/zh placeholders', () => {
  const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort();
  for (const key of Object.keys(poolEn) as (keyof typeof poolEn)[]) {
    assert.ok(typeof poolZh[key] === 'string' && poolZh[key].length > 0, `missing zh copy for ${key}`);
    assert.deepEqual(placeholders(poolZh[key]), placeholders(poolEn[key]), `placeholder mismatch for ${key}`);
  }
});

test('recorded status uses exact canonical model IDs across custom subscription proxies while staying compatible with legacy strict cards', () => {
  assert.ok(ATLAS_MODELS.length > 0);
  assert.ok(atlasForRoute('google', 'gemini-4-neon'));
  assert.ok(atlasForRoute('google-vertex', 'gemini-3.6-flash'));
  assert.ok(atlasForRoute('openai', 'gpt-6.2-astra'));
  assert.equal(atlasForMappedRoute('custom-proxy', 'gemini-4-neon'), undefined);
  assert.equal(atlasForRoute('custom-proxy', 'gemini-4-neon')?.id, 'gemini-4-neon');
  assert.equal(atlasForRoute('custom-proxy', 'gemini-4-neon-custom'), undefined);

  const catalog = indexCatalog({
    groups: [
      {
        id: 'google',
        name: 'Google',
        models: [
          {id: 'gemini-4-neon', name: 'Gemini 4 Neon', reasoning: {efforts: [{id: 'medium', name: 'Medium'}, {id: 'high', name: 'High'}]}},
          {id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro', reasoning: {efforts: [{id: 'high', name: 'High'}]}},
          {id: 'unknown-google-model', name: 'Unknown Model'},
        ],
      },
      {
        id: 'openai',
        name: 'OpenAI',
        models: [
          {id: 'gpt-6.2-astra', name: 'GPT-6.2 Astra', reasoning: {efforts: [{id: 'high', name: 'High'}, {id: 'xhigh', name: 'XHigh'}]}},
        ],
      },
      {
        id: 'custom-proxy',
        name: 'Custom Proxy',
        models: [
          {id: 'gemini-4-neon', name: 'Proxied Neon', reasoning: {efforts: [{id: 'high', name: 'High'}]}},
          {id: 'glm-5.2', name: 'GLM 5.2', reasoning: {efforts: [{id: 'high', name: 'High'}]}},
          {id: 'gemini-4-neon-custom', name: 'Custom Unlisted Suffix', reasoning: {efforts: [{id: 'high', name: 'High'}]}},
        ],
      },
    ],
    failures: [],
  });

  const pool: Pool = [
    {provider: 'google', model: 'gemini-4-neon'},
    {provider: 'openai', model: 'gpt-6.2-astra'},
    {provider: 'google', model: 'gemini-2.5-pro'},
    {provider: 'custom-proxy', model: 'gemini-4-neon'},
    {provider: 'custom-proxy', model: 'glm-5.2'},
    {provider: 'custom-proxy', model: 'gemini-4-neon-custom'},
    {provider: 'google', model: 'unknown-google-model'},
  ];
  const grants = readyGrants(pool);
  const {groups} = searchCatalog(catalog, '', 48);

  const pickerOptions = flattenPickerOptions(buildPickerGroups(groups, pool, catalog, grants));
  const opt = (provider: string, model: string) =>
    pickerOptions.find(item => item.provider === provider && item.model === model)!;

  assert.equal(opt('google', 'gemini-4-neon').recorded, true);
  assert.equal(opt('openai', 'gpt-6.2-astra').recorded, true);
  assert.equal(opt('google', 'gemini-2.5-pro').recorded, true);
  // Exact canonical model ID on a custom subscription proxy IS recorded; non-exact/unknown IDs are NOT.
  assert.equal(opt('custom-proxy', 'gemini-4-neon').recorded, true);
  assert.equal(opt('custom-proxy', 'glm-5.2').recorded, true);
  assert.equal(opt('custom-proxy', 'gemini-4-neon-custom').recorded, false);
  assert.equal(opt('google', 'unknown-google-model').recorded, false);

  const chips = buildChipViewModels(pool, catalog, true, false, grants);
  const chip = (provider: string, model: string) =>
    chips.find(item => item.provider === provider && item.model === model)!;

  assert.equal(chip('google', 'gemini-4-neon').recorded, true);
  assert.equal(chip('google', 'gemini-4-neon').hasEffortEvidenceMatch, true);
  assert.equal(chip('openai', 'gpt-6.2-astra').recorded, true);
  assert.equal(chip('openai', 'gpt-6.2-astra').hasEffortEvidenceMatch, true);
  assert.equal(chip('custom-proxy', 'gemini-4-neon').recorded, true);
  assert.equal(chip('custom-proxy', 'gemini-4-neon').hasEffortEvidenceMatch, true);
  // Active Coding Plan model with unverified static efforts accepts valid live efforts without false mismatch.
  assert.equal(chip('custom-proxy', 'glm-5.2').recorded, true);
  assert.equal(chip('custom-proxy', 'glm-5.2').hasEffortEvidenceMatch, true);
  // Historical atlas entry is recorded in the atlas, but has no verifiable nomination efforts.
  assert.equal(chip('google', 'gemini-2.5-pro').recorded, true);
  assert.equal(chip('google', 'gemini-2.5-pro').hasEffortEvidenceMatch, false);
  // Unknown or non-exact suffix IDs remain unrecorded.
  assert.equal(chip('custom-proxy', 'gemini-4-neon-custom').recorded, false);
  assert.equal(chip('google', 'unknown-google-model').recorded, false);

  // Legacy strict cards (non-retired) outside the atlas remain compatible, while retired-only cards stay unrecorded.
  const customStrictCards: readonly ModelEvidence[] = [
    {
      provider: 'legacy-strict', model: 'strict-only', effort: 'high', strengths: ['deep'],
      evidence: 'local-policy', summary: 'legacy', costUsdPerTask: null, durationSeconds: null,
      imageInput: null, contextTokens: null,
    },
    {
      provider: 'legacy-strict', model: 'retired-only', effort: 'low', strengths: ['scout'],
      evidence: 'local-policy', summary: 'retired', costUsdPerTask: null, durationSeconds: null,
      imageInput: null, contextTokens: null, retired: true,
    },
  ];
  const combinedLookup = createRouteEvidenceLookup(atlasForRoute, customStrictCards);
  assert.deepEqual(combinedLookup('legacy-strict', 'strict-only'), {recorded: true, efforts: ['high']});
  assert.deepEqual(combinedLookup('legacy-strict', 'retired-only'), {recorded: false, efforts: []});
  assert.equal(combinedLookup('google-vertex', 'gemini-3.6-flash').recorded, true);
  assert.equal(defaultRouteEvidence('antigravity-acp', 'gemini-4-neon').recorded, true);
  assert.ok(defaultRouteEvidence('antigravity-acp', 'gemini-4-neon').efforts.includes('high'));
});

test('computePickerPlacement flips cleanly, respects short viewports, RTL, and visual viewport offsets', () => {
  // Spacious below-anchor placement caps available height at 448px.
  const below = computePickerPlacement(
    {top: 100, bottom: 138, left: 40, right: 440, width: 400},
    {width: 1280, height: 800, layoutHeight: 800, offsetLeft: 0, offsetTop: 0},
  );
  assert.deepEqual(below, {up: false, availableHeight: 448, width: 400, left: 40, edge: 142});

  // Tight below + spacious above flips upward above anchor.
  const above = computePickerPlacement(
    {top: 700, bottom: 738, left: 40, right: 440, width: 400},
    {width: 1280, height: 800, layoutHeight: 800, offsetLeft: 0, offsetTop: 0},
  );
  assert.deepEqual(above, {up: true, availableHeight: 448, width: 400, left: 40, edge: 104});

  // Short viewport (e.g. mobile soft keyboard) never forces availableHeight above visible space.
  const cramped = computePickerPlacement(
    {top: 80, bottom: 118, left: 16, right: 304, width: 288},
    {width: 320, height: 200, layoutHeight: 200, offsetLeft: 0, offsetTop: 0},
  );
  assert.equal(cramped.up, false);
  assert.equal(cramped.edge, 122);
  assert.equal(cramped.availableHeight, 70);
  assert.ok(cramped.edge + cramped.availableHeight <= 200 - 8);
  assert.equal(cramped.width, 288);
  assert.equal(cramped.left, 16);

  // Narrow viewport clamps menu width to viewport width - 16 and keeps left within margins.
  const narrow = computePickerPlacement(
    {top: 50, bottom: 88, left: 10, right: 250, width: 240},
    {width: 260, height: 500, layoutHeight: 500, offsetLeft: 0, offsetTop: 0},
  );
  assert.equal(narrow.width, 244);
  assert.equal(narrow.left, 8);

  // RTL aligns menu to anchor right edge and clamps within viewport bounds.
  const rtl = computePickerPlacement(
    {top: 50, bottom: 88, left: 700, right: 960, width: 260},
    {width: 1000, height: 800, layoutHeight: 800, offsetLeft: 0, offsetTop: 0, rtl: true},
  );
  assert.equal(rtl.width, 280);
  assert.equal(rtl.left, 680);

  // Visual viewport offset (pinch-zoomed/scrolled) stays inside visual viewport.
  const zoomed = computePickerPlacement(
    {top: 450, bottom: 488, left: 120, right: 400, width: 280},
    {width: 500, height: 400, layoutHeight: 800, offsetLeft: 50, offsetTop: 100},
  );
  assert.equal(zoomed.up, true);
  assert.equal(zoomed.edge, 354);
  assert.equal(zoomed.availableHeight, 338);
  assert.ok(zoomed.left >= 58 && zoomed.left + zoomed.width <= 542);

  // Zero-sized viewport never produces negative width or height.
  const zero = computePickerPlacement(
    {top: 0, bottom: 0, left: 0, right: 0, width: 0},
    {width: 0, height: 0, layoutHeight: 0, offsetLeft: 0, offsetTop: 0},
  );
  assert.equal(zero.width, 0);
  assert.equal(zero.availableHeight, 0);
});
