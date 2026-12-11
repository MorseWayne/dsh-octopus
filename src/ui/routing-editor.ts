import {
  BUILTINS, BUILTIN_IDS, CLASSIC7_IDS, CUSTOM_ID_PATTERN, MAX_CUSTOM_CATEGORIES,
  generateCustomCategoryId, isBuiltinId,
} from '../core/categories.ts';
import type { BuiltinId } from '../core/categories.ts';
import {
  LOCAL_AGENT_MAX_TIMEOUT_SECONDS, LOCAL_AGENT_MIN_TIMEOUT_SECONDS, MIN_WORKTREE_AUTO_CLEAN_DAYS, MAX_WORKTREE_AUTO_CLEAN_DAYS, isValidAgentId,
  type LocalAgentsConfig,
} from '../core/local-agents.ts';
import type { ModelCatalog, RecommendationPreview } from '../core/recommendations.ts';
import {
  createDefaultRoutingConfig, parseCandidatePool, parseRoutingConfig, routingConfigFingerprint,
} from '../core/routing-policy.ts';
import type {
  Binding, BuiltinOverride, CustomCategory, RoutingBehavior, RoutingConfig, Target,
} from '../core/routing-policy.ts';
import { sameReviewerRoute } from './activation-request.ts';
import { SCENARIO_GROUPS, type ScenarioRouteRule } from '../core/scenario-routing.ts';
import { planModelGrant, requiredModelRoutes } from './model-grants.ts';
import type { ModelAuthorizationForm, Route } from './model-grants.ts';

export interface RoutingFormValue {
  routing?: RoutingConfig | null;
}
export interface RoutingFormSnapshot {
  status: 'loading' | 'ready' | 'unavailable';
  value: RoutingFormValue | undefined;
  revision: number | undefined;
  writable: boolean;
}
export type RoutingMutation = { op: 'set'; path: ['routing']; value: RoutingConfig };
export interface RoutingForm {
  getSnapshot(): RoutingFormSnapshot;
  subscribe(listener: () => void): () => void;
  mutate(ops: readonly RoutingMutation[], expectedRevision?: number): Promise<boolean>;
}

export interface BuiltinDraftEntry {
  enabled: boolean;
  binding: Binding;
}
export interface CustomCategoryDraft {
  id: string;
  persisted: boolean;
  name: string;
  purpose: string;
  avoid: string;
  enabled: boolean;
  proactive: boolean;
  binding: Binding;
}
export interface SmartDraft {
  mode: 'best-effort';
  reviewer?: NonNullable<RoutingConfig['smart']>['reviewer'];
}
export interface RoutingDraft {
  scenarioRoutes?: NonNullable<RoutingConfig['scenarioRoutes']>;
  effortProfile?: NonNullable<RoutingConfig['effortProfile']>;
  candidatePool?: NonNullable<RoutingConfig['candidatePool']>;
  preference?: NonNullable<RoutingConfig['preference']>;
  reviewed?: NonNullable<RoutingConfig['reviewed']>;
  smart?: SmartDraft;
  localAgents?: LocalAgentsConfig;
  defaultTarget: Target;
  behavior: RoutingBehavior;
  builtins: Record<BuiltinId, BuiltinDraftEntry>;
  custom: CustomCategoryDraft[];
  historyLimit: string;
}

export type RoutingSection = 'default' | BuiltinId | string;
export type RoutingField = 'provider' | 'model' | 'effort' | 'reviewer' | 'historyLimit' | 'localAgents' | 'id' | 'name' | 'purpose' | 'avoid';
export type RoutingIssueReason =
  | 'required' | 'history' | 'worktreeDays' | 'catalog' | 'catalogRequired' | 'structure'
  | 'customId' | 'customDuplicate' | 'customLimit' | 'text';
export interface RoutingValidationIssue {
  section: RoutingSection;
  field: RoutingField;
  reason: RoutingIssueReason;
  detail?: string;
}
export type RoutingEditorError = {
  kind: 'validation' | 'refused' | 'transport' | 'previewChanged' | 'grantUnavailable' | 'grantReadOnly' | 'grantFailed' | 'smartReviewerUnavailable';
  detail: string;
  retryRoutes?: Route[]; // A partial save retries only what the user just tried to authorize.
};
export interface RoutingEditorSnapshot {
  draft: RoutingDraft | undefined;
  revision: number | undefined;
  dirty: boolean;
  saving: boolean;
  stale: boolean;
  issue: RoutingValidationIssue | undefined;
  error: RoutingEditorError | undefined;
  notice: 'saved' | undefined;
}
export type BuiltinPreset = 'all' | 'classic7';
export interface CustomCategorySeed {
  id?: string;
  name?: string;
  purpose?: string;
  avoid?: string;
  proactive?: boolean;
}

