import {
  BUILTINS, BUILTIN_IDS, CLASSIC7_IDS, CUSTOM_ID_PATTERN, MAX_CUSTOM_CATEGORIES,
  generateCustomCategoryId, isBuiltinId,
} from '../core/categories.ts';
import type { BuiltinId } from '../core/categories.ts';
import {
  LOCAL_AGENT_MAX_TIMEOUT_SECONDS, LOCAL_AGENT_MIN_TIMEOUT_SECONDS, MIN_WORKTREE_AUTO_CLEAN_DAYS, MAX_WORKTREE_AUTO_CLEAN_DAYS,
  WORKTREE_CHECK_DEFAULTS, LOCAL_AGENT_IDS, automaticParticipation, createDefaultLocalAgentsConfig, effectiveLocalAgentsConfig, isValidAgentId, parseLocalAgentsConfig,
  type LocalAgentsConfig,
} from '../core/local-agents.ts';
import type { ModelCatalog, RecommendationPreview } from '../core/recommendations.ts';
import { compareCategoryIds, fingerprintNormalized } from '../core/routing-fingerprint.ts';
import {
  resolveRoutingConfig, resolveRoutingSettings, routingConfigFingerprint, routingConfigForSave,
} from '../core/routing-policy.ts';
import type {
  Binding, BuiltinOverride, CustomCategory, ParsedRoutingConfig, RoutingBehavior, RoutingConfig, Target,
} from '../core/routing-policy.ts';
import { DEFAULT_EFFORT_PROFILE, EFFORT_PRESETS, SCENARIO_GROUPS, type ScenarioRouteRule } from '../core/scenario-routing.ts';
import { requiredModelRoutes } from './model-grants.ts';
import { sameHostCapabilitiesConfig } from './shared-tools-status.ts';