const UNSAFE_TEXT = /[\p{Cc}\u2028\u2029\u200E\u200F\u202A-\u202E\u2066-\u2069]/u;
const CLASSIC7_SET = new Set<BuiltinId>(CLASSIC7_IDS);

function validSingleLine(value: string, limit: number): boolean {
  if (UNSAFE_TEXT.test(value)) return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && [...trimmed].length <= limit;
}

export function routingFormConfig(value: RoutingFormValue): RoutingConfig {
  return value.routing === undefined ? createDefaultRoutingConfig() : parseRoutingConfig(value.routing);
}

export function routingConfigToDraft(input: unknown, persistedCustomIds?: ReadonlySet<string>): RoutingDraft {
  const config = parseRoutingConfig(input);
  const builtins = Object.create(null) as Record<BuiltinId, BuiltinDraftEntry>;
  for (const id of BUILTIN_IDS) {
    const override = config.builtins[id];
    builtins[id] = {
      enabled: override?.enabled ?? BUILTINS[id].defaultEnabled,
      binding: override?.binding ? structuredClone(override.binding) : { mode: 'default' },
    };
  }
  const custom: CustomCategoryDraft[] = config.custom.map(entry => ({
    id: entry.id,
    persisted: persistedCustomIds ? persistedCustomIds.has(entry.id) : true,
    name: entry.name,
    purpose: entry.purpose,
    avoid: entry.avoid ?? '',
    enabled: entry.enabled,
    proactive: entry.proactive,
    binding: structuredClone(entry.binding),
  }));
  return {
    ...(config.scenarioRoutes && {scenarioRoutes: structuredClone(config.scenarioRoutes)}),
    ...(config.effortProfile && {effortProfile: structuredClone(config.effortProfile)}),
    defaultTarget: structuredClone(config.defaultTarget),
    behavior: { ...config.behavior },
    ...(config.candidatePool === undefined ? {} : {candidatePool: structuredClone(config.candidatePool)}),
    ...(config.preference ? {preference:config.preference} : {}),
    ...(config.reviewed ? {reviewed:structuredClone(config.reviewed)} : {}),
    ...(config.smart ? {smart:structuredClone(config.smart)} : {}),
    ...(config.localAgents ? {localAgents:structuredClone(config.localAgents)} : {}),
    builtins,
    custom,
    historyLimit: String(config.historyLimit),
  };
}

export function routingDraftToConfig(draft: RoutingDraft): RoutingConfig {
  const builtins: Partial<Record<BuiltinId, BuiltinOverride>> = {};
  for (const id of BUILTIN_IDS) {
    const entry = draft.builtins[id];
    if (!entry) continue;
    const override: BuiltinOverride = {};
    if (entry.enabled !== BUILTINS[id].defaultEnabled) override.enabled = entry.enabled;
    if (entry.binding.mode !== 'default') override.binding = entry.binding;
    if (Object.keys(override).length > 0) builtins[id] = override;
  }
  const custom: CustomCategory[] = draft.custom.map(entry => ({
    id: entry.id,
    name: entry.name,
    purpose: entry.purpose,
    ...(entry.avoid.trim() === '' ? {} : { avoid: entry.avoid }),
    enabled: entry.enabled,
    proactive: entry.proactive,
    binding: entry.binding,
  }));
  return parseRoutingConfig({
    version: 3,
    ...(draft.scenarioRoutes && {scenarioRoutes: draft.scenarioRoutes}),
    ...(draft.effortProfile && {effortProfile: draft.effortProfile}),
    defaultTarget: draft.defaultTarget,
    behavior: draft.behavior,
    ...(draft.candidatePool === undefined ? {} : {candidatePool: draft.candidatePool}),
    ...(draft.preference ? {preference:draft.preference} : {}),
    ...(draft.reviewed ? {reviewed:draft.reviewed} : {}),
    ...(draft.smart ? { smart: draft.smart.reviewer ? { mode: 'best-effort', reviewer: draft.smart.reviewer } : { mode: 'best-effort' } } : {}),
    ...(draft.localAgents ? { localAgents: draft.localAgents } : {}),
    builtins,
    custom,
    historyLimit: draft.historyLimit.trim() === '' ? NaN : Number(draft.historyLimit),
  });
}

// Distinguish policy edits from fixed-binding edits when planning authorization.
export function changesPolicy(draft: RoutingDraft, baseline: RoutingConfig): boolean {
  if (JSON.stringify(draft.reviewed) !== JSON.stringify(baseline.reviewed) || draft.preference !== baseline.preference
      || Boolean(draft.smart) !== Boolean(baseline.smart) || !sameReviewerRoute(draft.smart?.reviewer, baseline.smart?.reviewer)) return true;
  try {
    const key = (rows: RoutingDraft['candidatePool']) => rows === undefined ? undefined : JSON.stringify(parseCandidatePool(rows));
    return key(draft.candidatePool) !== key(baseline.candidatePool);
  } catch { return true; } // Invalid drafts cannot authorize; save reports the validation issue.
}
export function policyOnlyEdit(draft: RoutingDraft, baseline: RoutingConfig): boolean {
  try {
    const fixedConfig = ({ reviewed: _review, smart: _smart, preference: _priority, candidatePool: _pool, ...fixed }: RoutingConfig) => fixed;
    const after = routingDraftToConfig(draft);
    return changesPolicy(draft, baseline) && routingConfigFingerprint(fixedConfig(baseline)) === routingConfigFingerprint(fixedConfig(after));
  } catch { return false; }
}

function configForSave(draft: RoutingDraft, baseline?: RoutingConfig): RoutingConfig {
  const config = routingDraftToConfig(draft);
  if (baseline && routingConfigFingerprint(config) === routingConfigFingerprint(baseline)) return config;
  // A legacy smart profile can have a dormant explicit default. Keep that choice dormant on edit.
  const keepSmartDefault = config.defaultTarget.mode === 'explicit' && (config.smart || config.reviewed?.useAutomaticPool);
  delete config.smart;
  delete config.reviewed;
  delete config.preference;
  delete config.candidatePool;
  if (keepSmartDefault) config.smart = {mode:'best-effort'};
  return config;
}

export function routingSaveGrantRoutes(draft: RoutingDraft, baseline?: RoutingConfig, config?: RoutingConfig) {
  try { return requiredModelRoutes(config ?? configForSave(draft,baseline)); }
  catch { return []; } // An incomplete draft cannot authorize routes.
}

export function routingConfigMutations(input: unknown): RoutingMutation[] {
  return [{ op: 'set', path: ['routing'], value: parseRoutingConfig(input) }];
}

function validateExplicitTarget(
  section: RoutingSection,
  target: Extract<Target, { mode: 'explicit' }>,
  checkCatalog: boolean,
  catalog?: ModelCatalog,
  catalogReady = catalog !== undefined,
): RoutingValidationIssue | undefined {
  if (!target.provider.trim()) return { section, field: 'provider', reason: 'required' };
  if (!target.model.trim()) return { section, field: 'model', reason: 'required' };
  if (!checkCatalog) return undefined;
  if (!catalogReady || !catalog) return { section, field: 'model', reason: 'catalogRequired' };
  const group = catalog.groups.find(entry => entry.id === target.provider.trim());
  if (!group || catalog.failures.some(failure => failure.id === group.id)) {
    return { section, field: 'provider', reason: 'catalog' };
  }
  const model = group.models.find(entry => entry.id === target.model.trim());
  if (!model) return { section, field: 'model', reason: 'catalog' };
  if (target.reasoningEffort !== undefined && !model.reasoning?.efforts.some(effort => effort.id === target.reasoningEffort?.trim())) {
    return { section, field: 'effort', reason: 'catalog' };
  }
  return undefined;
}