export interface RoutingFormValue {
  routing?: ParsedRoutingConfig | null;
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
export interface RoutingDraft {
  scenarioRoutes?: NonNullable<RoutingConfig['scenarioRoutes']>;
  effortProfile?: NonNullable<RoutingConfig['effortProfile']>;
  smart?: NonNullable<RoutingConfig['smart']>;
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
  kind: 'validation' | 'refused' | 'transport' | 'previewChanged' | 'smartReviewerUnavailable';
  detail: string;
};
export type RoutingDirtySection = 'basics' | 'agents' | 'routing';
export interface RoutingEditorSnapshot {
  draft: RoutingDraft | undefined;
  revision: number | undefined;
  dirty: boolean;
  dirtySections: readonly RoutingDirtySection[];
  saving: boolean;
  stale: boolean;
  issue: RoutingValidationIssue | undefined;
  error: RoutingEditorError | undefined;
  notice: 'saved' | undefined;
}
export type ScenarioFillStatus = 'filled' | 'empty' | 'noEmpty' | 'incompatible' | 'stale';
export interface ScenarioFillReport {
  status: ScenarioFillStatus;
  filledIds: readonly string[];
  skippedExistingIds: readonly string[];
  skippedIncompatibleIds: readonly string[];
}
export interface ScenarioReplaceItem {
  groupId: string;
  before: ScenarioRouteRule;
  after: ScenarioRouteRule;
  effortCleared?: string;
}
export interface ScenarioReplacePreview {
  items: readonly ScenarioReplaceItem[];
}
export type ScenarioReplacePrepareResult =
  | { status: 'ready'; preview: ScenarioReplacePreview }
  | { status: 'empty' | 'unchanged' | 'stale' };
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
const SCENARIO_GROUP_IDS = new Set(SCENARIO_GROUPS.map(g => g.id));

const defaultAgents = JSON.stringify(parseLocalAgentsConfig(createDefaultLocalAgentsConfig()));

// Keep optional settings absent when a control is put back to its implicit value.
function restoreOmissions(draft: RoutingDraft, saved: RoutingConfig): void {
  const profile = draft.effortProfile;
  if (profile) {
    for (const tier of ['light', 'standard', 'heavy'] as const) {
      if (saved.effortProfile?.[tier] === undefined && profile[tier] === EFFORT_PRESETS[DEFAULT_EFFORT_PROFILE.preset][tier]) {
        delete profile[tier];
      }
    }
    if (!saved.effortProfile && profile.preset === DEFAULT_EFFORT_PROFILE.preset && Object.keys(profile).length === 1) {
      delete draft.effortProfile;
    }
  }
  const local = draft.localAgents;
  if (!local) return;
  const baseline = saved.localAgents;
  if (sameHostCapabilitiesConfig(baseline?.hostCapabilities, local.hostCapabilities)) {
    if (baseline?.hostCapabilities) local.hostCapabilities = structuredClone(baseline.hostCapabilities);
    else delete local.hostCapabilities;
  }
  for (const key of ['worktreeCheckTimeoutSeconds', 'worktreeCheckBudgetSeconds'] as const) {
    if (baseline?.[key] === undefined && local[key] === WORKTREE_CHECK_DEFAULTS[key]) delete local[key];
  }
  if (baseline?.agyPermissionReview === undefined && local.agyPermissionReview === false) delete local.agyPermissionReview;
  for (const id of LOCAL_AGENT_IDS) {
    const entry = local.agents[id];
    if (entry && baseline?.agents[id]?.autoParticipate === undefined && entry.autoParticipate === automaticParticipation(id))
      delete entry.autoParticipate;
  }
  for (const key of ['nativeWrite', 'directWrite'] as const) {
    if (baseline?.agents.opencode?.[key] === undefined && local.agents.opencode?.[key] === false)
      delete local.agents.opencode[key];
  }
  if (!baseline?.worktreeSharedDirs && !local.worktreeSharedDirs?.length) delete local.worktreeSharedDirs;
  if (!baseline) {
    try {
      if (JSON.stringify(parseLocalAgentsConfig(local)) === defaultAgents) delete draft.localAgents;
    } catch { /* Preserve incomplete inputs for validation. */ }
  }
}

// Partition parsed fields once. Invalid intermediate input still belongs to its own section.
function sectionValues({ localAgents, effortProfile, behavior, custom, ...routes }: RoutingConfig | RoutingDraft) {
  const { delegationMode, ...routingBehavior } = behavior;
  const config = effectiveLocalAgentsConfig(localAgents);
  const {
    priority, writePolicy, worktreeAutoAgentMerge, worktreeCleanupAfterMerge, worktreeSyncUncommitted,
    worktreeMergeRepairRounds, worktreeCheckTimeoutSeconds, worktreeCheckBudgetSeconds, ...agents
  } = config;
  agents.agents = { ...config.agents };
  for (const id of LOCAL_AGENT_IDS) {
    const entry = config.agents[id];
    if (!entry) continue;
    const { autoParticipate, nativeWrite, directWrite, ...executor } = entry;
    agents.agents[id] = executor;
  }
  const openCode = config.agents.opencode;
  return {
    basics: [delegationMode, effortProfile, writePolicy, !!openCode?.nativeWrite, !!openCode?.directWrite,
      worktreeAutoAgentMerge, worktreeCleanupAfterMerge,
      worktreeSyncUncommitted, worktreeMergeRepairRounds, worktreeCheckTimeoutSeconds, worktreeCheckBudgetSeconds],
    agents,
    routing: [priority, LOCAL_AGENT_IDS.map(id => automaticParticipation(id, config)),
      routingBehavior, routes, [...custom].sort(compareCategoryIds)],
  };
}

type ScenarioLoader = () => Promise<Record<string, ScenarioRouteRule>>;
type SupportedEfforts = (endpoint: ScenarioRouteRule['primary']) => readonly string[];
interface ScenarioRequest {
  edited?: Set<string>;
  current?: (() => boolean) | undefined;
  preview?: ScenarioReplacePreview;
}

function proposedRule(before: ScenarioRouteRule, row: ScenarioRouteRule, supported?: SupportedEfforts) {
  const effort = before.effort;
  const clear = effort && effort !== 'auto' && supported && !supported(row.primary).includes(effort);
  const after: ScenarioRouteRule = {
    primary: row.primary!,
    ...(row.fallback && { fallback: row.fallback }),
    ...(!clear && effort && { effort }),
  };
  return { after, ...(clear && effort ? { effortCleared: effort } : {}) };
}

function validSingleLine(value: string, limit: number): boolean {
  if (UNSAFE_TEXT.test(value)) return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && [...trimmed].length <= limit;
}

export function routingFormConfig(value: RoutingFormValue): RoutingConfig {
  return resolveRoutingSettings(value.routing).config;
}

// Compare the validated source for concurrency, including legacy-only changes and absence.
export function routingFormFingerprint(value: RoutingFormValue): string | undefined {
  return value.routing === undefined ? undefined : routingConfigFingerprint(value.routing);
}

export function routingConfigToDraft(input: unknown, persistedCustomIds?: ReadonlySet<string>): RoutingDraft {
  return draftFromConfig(resolveRoutingConfig(input), persistedCustomIds);
}

function draftFromConfig(config: RoutingConfig, persistedCustomIds?: ReadonlySet<string>): RoutingDraft {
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
  return resolveRoutingConfig({
    version: 3,
    ...(draft.scenarioRoutes && {scenarioRoutes: draft.scenarioRoutes}),
    ...(draft.effortProfile && {effortProfile: draft.effortProfile}),
    defaultTarget: draft.defaultTarget,
    behavior: draft.behavior,
    ...(draft.smart !== undefined && { smart: draft.smart }),
    ...(draft.localAgents ? { localAgents: draft.localAgents } : {}),
    builtins,
    custom,
    historyLimit: draft.historyLimit.trim() === '' ? NaN : Number(draft.historyLimit),
  });
}

export function routingRequiredGrantRoutes(draft: RoutingDraft) {
  return requiredModelRoutes(routingDraftToConfig(draft));
}

export function routingConfigMutations(input: unknown, missingRouting = false): RoutingMutation[] {
  return [{ op: 'set', path: ['routing'], value: routingConfigForSave(input, missingRouting) }];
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
  skipCatalogForSection?: (section: RoutingSection, target: Extract<Target, { mode: 'explicit' }>) => boolean,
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
    const checkCatalog = !draft.smart && anyEnabledFollowsDefault
      && !skipCatalogForSection?.('default', draft.defaultTarget);
    const issue = validateExplicitTarget('default', draft.defaultTarget, checkCatalog, catalog, catalogReady);
    if (issue) return issue;
  }