export function routingDraftIssue(
  draft: RoutingDraft,
  catalog?: ModelCatalog,
  catalogReady = catalog !== undefined,
  ignoreSavedTargets = draft.reviewed?.useAutomaticPool === true,
): RoutingValidationIssue | undefined {
  const history = Number(draft.historyLimit);
  if (draft.historyLimit.trim() === '' || !Number.isInteger(history) || history < 1 || history > 1000) {
    return { section: 'default', field: 'historyLimit', reason: 'history' };
  }
  if (draft.custom.length > MAX_CUSTOM_CATEGORIES) {
    return { section: 'default', field: 'id', reason: 'customLimit' };
  }

  let anyEnabledFollowsDefault = false;
  for (const id of BUILTIN_IDS) {
    const entry = draft.builtins[id];
    if (entry?.enabled && entry.binding.mode === 'default') anyEnabledFollowsDefault = true;
  }
  for (const entry of draft.custom) {
    if (entry.enabled && entry.binding.mode === 'default') anyEnabledFollowsDefault = true;
  }

  // When smart routing is enabled, defaultTarget is dormant (default categories use smart routing),
  // whereas explicit per-category fixed bindings remain active under Mode A.
  if (draft.defaultTarget.mode === 'explicit') {
    const issue = validateExplicitTarget('default', draft.defaultTarget, !ignoreSavedTargets && !draft.smart && anyEnabledFollowsDefault, catalog, catalogReady);
    if (issue) return issue;
  }

  for (const id of BUILTIN_IDS) {
    const entry = draft.builtins[id];
    if (!entry || entry.binding.mode !== 'explicit') continue;
    // Dormant bindings on disabled categories still need valid structure, but stale catalog entries never block saving or disabling.
    const issue = validateExplicitTarget(id, entry.binding, !ignoreSavedTargets && entry.enabled, catalog, catalogReady);
    if (issue) return issue;
  }

  const seenCustomIds = new Set<string>();
  for (const entry of draft.custom) {
    const section = entry.id || 'custom';
    if (entry.id.length < 8 || entry.id.length > 40 || !CUSTOM_ID_PATTERN.test(entry.id) || /[^a-z0-9-]/.test(entry.id)) {
      return { section, field: 'id', reason: 'customId' };
    }
    if (seenCustomIds.has(entry.id)) {
      return { section, field: 'id', reason: 'customDuplicate' };
    }
    seenCustomIds.add(entry.id);
    if (!validSingleLine(entry.name, 40)) return { section, field: 'name', reason: 'text' };
    if (!validSingleLine(entry.purpose, 120)) return { section, field: 'purpose', reason: 'text' };
    if (entry.avoid !== '' && (UNSAFE_TEXT.test(entry.avoid) || (entry.avoid.trim() !== '' && !validSingleLine(entry.avoid, 80)))) {
      return { section, field: 'avoid', reason: 'text' };
    }
    if (entry.binding.mode === 'explicit') {
      const issue = validateExplicitTarget(section, entry.binding, !ignoreSavedTargets && entry.enabled, catalog, catalogReady);
      if (issue) return issue;
    }
  }

  if (draft.localAgents) {
    const days = draft.localAgents.worktreeAutoCleanDays;
    if (days !== undefined && (!Number.isSafeInteger(days) || days < MIN_WORKTREE_AUTO_CLEAN_DAYS || days > MAX_WORKTREE_AUTO_CLEAN_DAYS)) {
      return { section: 'default', field: 'localAgents', reason: 'worktreeDays' };
    }
    const mergePrefs = draft.localAgents as { worktreeAutoAgentMerge?: unknown; worktreeCleanupAfterMerge?: unknown };
    if (mergePrefs.worktreeAutoAgentMerge !== undefined && typeof mergePrefs.worktreeAutoAgentMerge !== 'boolean') {
      return { section: 'default', field: 'localAgents', reason: 'structure', detail: 'worktreeAutoAgentMerge must be a boolean' };
    }
    if (mergePrefs.worktreeCleanupAfterMerge !== undefined && typeof mergePrefs.worktreeCleanupAfterMerge !== 'boolean') {
      return { section: 'default', field: 'localAgents', reason: 'structure', detail: 'worktreeCleanupAfterMerge must be a boolean' };
    }
    const t = draft.localAgents.timeoutSeconds;
    if (!Number.isSafeInteger(t) || t < LOCAL_AGENT_MIN_TIMEOUT_SECONDS || t > LOCAL_AGENT_MAX_TIMEOUT_SECONDS) {
      return { section: 'default', field: 'localAgents', reason: 'structure', detail: `Timeout must be ${LOCAL_AGENT_MIN_TIMEOUT_SECONDS}–${LOCAL_AGENT_MAX_TIMEOUT_SECONDS}s` };
    }
    const seen = new Set<string>();
    for (const rule of draft.localAgents.exceptions) {
      if (!isValidAgentId(rule.agent)) {
        return { section: 'default', field: 'localAgents', reason: 'structure', detail: 'Invalid local agent ID' };
      }
      if (!rule.model.trim()) {
        return { section: 'default', field: 'localAgents', reason: 'required' };
      }
      const key = `${rule.agent}:${rule.scope}`;
      if (seen.has(key)) {
        return { section: 'default', field: 'localAgents', reason: 'structure', detail: `Duplicate exception for ${rule.agent} (${rule.scope})` };
      }
      seen.add(key);
    }
  }

  try { routingDraftToConfig(draft); }
  catch (error) {
    return { section: 'default', field: 'model', reason: 'structure', detail: error instanceof Error ? error.message : String(error) };
  }
  return undefined;
}

function sameEffectiveActiveTargets(a: RoutingConfig, b: RoutingConfig): boolean {
  const strip = (config: RoutingConfig) => {
    const { localAgents: _la, ...rest } = config;
    return routingConfigFingerprint({
      ...rest,
      behavior: { guidance: true, delegationMode: 'passive', strict: false },
    });
  };
  return strip(a) === strip(b);
}

/** Staged, revision-bound V3 editor. Preset toggles, custom categories, previews, and saves are explicit actions. */
export class RoutingEditor {
  private state: RoutingEditorSnapshot = {
    draft: undefined, revision: undefined, dirty: false, saving: false, stale: false,
    issue: undefined, error: undefined, notice: undefined,
  };
  private listeners = new Set<() => void>();
  private readonly customBindings = new Map<string, Target>();
  private readonly explicitTargets = new Map<string, Extract<Target, { mode: 'explicit' }>>();
  private savedConfig: RoutingConfig | undefined;
  private savedFingerprint: string | undefined;
  private persistedCustomIds = new Set<string>();
  private readonly stop: () => void;
  private disposed = false;
  private readonly form: RoutingForm;
  private readonly grants: ModelAuthorizationForm;

  constructor(form: RoutingForm, grants: ModelAuthorizationForm) {
    this.form = form;
    this.grants = grants;
    this.accept();
    this.stop = form.subscribe(() => {
      if (this.state.saving) return;
      if (!this.state.dirty) this.accept();
      else {
        const stale = this.baselineChanged(form.getSnapshot());
        this.publish({ ...this.state, stale });
      }
    });
  }

  readonly getSnapshot = (): RoutingEditorSnapshot => this.state;
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  dispose(): void { this.disposed = true; this.stop(); this.listeners.clear(); }

  private publish(state: RoutingEditorSnapshot): void {
    if (this.disposed) return;
    this.state = state;
    for (const listener of this.listeners) listener();
  }

  private remember(draft: RoutingDraft, reset = false): void {
    if (reset) { this.customBindings.clear(); this.explicitTargets.clear(); }
    if (draft.defaultTarget.mode === 'explicit') this.explicitTargets.set('default', structuredClone(draft.defaultTarget));
    for (const id of BUILTIN_IDS) {
      const binding = draft.builtins[id].binding;
      if (binding.mode !== 'default') {
        this.customBindings.set(id, structuredClone(binding));
        if (binding.mode === 'explicit') this.explicitTargets.set(id, structuredClone(binding));
      }
    }
    for (const entry of draft.custom) {
      if (entry.binding.mode !== 'default') {
        this.customBindings.set(entry.id, structuredClone(entry.binding));
        if (entry.binding.mode === 'explicit') this.explicitTargets.set(entry.id, structuredClone(entry.binding));
      }
    }
  }

  private baselineChanged(host: RoutingFormSnapshot): boolean {
    if (!host.value || host.status !== 'ready' || host.revision !== this.state.revision) return true;
    try { return routingConfigFingerprint(routingFormConfig(host.value)) !== this.savedFingerprint; }
    catch { return true; }
  }

  private computeDirty(draft: RoutingDraft): boolean {
    if (this.savedFingerprint === undefined) return true;
    try {
      return routingConfigFingerprint(routingDraftToConfig(draft)) !== this.savedFingerprint;
    } catch {
      return true;
    }
  }

  private accept(notice?: 'saved'): void {
    const host = this.form.getSnapshot();
    try {
      const config = host.value === undefined ? undefined : routingFormConfig(host.value);
      const fingerprint = config === undefined ? undefined : routingConfigFingerprint(config);
      const partial = !notice && this.state.error?.kind === 'grantFailed' && this.savedFingerprint === fingerprint
        ? this.state.error : undefined;
      this.savedConfig = config;
      this.savedFingerprint = fingerprint;
      this.persistedCustomIds = new Set(config?.custom.map(entry => entry.id) ?? []);
      const draft = config === undefined ? undefined : routingConfigToDraft(config, this.persistedCustomIds);
      this.customBindings.clear();
      this.explicitTargets.clear();
      if (draft) this.remember(draft, true);
      this.publish({
        draft, revision: host.revision, dirty: false, saving: false, stale: false,
        issue: undefined, error: partial, notice,
      });
    } catch (error) {
      this.savedConfig = undefined;
      this.savedFingerprint = undefined;
      this.persistedCustomIds.clear();
      this.publish({
        ...this.state, draft: undefined, revision: host.revision, dirty: false, saving: false, stale: false,
        issue: undefined, error: { kind: 'validation', detail: error instanceof Error ? error.message : String(error) }, notice: undefined,
      });
    }
  }