  for (const id of BUILTIN_IDS) {
    const entry = draft.builtins[id];
    if (!entry || entry.binding.mode !== 'explicit') continue;
    // Dormant bindings on disabled categories still need valid structure, but stale catalog entries never block saving or disabling.
    const checkCatalog = entry.enabled && !skipCatalogForSection?.(id, entry.binding);
    const issue = validateExplicitTarget(id, entry.binding, checkCatalog, catalog, catalogReady);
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
      const checkCatalog = entry.enabled && !skipCatalogForSection?.(section, entry.binding);
      const issue = validateExplicitTarget(section, entry.binding, checkCatalog, catalog, catalogReady);
      if (issue) return issue;
    }
  }

  if (draft.localAgents) {
    const days = draft.localAgents.worktreeAutoCleanDays;
    if (days !== undefined && (!Number.isSafeInteger(days) || days < MIN_WORKTREE_AUTO_CLEAN_DAYS || days > MAX_WORKTREE_AUTO_CLEAN_DAYS)) {
      return { section: 'default', field: 'localAgents', reason: 'worktreeDays' };
    }
    for (const key of ['worktreeAutoAgentMerge', 'worktreeCleanupAfterMerge', 'worktreeSyncUncommitted'] as const) {
      const value = draft.localAgents[key];
      if (value !== undefined && typeof value !== 'boolean') {
        return { section: 'default', field: 'localAgents', reason: 'structure', detail: key + ' must be a boolean' };
      }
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

function sameExplicitTarget(
  a: Extract<Target, { mode: 'explicit' }>,
  b: Binding | Target | undefined,
): boolean {
  return b?.mode === 'explicit'
    && a.provider.trim() === b.provider.trim()
    && a.model.trim() === b.model.trim()
    && (a.reasoningEffort?.trim() || undefined) === (b.reasoningEffort?.trim() || undefined);
}

function hasSavedActiveDefault(config: RoutingConfig): boolean {
  if (config.smart) return false;
  for (const id of BUILTIN_IDS) {
    const entry = config.builtins[id];
    if ((entry?.enabled ?? BUILTINS[id].defaultEnabled) && (entry?.binding?.mode ?? 'default') === 'default') return true;
  }
  return config.custom.some(entry => entry.enabled && entry.binding.mode === 'default');
}

function isUnchangedActiveTarget(
  section: RoutingSection,
  target: Extract<Target, { mode: 'explicit' }>,
  saved: RoutingConfig | undefined,
): boolean {
  if (!saved) return false;
  if (section === 'default') return hasSavedActiveDefault(saved) && sameExplicitTarget(target, saved.defaultTarget);
  if (isBuiltinId(section)) {
    const prev = saved.builtins[section];
    return (prev?.enabled ?? BUILTINS[section].defaultEnabled) && sameExplicitTarget(target, prev?.binding);
  }
  const prev = saved.custom.find(entry => entry.id === section);
  return !!prev?.enabled && sameExplicitTarget(target, prev.binding);
}

/** Staged, revision-bound V3 editor. Preset toggles, custom categories, previews, and saves are explicit actions. */
export class RoutingEditor {
  private state: RoutingEditorSnapshot = {
    draft: undefined, revision: undefined, dirty: false, dirtySections: [], saving: false, stale: false,
    issue: undefined, error: undefined, notice: undefined,
  };
  private listeners = new Set<() => void>();
  private readonly customBindings = new Map<string, Target>();
  private readonly explicitTargets = new Map<string, Extract<Target, { mode: 'explicit' }>>();
  private savedConfig: RoutingConfig | undefined;
  private savedFingerprint: string | undefined;
  private sourceFingerprint: string | undefined;
  private persistedCustomIds = new Set<string>();
  private stopFormSub: (() => void) | undefined;
  private readonly suspendWhenUnmounted: boolean;
  private mountCount = 0;
  private scenario: ScenarioRequest | undefined;
  private activeSave: Promise<boolean> | undefined;
  private disposed = false;
  private readonly form: RoutingForm;

  constructor(form: RoutingForm, options: { suspendWhenUnmounted?: boolean } = {}) {
    this.form = form;
    this.suspendWhenUnmounted = Boolean(options.suspendWhenUnmounted);
    this.accept();
    if (!this.suspendWhenUnmounted) {
      this.ensureFormSubscribed();
    }
  }

  private ensureFormSubscribed(): void {
    if (this.disposed || this.stopFormSub) return;
    this.stopFormSub = this.form.subscribe(() => {
      if (this.state.saving) return;
      if (!this.state.dirty) this.accept();
      else {
        const host = this.form.getSnapshot();
        const stale = this.baselineChanged(host);
        if (stale || !host.writable) this.scenario = undefined;
        this.publish({ ...this.state, stale });
      }
    });
  }

  private releaseFormSubscription(): void {
    if (this.stopFormSub) {
      this.stopFormSub();
      this.stopFormSub = undefined;
    }
  }

  /** Suspend observation between mounts without losing the in-memory draft. */
  retain(): () => void {
    if (this.disposed) return () => {};
    this.mountCount += 1;
    if (this.mountCount === 1) {
      this.ensureFormSubscribed();
      if (!this.state.saving) {
        const stale = this.baselineChanged(this.form.getSnapshot());
        if (stale && !this.state.dirty) this.accept();
        else if (stale !== this.state.stale) this.publish({ ...this.state, stale });
      }
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.mountCount = Math.max(0, this.mountCount - 1);
      if (this.suspendWhenUnmounted && this.mountCount === 0) {
        this.scenario = undefined;
        this.releaseFormSubscription();
      }
    };
  }

  readonly getSnapshot = (): RoutingEditorSnapshot => this.state;
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  dispose(): void { this.disposed = true; this.scenario = undefined; this.releaseFormSubscription(); this.listeners.clear(); }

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
    try { return routingFormFingerprint(host.value) !== this.sourceFingerprint; }
    catch { return true; }
  }

  private dirtySections(draft: RoutingDraft): RoutingDirtySection[] {
    const saved = this.savedConfig!;
    let before, after;
    try {
      const parsed = routingDraftToConfig(draft);
      if (fingerprintNormalized(parsed) === this.savedFingerprint) return [];
      before = sectionValues(saved);
      after = sectionValues(parsed);
    } catch {
      before = sectionValues(draftFromConfig(saved));
      after = sectionValues(draft);
    }
    return (Object.keys(before) as RoutingDirtySection[]).filter(key =>
      JSON.stringify(before[key]) !== JSON.stringify(after[key]));
  }

  private accept(notice?: 'saved'): void {
    this.scenario = undefined;
    const host = this.form.getSnapshot();
    try {
      const config = host.value === undefined ? undefined : routingFormConfig(host.value);
      this.sourceFingerprint = host.value && routingFormFingerprint(host.value);
      this.savedConfig = config;
      this.savedFingerprint = config && fingerprintNormalized(config);
      this.persistedCustomIds = new Set(config?.custom.map(entry => entry.id) ?? []);
      const draft = config === undefined ? undefined : draftFromConfig(config, this.persistedCustomIds);
      this.customBindings.clear();
      this.explicitTargets.clear();
      if (draft) this.remember(draft, true);
      this.publish({
        draft, revision: host.revision, dirty: false, dirtySections: [], saving: false, stale: false,
        issue: undefined, error: undefined, notice,
      });
    } catch (error) {
      this.savedConfig = undefined;
      this.savedFingerprint = undefined;
      this.sourceFingerprint = undefined;
      this.persistedCustomIds.clear();
      this.publish({
        ...this.state, draft: undefined, revision: host.revision, dirty: false, dirtySections: [], saving: false, stale: false,
        issue: undefined, error: { kind: 'validation', detail: error instanceof Error ? error.message : String(error) }, notice: undefined,
      });
    }
  }

  edit(draft: RoutingDraft, revision = this.state.revision): void {
    const host = this.form.getSnapshot();
    if (this.disposed || !this.savedConfig || this.state.saving || host.status !== 'ready' || !host.writable) return;
    const stale = host.revision !== revision || this.baselineChanged(host);
    const cloned = structuredClone(draft);
    // Editing the default itself selects a fixed route. An untouched explicit default stays dormant.
    if (cloned.defaultTarget.mode === 'explicit' && !sameExplicitTarget(cloned.defaultTarget, this.state.draft?.defaultTarget)) {
      delete cloned.smart;
    }
    if (cloned.scenarioRoutes && !Object.keys(cloned.scenarioRoutes).length) delete cloned.scenarioRoutes;
    restoreOmissions(cloned, this.savedConfig);
    if (this.scenario) this.trackScenarioEdit(this.state.draft!, cloned);
    this.remember(cloned);
    const dirtySections = this.dirtySections(cloned);
    this.publish({
      ...this.state, draft: cloned, revision, dirty: dirtySections.length > 0, dirtySections, stale,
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
      const next = { ...draft, defaultTarget: binding };
      // Re-selecting a dormant model is an explicit choice, even if its tuple is unchanged.
      if (binding.mode === 'explicit') delete next.smart;
      else if (this.savedConfig?.smart) next.smart = this.savedConfig.smart;
      this.edit(next, revision);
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

  private trackScenarioEdit(before: RoutingDraft, after: RoutingDraft): void {
    const edited = this.scenario?.edited;
    if (!edited || JSON.stringify([before.localAgents, before.effortProfile]) !== JSON.stringify([after.localAgents, after.effortProfile])) {
      this.scenario = undefined;
      return;
    }
    // A fill may finish for untouched groups. Remember edits even if later undone.
    for (const id of new Set([...Object.keys(before.scenarioRoutes ?? {}), ...Object.keys(after.scenarioRoutes ?? {})])) {
      if (JSON.stringify(before.scenarioRoutes?.[id]) === JSON.stringify(after.scenarioRoutes?.[id])) continue;
      if (!SCENARIO_GROUP_IDS.has(id)) { this.scenario = undefined; return; }
      edited.add(id);
    }
  }

  private scenarioReady(): boolean {
    const host = this.form.getSnapshot();
    return !this.disposed && (!this.suspendWhenUnmounted || this.mountCount > 0)
      && !!this.state.draft && !this.state.stale && !this.state.saving
      && host.writable && !this.baselineChanged(host);
  }

  private beginScenario(request: ScenarioRequest) {
    if (!this.scenarioReady()) return;
    const previous = this.scenario;
    this.scenario = request;
    if (previous?.preview || this.state.error?.kind === 'previewChanged') {
      this.publish({ ...this.state, error: this.state.error?.kind === 'previewChanged' ? undefined : this.state.error });
    }
    return true;
  }

  private isCurrent(request: ScenarioRequest): boolean {
    return this.scenario === request && this.scenarioReady() && request.current?.() !== false;
  }

  async fillScenarioRoutes(load: ScenarioLoader, supported?: SupportedEfforts): Promise<'filled'|'empty'|'stale'> {
    const { status } = await this.fillScenarioRoutesDetailed(load, supported);
    return status === 'filled' || status === 'stale' ? status : 'empty';
  }

  async fillScenarioRoutesDetailed(load: ScenarioLoader, supported?: SupportedEfforts, current?: () => boolean): Promise<ScenarioFillReport> {
    const edited = new Set<string>();
    const request = { edited, current };
    const proposed = this.beginScenario(request) && await load();
    const filledIds: string[] = [], skippedExistingIds: string[] = [], skippedIncompatibleIds: string[] = [];
    const report = (status: ScenarioFillStatus) => ({ status, filledIds, skippedExistingIds, skippedIncompatibleIds });
    if (!proposed || !this.isCurrent(request)) return report('stale');
    this.scenario = undefined;
    const draft = this.state.draft!;
    const routes = { ...draft.scenarioRoutes };
    for (const { id } of SCENARIO_GROUPS) {
      if (edited.has(id)) continue;
      const before = routes[id] ?? {};
      if (before.primary || before.fallback) { skippedExistingIds.push(id); continue; }
      const row = proposed[id];
      if (!row?.primary) continue;
      const { after, effortCleared } = proposedRule(before, row, supported);
      if (effortCleared) { skippedIncompatibleIds.push(id); continue; }
      routes[id] = after;
      filledIds.push(id);
    }
    if (filledIds.length) {
      this.edit({ ...draft, scenarioRoutes: routes });
      return report('filled');
    }
    if (skippedIncompatibleIds.length) return report('incompatible');
    return report(SCENARIO_GROUPS.some(({ id }) => proposed[id]?.primary) ? 'noEmpty' : 'empty');
  }

  async prepareScenarioReplace(load: ScenarioLoader, supported?: SupportedEfforts, current?: () => boolean): Promise<ScenarioReplacePrepareResult> {
    const request: ScenarioRequest = { current };
    const proposed = this.beginScenario(request) && await load();
    if (!proposed || !this.isCurrent(request)) return { status: 'stale' };
    const items: ScenarioReplaceItem[] = [];
    let found = false;
    for (const { id } of SCENARIO_GROUPS) {
      const row = proposed[id];
      if (!row?.primary) continue;
      found = true;
      const before = this.state.draft!.scenarioRoutes?.[id] ?? {};
      const change = proposedRule(before, row, supported);
      if (JSON.stringify([before.primary, before.fallback]) !== JSON.stringify([change.after.primary, change.after.fallback]) || change.effortCleared) {
        items.push(structuredClone({ groupId: id, before, ...change }));
      }
    }
    if (!items.length) return { status: found ? 'unchanged' : 'empty' };
    request.preview = { items };
    return { status: 'ready', preview: request.preview };
  }

  isScenarioReplacePreviewValid(preview: ScenarioReplacePreview): boolean {
    return this.scenario?.preview === preview && this.isCurrent(this.scenario);
  }

  cancelScenarioReplace(preview: ScenarioReplacePreview): void {
    if (this.scenario?.preview === preview) this.scenario = undefined;
  }

  applyScenarioReplace(preview: ScenarioReplacePreview): boolean {
    if (!this.isScenarioReplacePreviewValid(preview)) {
      this.publish({ ...this.state, error: { kind: 'previewChanged', detail: '' } });
      return false;
    }
    const draft = this.state.draft!;
    const routes = { ...draft.scenarioRoutes };
    for (const item of preview.items) {
      if (SCENARIO_GROUP_IDS.has(item.groupId)) routes[item.groupId] = item.after;
    }
    this.edit({ ...draft, scenarioRoutes: routes });
    return true;
  }

  discard(): void { if (!this.disposed && !this.state.saving) this.accept(); }

  applyRecommendations(preview: RecommendationPreview, revision = this.state.revision): boolean {
    const host = this.form.getSnapshot();
    if (this.disposed || this.state.saving || !this.state.draft || host.status !== 'ready' || !host.writable) return false;
    try {
      if (revision === undefined || revision !== host.revision || revision !== this.state.revision
        || preview.baselineFingerprint !== fingerprintNormalized(routingDraftToConfig(this.state.draft))) {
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
    if (this.disposed) return false;
    if (this.activeSave) return this.activeSave;
    const state = this.state;
    const host = this.form.getSnapshot();
    if (state.saving || !state.draft || state.revision === undefined
      || host.status !== 'ready' || !host.writable) return false;
    if (state.stale || this.baselineChanged(host)) {
      this.publish({ ...state, stale: true, error: { kind: 'refused', detail: '' } });
      return false;
    }

    const catalogReady = options.catalogReady ?? options.catalog !== undefined;
    const issue = routingDraftIssue(
      state.draft,
      options.catalog,
      catalogReady,
      (section, target) => isUnchangedActiveTarget(section, target, this.savedConfig),
    );
    if (issue) {
      this.publish({ ...state, issue, error: undefined, notice: undefined });
      return false;
    }

    let parsedConfig: RoutingConfig;
    try { parsedConfig = routingDraftToConfig(state.draft); }
    catch (error) {
      this.publish({ ...state, error: { kind: 'validation', detail: error instanceof Error ? error.message : String(error) } });
      return false;
    }

    const configDirty = fingerprintNormalized(parsedConfig) !== this.savedFingerprint;
    if (!configDirty) return false;

    this.scenario = undefined;
    this.publish({ ...state, saving: true, issue: undefined, error: undefined, notice: undefined });
    const run = (async () => {
      try {
        if (!await this.form.mutate(routingConfigMutations(parsedConfig, host.value?.routing === undefined), state.revision)) {
          this.publish({
            ...state, saving: false, stale: this.baselineChanged(this.form.getSnapshot()),
            error: { kind: 'refused', detail: '' }, notice: undefined,
          });
          return false;
        }
      } catch (error) {
        this.publish({
          ...state, saving: false, stale: this.baselineChanged(this.form.getSnapshot()),
          error: { kind: 'transport', detail: error instanceof Error ? error.message : String(error) }, notice: undefined,
        });
        return false;
      }
      if (this.disposed) return false;
      this.accept('saved');
      return true;
    })().finally(() => {
      if (this.activeSave === run) this.activeSave = undefined;
    });
    this.activeSave = run;
    return run;
  }
}