  edit(draft: RoutingDraft, revision = this.state.revision): void {
    const host = this.form.getSnapshot();
    if (this.disposed || this.state.saving || host.status !== 'ready' || !host.writable) return;
    const stale = host.revision !== revision || this.baselineChanged(host);
    const cloned = structuredClone(draft);
    if (cloned.scenarioRoutes && !Object.keys(cloned.scenarioRoutes).length) delete cloned.scenarioRoutes;
    this.remember(cloned);
    this.publish({
      ...this.state, draft: cloned, revision, dirty: this.computeDirty(cloned), stale,
      issue: undefined, error: undefined, notice: undefined,
    });
  }

  editBehavior(patch: Partial<RoutingBehavior>, revision = this.state.revision): void {
    const draft = this.state.draft;
    if (!draft) return;
    this.edit({ ...draft, behavior: { ...draft.behavior, ...patch } }, revision);
  }

  setBuiltinEnabled(id: BuiltinId, enabled: boolean, revision = this.state.revision): void {
    const draft = this.state.draft;
    if (!draft || !isBuiltinId(id)) return;
    this.edit({
      ...draft,
      builtins: { ...draft.builtins, [id]: { ...draft.builtins[id], enabled } },
    }, revision);
  }

  /** Bulk-toggle builtin enabled switches only; preserves bindings, custom categories, and requires explicit Save. */
  applyBuiltinPreset(preset: BuiltinPreset, revision = this.state.revision): void {
    const draft = this.state.draft;
    if (!draft) return;
    const builtins = { ...draft.builtins };
    for (const id of BUILTIN_IDS) {
      const enabled = preset === 'all' || CLASSIC7_SET.has(id);
      builtins[id] = { ...builtins[id], enabled };
    }
    this.edit({ ...draft, builtins }, revision);
  }

  setSectionBinding(section: RoutingSection, binding: Binding, revision = this.state.revision): void {
    const draft = this.state.draft;
    if (!draft) return;
    if (section === 'default') {
      if (binding.mode === 'default') return;
      this.edit({ ...draft, defaultTarget: binding }, revision);
      return;
    }
    if (isBuiltinId(section)) {
      this.edit({
        ...draft,
        builtins: { ...draft.builtins, [section]: { ...draft.builtins[section], binding } },
      }, revision);
      return;
    }
    const index = draft.custom.findIndex(entry => entry.id === section);
    if (index < 0) return;
    const nextCustom = [...draft.custom];
    nextCustom[index] = { ...nextCustom[index]!, binding };
    this.edit({ ...draft, custom: nextCustom }, revision);
  }

  setCategoryMode(section: Exclude<RoutingSection, 'default'>, mode: 'default' | 'target', revision = this.state.revision): void {
    const target = this.customBindings.get(section) ?? { mode: 'inherit' as const };
    this.setSectionBinding(section, mode === 'default' ? { mode: 'default' } : target, revision);
  }

  setNativeModelMode(
    section: RoutingSection,
    mode: 'inherit' | 'explicit',
    revision = this.state.revision,
    choice?: { provider: string; model: string },
  ): void {
    const previous = this.explicitTargets.get(section);
    const matches = previous?.provider === choice?.provider && previous?.model === choice?.model;
    const target: Target = mode === 'inherit'
      ? { mode: 'inherit' }
      : choice && !matches
        ? { mode: 'explicit', provider: choice.provider, model: choice.model }
        : previous ?? { mode: 'explicit', provider: '', model: '' };
    this.setSectionBinding(section, target, revision);
  }

  setSectionEffort(section: RoutingSection, provider: string, model: string, effort: string, revision = this.state.revision): void {
    const target: Target = { mode: 'explicit', provider, model, ...(effort ? { reasoningEffort: effort } : {}) };
    this.setSectionBinding(section, target, revision);
  }

  addCustomCategory(seed?: CustomCategorySeed, revision = this.state.revision): string | undefined {
    const draft = this.state.draft;
    if (!draft || draft.custom.length >= MAX_CUSTOM_CATEGORIES) return undefined;
    const taken = new Set(draft.custom.map(entry => entry.id));
    let id: string;
    if (seed?.id && CUSTOM_ID_PATTERN.test(seed.id) && seed.id.length >= 8 && seed.id.length <= 40 && !taken.has(seed.id)) {
      id = seed.id;
    } else {
      id = generateCustomCategoryId(seed?.name ?? seed?.id ?? '', taken);
    }
    const entry: CustomCategoryDraft = {
      id,
      persisted: false,
      name: seed?.name ?? '',
      purpose: seed?.purpose ?? '',
      avoid: seed?.avoid ?? '',
      enabled: true,
      proactive: seed?.proactive ?? false,
      binding: { mode: 'default' },
    };
    this.edit({ ...draft, custom: [...draft.custom, entry] }, revision);
    return id;
  }

  updateCustomCategory(
    id: string,
    patch: Partial<Pick<CustomCategoryDraft, 'id' | 'name' | 'purpose' | 'avoid' | 'enabled' | 'proactive' | 'binding'>>,
    revision = this.state.revision,
  ): void {
    const draft = this.state.draft;
    if (!draft) return;
    const index = draft.custom.findIndex(entry => entry.id === id);
    if (index < 0) return;
    const current = draft.custom[index]!;
    const nextId = current.persisted ? current.id : (patch.id ?? current.id);
    const nextEntry: CustomCategoryDraft = { ...current, ...patch, id: nextId, persisted: current.persisted };
    const nextCustom = [...draft.custom];
    nextCustom[index] = nextEntry;
    const routes = {...draft.scenarioRoutes};
    if (nextId !== id && routes[id]) { routes[nextId] = routes[id]; delete routes[id]; }
    this.edit({ ...draft, ...(draft.scenarioRoutes && {scenarioRoutes:routes}), custom: nextCustom }, revision);
  }

  removeCustomCategory(id: string, revision = this.state.revision): void {
    const draft = this.state.draft;
    if (!draft) return;
    const nextCustom = draft.custom.filter(entry => entry.id !== id);
    if (nextCustom.length === draft.custom.length) return;
    this.customBindings.delete(id);
    this.explicitTargets.delete(id);
    const routes = {...draft.scenarioRoutes};
    delete routes[id];
    this.edit({ ...draft, ...(draft.scenarioRoutes && {scenarioRoutes:routes}), custom: nextCustom }, revision);
  }

  setScenarioRule(id: string, rule: ScenarioRouteRule): void {
    const draft = this.state.draft;
    if (!draft) return;
    const routes = {...draft.scenarioRoutes};
    if (rule.primary || rule.fallback || rule.effort) routes[id] = rule;
    else delete routes[id];
    this.edit({...draft,scenarioRoutes:routes});
  }

  async fillScenarioRoutes(load: () => Promise<Record<string, ScenarioRouteRule>>, supported?: (endpoint: ScenarioRouteRule['primary']) => string[]): Promise<'filled'|'empty'|'stale'> {
    const {draft,revision} = this.state;
    if (!draft || this.state.stale || this.state.saving) return 'stale';
    const edited = new Set<string>();
    const stop = this.subscribe(() => {
      for (const {id} of SCENARIO_GROUPS) {
        if (JSON.stringify(this.state.draft?.scenarioRoutes?.[id]) !== JSON.stringify(draft.scenarioRoutes?.[id])) edited.add(id);
      }
    });
    try {
      const proposed = await load();
      const current = this.state;
      if (this.disposed || !current.draft || current.stale || current.saving || current.revision !== revision) return 'stale';
      if (!Object.values(proposed).some(row => row.primary)) return 'empty';
      const routes = {...current.draft.scenarioRoutes};
      for (const {id} of SCENARIO_GROUPS) {
        const row = proposed[id];
        if (!row?.primary || edited.has(id)) continue;
        const effort = routes[id]?.effort;
        routes[id] = {primary:row.primary, ...(row.fallback && {fallback:row.fallback}), ...(effort && (!supported || supported(row.primary).includes(effort)) && {effort})};
      }
      this.edit({...current.draft,scenarioRoutes:routes},revision);
      return 'filled';
    } finally { stop(); }
  }

  discard(): void { if (!this.disposed && !this.state.saving) this.accept(); }

  applyRecommendations(preview: RecommendationPreview, revision = this.state.revision): boolean {
    const host = this.form.getSnapshot();
    if (this.disposed || this.state.saving || !this.state.draft || host.status !== 'ready' || !host.writable) return false;
    try {
      if (revision === undefined || revision !== host.revision || revision !== this.state.revision
        || preview.baselineFingerprint !== routingConfigFingerprint(routingDraftToConfig(this.state.draft))) {
        this.publish({ ...this.state, error: { kind: 'previewChanged', detail: '' } });
        return false;
      }
      this.edit(routingConfigToDraft(preview.config, this.persistedCustomIds), revision);
      return true;
    } catch (error) {
      this.publish({ ...this.state, error: { kind: 'validation', detail: error instanceof Error ? error.message : String(error) } });
      return false;
    }
  }

  async save(options: { catalog?: ModelCatalog; catalogReady?: boolean } = {}): Promise<boolean> {
    const state = this.state;
    const host = this.form.getSnapshot();
    if (this.disposed || state.saving || !state.draft || state.revision === undefined
      || host.status !== 'ready' || !host.writable) return false;
    if (state.stale || this.baselineChanged(host)) {
      this.publish({ ...state, stale: true, error: { kind: 'refused', detail: '' } });
      return false;
    }

    const behaviorOnlyCandidate = (() => {
      if (!this.savedConfig) return false;
      try {
        const candidate = routingDraftToConfig(state.draft);
        return sameEffectiveActiveTargets(candidate, this.savedConfig);
      } catch {
        return false;
      }
    })();

    const catalogReady = options.catalogReady ?? options.catalog !== undefined;
    const policyOnly = this.savedConfig !== undefined && policyOnlyEdit(state.draft, this.savedConfig);
    const policyChange = !!this.savedConfig && changesPolicy(state.draft, this.savedConfig);
    const retryRoutes = !state.dirty ? state.error?.retryRoutes : undefined;
    if (!retryRoutes && !policyOnly && (!behaviorOnlyCandidate || catalogReady)) {
      const before = this.savedConfig;
      const sameBindings = !!before && (() => {
        try {
          const after = routingDraftToConfig(state.draft!);
          const targets = (c: RoutingConfig) => JSON.stringify([c.defaultTarget, c.builtins, c.custom.map(x => [x.id, x.binding, x.enabled])]);
          return targets(before) === targets(after);
        } catch { return false; }
      })();
      const issue = routingDraftIssue(state.draft, options.catalog, catalogReady, !!state.draft.reviewed?.useAutomaticPool || ((policyChange || !!state.draft.smart || !!state.draft.scenarioRoutes) && sameBindings));
      if (issue) {
        this.publish({ ...state, issue, error: undefined, notice: undefined });
        return false;
      }
    }

    let parsedConfig: RoutingConfig;
    try { parsedConfig = configForSave(state.draft,this.savedConfig); }
    catch (error) {
      this.publish({ ...state, error: { kind: 'validation', detail: error instanceof Error ? error.message : String(error) } });
      return false;
    }

    const required = retryRoutes ?? routingSaveGrantRoutes(state.draft, this.savedConfig, parsedConfig);
    const grant = planModelGrant(required, this.grants.getSnapshot());
    const configDirty = this.savedFingerprint === undefined || routingConfigFingerprint(parsedConfig) !== this.savedFingerprint;
    if (!configDirty && grant.kind === 'complete') return false;
    if (grant.kind === 'unavailable' || grant.kind === 'readOnly') {
      if (!retryRoutes) this.publish({ ...state, error: { kind: grant.kind === 'readOnly' ? 'grantReadOnly' : 'grantUnavailable', detail: '' }, notice: undefined });
      return false;
    }

    this.publish({ ...state, saving: true, issue: undefined, error: undefined, notice: undefined });
    try {
      // Never grant on a failed/stale routing write. Re-saving an unchanged config only repairs authorization.
      if (configDirty && !await this.form.mutate(routingConfigMutations(parsedConfig), state.revision)) {
        this.publish({
          ...state, saving: false, stale: this.form.getSnapshot().revision !== state.revision,
          error: { kind: 'refused', detail: '' }, notice: undefined,
        });
        return false;
      }
    } catch (error) {
      this.publish({
        ...state, saving: false, stale: this.form.getSnapshot().revision !== state.revision,
        error: { kind: 'transport', detail: error instanceof Error ? error.message : String(error) }, notice: undefined,
      });
      return false;
    }

    try {
      if (grant.kind === 'write') {
        // The two settings entries have separate revisions. A newer routing edit may have disabled a category.
        const live = this.form.getSnapshot();
        if (live.revision !== state.revision) {
          const active = live.value && requiredModelRoutes(routingFormConfig(live.value));
          if (!active || required.some(r => !active.some(a => a.provider === r.provider && a.model === r.model))) {
            this.accept();
            this.publish({...this.state,error:{kind:'refused',detail:''}});
            return false;
          }
        }
        const accepted = await this.grants.mutate([
          { op: 'set', path: ['enabled'], value: true },
          { op: 'set', path: ['allowedModels'], value: grant.routes },
        ], grant.revision);
        if (!accepted) throw new Error('Authorization write refused');
      }
      if (planModelGrant(required, this.grants.getSnapshot()).kind !== 'complete') throw new Error('Authorization not confirmed');
    } catch {
      this.accept(); // Config is already persisted. Retry from current Host revisions without rewriting it.
      if (this.savedFingerprint === routingConfigFingerprint(parsedConfig)) {
        this.publish({ ...this.state, error: { kind: 'grantFailed', detail: '', retryRoutes:required }, notice: undefined });
      }
      return false;
    }

    this.accept('saved');
    return true;
  }
}
