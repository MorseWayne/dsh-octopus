import { HOST_TOOL_NAME_RE } from './host-tool-policy.ts';
import { SCENARIO_GROUPS, scenarioRule, type ScenarioRouteRule, type EffortProfile, type RouteEndpoint } from './scenario-routing.ts';
import { BUILTINS, BUILTIN_IDS, CUSTOM_ID_PATTERN, MAX_CUSTOM_CATEGORIES, isBuiltinId } from './categories.ts';
import type { BuiltinId } from './categories.ts';
import { parseLocalAgentsConfig, type LocalAgentsConfig } from './local-agents.ts';
import { fingerprintNormalized } from './routing-fingerprint.ts';
import type { ReviewedPolicy } from './reviewed-routing.ts';
import { parseRoleProfiles, type RoleProfile } from './role-profiles.ts';
export * from './scenario-routing.ts';
export * from './role-profiles.ts';

export const DELEGATION_MODES = Object.freeze(['passive', 'specialist-first', 'orchestrator'] as const);
export type DelegationMode = typeof DELEGATION_MODES[number];
export function isDelegationMode(value: unknown): value is DelegationMode {
  return DELEGATION_MODES.some(mode => mode === value);
}

export type Target =
  | { mode: 'inherit' }
  | { mode: 'explicit'; provider: string; model: string; reasoningEffort?: string };
export type FrozenTarget = Readonly<Target>;
export type Binding = { mode: 'default' } | Target;
export interface BuiltinOverride { enabled?: boolean; binding?: Binding }
export interface CustomCategory {
  id: string;
  name: string;
  purpose: string;
  avoid?: string;
  enabled: boolean;
  proactive: boolean;
  binding: Binding;
}
export interface RoutingBehavior {
  guidance: boolean;
  delegationMode: DelegationMode;
  strict: boolean;
  /** Keep the new-install prompt for an inherited default, independently of managed routing. */
  smartGuidance?: boolean;
}
export const MAX_CANDIDATE_POOL_SIZE = 128;
export interface CandidatePoolEntry { provider: string; model: string; effort?: string }
/** A saved selection narrows the evidence pool; it never supplies a card or an authorization. */
export function candidateSelected(pool: readonly CandidatePoolEntry[] | undefined, candidate: CandidatePoolEntry): boolean {
  return pool === undefined || pool.some(row => row.provider === candidate.provider && row.model === candidate.model
    && (row.effort === undefined || row.effort === candidate.effort));
}
export interface SmartPolicy { mode: 'best-effort' }
export interface ToolExposureConfig {
  mode: 'adaptive' | 'native';
  /** Existing overrides without scope are native-only until the user opts in. */
  scope?: 'coordinators';
  overrides?: Record<string, 'direct' | 'deferred'>;
}
export interface RoutingConfig {
  version: 3;
  /** Missing in older profiles. Presentation only, outside the dispatch policy digest. */
  toolExposure?: ToolExposureConfig;
  scenarioRoutes?: Record<string, ScenarioRouteRule>;
  /** Optional role semantics layered onto scenario routing. */
  profiles?: Record<string, RoleProfile>;
  effortProfile?: EffortProfile;
  /** Automatic selection for categories following the default. */
  smart?: SmartPolicy;
  /** Optional local CLI agent routing settings (Codex / AGY). Omitted keeps default auto-detect behavior. */
  localAgents?: LocalAgentsConfig;
  defaultTarget: Target;
  behavior: RoutingBehavior;
  builtins: Partial<Record<BuiltinId, BuiltinOverride>>;
  custom: CustomCategory[];
  historyLimit: number;
}

/** Retain validated legacy fields only at the V3 input and source fingerprint boundary. */
export interface ParsedRoutingConfig extends RoutingConfig {
  reviewed?: ReviewedPolicy;
  smart?: SmartPolicy & { reviewer?: ReviewedPolicy['reviewer'] };
  preference?: ReviewedPolicy['priority'];
  candidatePool?: CandidatePoolEntry[];
}

const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const UNSAFE_TEXT = /[\p{Cc}\u2028\u2029\u200E\u200F\u202A-\u202E\u2066-\u2069]/u;
function fail(path: string, message: string): never { throw new TypeError(`${path}: ${message}`); }
function ownValue(value: object, key: PropertyKey, path: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor || !Object.hasOwn(descriptor, 'value')) fail(path, 'must be an own data property');
  return descriptor.value;
}
function record(value: unknown, path: string, fields?: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(path, 'must be a plain object');
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== null && prototype !== Object.prototype) fail(path, 'must be a plain object');
  const result: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string') fail(path, 'symbol fields are not allowed');
    if (UNSAFE_KEYS.has(key)) fail(path, `unsafe key ${JSON.stringify(key)}`);
    const field = `${path}[${JSON.stringify(key)}]`;
    if (fields && !fields.includes(key)) fail(field, 'unknown field');
    result[key] = ownValue(value, key, field);
  }
  return result;
}
function onlyFields(value: Record<string, unknown>, fields: readonly string[], path: string): void {
  for (const key of Object.keys(value)) if (!fields.includes(key)) fail(`${path}.${key}`, 'unknown field');
}
function list(value: unknown, path: string, limit: number): unknown[] {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) fail(path, 'must be a plain array');
  const length = ownValue(value, 'length', `${path}.length`);
  if (typeof length !== 'number' || length > limit) fail(path, `must contain at most ${limit} rows`);
  if (Reflect.ownKeys(value).length !== length + 1) fail(path, 'sparse arrays and extra array fields are not allowed');
  return Array.from({ length }, (_, index) => ownValue(value, String(index), `${path}[${index}]`));
}
function text(value: unknown, limit: number, path: string): string {
  if (typeof value !== 'string' || UNSAFE_TEXT.test(value)) fail(path, 'must be single-line text with no control characters');
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > limit * 2 || [...trimmed].length > limit) {
    fail(path, `must have 1–${limit} Unicode code points`);
  }
  return trimmed;
}
function exactId(value: unknown, limit: number, path: string): string {
  const exact = text(value, limit, path);
  if (exact !== value || exact.includes('*')) fail(path, 'expected an exact identifier without outer whitespace or wildcards');
  return exact;
}
export function isCandidateEffort(value: unknown): value is string {
  // Adapter-advertised efforts must be safe to send in the bounded review envelope and
  // persist as an exact child target, even when the saved row did not specify an effort.
  if (typeof value !== 'string' || value.length > 96) return false;
  try { exactId(value, 48, 'candidate.effort'); return true; } catch { return false; }
}
/** Unlike the strict legacy wrapper, managed routes may carry opaque catalog IDs (e.g. @/+). */
export function parseSmartRequestedTarget(value: unknown): { provider: string; model: string; reasoningEffort: string } {
  const path = 'requestedTarget';
  const row = record(value, path, ['provider','model','reasoningEffort']);
  return {provider:exactId(row.provider,128,`${path}.provider`), model:exactId(row.model,128,`${path}.model`),
    reasoningEffort:exactId(row.reasoningEffort,48,`${path}.reasoningEffort`)};
}
/** Canonical set order makes a display reorder a no-op for saves and in-flight dispatch. */
export function parseCandidatePool(value: unknown): CandidatePoolEntry[] {
  const path = 'routing.candidatePool';
  const rows = new Map<string, CandidatePoolEntry>();
  for (const [index, item] of list(value, path, MAX_CANDIDATE_POOL_SIZE).entries()) {
    const at = `${path}[${index}]`;
    const row = record(item, at, ['provider', 'model', 'effort']);
    const entry = { provider: exactId(row.provider, 128, `${at}.provider`), model: exactId(row.model, 128, `${at}.model`),
      ...(Object.hasOwn(row, 'effort') ? { effort: exactId(row.effort, 48, `${at}.effort`) } : {}) };
    const key = JSON.stringify([entry.provider, entry.model, entry.effort]);
    if (rows.has(key)) fail(at, 'duplicate candidate selection');
    rows.set(key, entry);
  }
  return [...rows.keys()].sort().map(key => rows.get(key)!);
}

function boolean(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') fail(path, 'must be a boolean');
  return value;
}
function route(input: unknown, path: string, allowDefault: boolean): Binding {
  const entry = record(input, path);
  if (entry.mode === 'default' && allowDefault) {
    onlyFields(entry, ['mode'], path);
    return { mode: 'default' };
  }
  if (entry.mode === 'inherit') {
    onlyFields(entry, ['mode'], path);
    return { mode: 'inherit' };
  }
  if (entry.mode !== 'explicit') fail(`${path}.mode`, allowDefault ? 'expected default, inherit, or explicit' : 'expected inherit or explicit');
  onlyFields(entry, ['mode', 'provider', 'model', 'reasoningEffort'], path);
  return {
    mode: 'explicit', provider: text(entry.provider, 128, `${path}.provider`), model: text(entry.model, 128, `${path}.model`),
    ...(entry.reasoningEffort === undefined ? {} : { reasoningEffort: text(entry.reasoningEffort, 48, `${path}.reasoningEffort`) }),
  };
}
function target(input: unknown, path: string): Target {
  return route(input, path, false) as Target;
}
export function parseTarget(input: unknown): Target { return target(input, 'target'); }
export function parseBinding(input: unknown): Binding { return route(input, 'binding', true); }

function parseEndpoint(input: unknown, path: string): RouteEndpoint {
  const row = record(input, path);
  const modelPath = path + '.model';
  if (row.channel === 'dsh') {
    onlyFields(row, ['channel', 'provider', 'model'], path);
    return { channel: 'dsh', provider: exactId(row.provider, 128, path), model: exactId(row.model, 128, modelPath) };
  }
  if (row.channel !== 'local') fail(path, 'invalid channel');
  onlyFields(row, ['channel', 'agent', 'model', 'accountId'], path);
  const agent = exactId(row.agent, 64, path);
  const model = exactId(row.model, 200, modelPath);
  return { channel: 'local', agent, model,
    ...(row.accountId === undefined ? {} : {accountId: exactId(row.accountId, 128, path)}) };
}

function baseConfig(builtins: RoutingConfig['builtins']): RoutingConfig {
  return {
    version: 3, defaultTarget: { mode: 'inherit' },
    behavior: { guidance: true, delegationMode: 'passive', strict: false },
    builtins, custom: [], historyLimit: 100,
  };
}

export function createDefaultRoutingConfig(): RoutingConfig {
  return baseConfig({ scout: { enabled: true } });
}

/** Defaults fill omitted top-level values only; present invalid data is never reset. */
export function parseRoutingConfig(input: unknown): ParsedRoutingConfig {
  const source = record(input, 'routing', ['version', 'defaultTarget', 'behavior', 'builtins', 'custom', 'historyLimit', 'reviewed', 'preference', 'candidatePool', 'smart', 'localAgents', 'scenarioRoutes', 'effortProfile', 'toolExposure', 'profiles']);
  if (source.version !== 3) fail('routing.version', 'must be 3');
  const result: ParsedRoutingConfig = baseConfig({});
  if (source.toolExposure !== undefined) {
    const { mode, scope, overrides } = record(source.toolExposure, 'routing.toolExposure', ['mode', 'scope', 'overrides']);
    if (scope !== undefined && scope !== 'coordinators') fail('routing.toolExposure.scope', 'expected coordinators');
    if (mode !== 'adaptive' && mode !== 'native') fail('routing.toolExposure.mode', 'expected adaptive or native');
    result.toolExposure = { mode, ...(scope && { scope }) };
    if (overrides !== undefined) {
      const path = 'routing.toolExposure.overrides';
      const input = record(overrides, path);
      const entries: NonNullable<ToolExposureConfig['overrides']> = {};
      for (const name of Object.keys(input).sort()) {
        const value = input[name];
        if (!HOST_TOOL_NAME_RE.test(name) || (value !== 'direct' && value !== 'deferred'))
          fail(path, 'expected exact tool names mapped to direct or deferred');
        entries[name] = value;
      }
      if (Object.keys(entries).length) result.toolExposure.overrides = entries;
    }
  }
  const parsePriority = (v: unknown, path: string): ReviewedPolicy['priority'] =>
    v === 'balanced' || v === 'quality' || v === 'cost' || v === 'speed' ? v : fail(path, 'invalid priority');
  if (source.candidatePool !== undefined) result.candidatePool = parseCandidatePool(source.candidatePool);
  if (Object.hasOwn(source, 'localAgents') && source.localAgents !== undefined) result.localAgents = parseLocalAgentsConfig(source.localAgents);
  if (Object.hasOwn(source, 'preference')) result.preference = parsePriority(source.preference, 'routing.preference');
  if (Object.hasOwn(source, 'smart')) {
    const smart = record(source.smart, 'routing.smart', ['mode', 'reviewer']);
    if (smart.mode !== 'best-effort') fail('routing.smart.mode', 'expected best-effort');
    result.smart = { mode: 'best-effort' };
    // Keep old serialized data stable for V3 fingerprints. Runtime selection ignores it.
    if (Object.hasOwn(smart, 'reviewer')) {
      const path = 'routing.smart.reviewer';
      const r = record(smart.reviewer, path, ['provider', 'model', 'allowScenarioData']);
      if (r.allowScenarioData !== true) fail(path, 'explicit reviewer data authorization is required');
      result.smart.reviewer = { provider: exactId(r.provider, 128, `${path}.provider`), model: exactId(r.model, 128, `${path}.model`), allowScenarioData: true };
    }
  }
  if (Object.hasOwn(source, 'reviewed')) {
    const reviewed = record(source.reviewed, 'routing.reviewed');
    const reviewer = record(reviewed.reviewer, 'routing.reviewed.reviewer');
    onlyFields(reviewed,['mode','reviewer','priority','maxEstimatedSeconds','maxEstimatedUsd','minTaskBenchmarkPct','useAutomaticPool'],'routing.reviewed');
    onlyFields(reviewer,['provider','model','allowScenarioData'],'routing.reviewed.reviewer');
    const priority = parsePriority(reviewed.priority, 'routing.reviewed.priority');
    if (reviewed.mode!=='required' || reviewer.allowScenarioData!==true) fail('routing.reviewed','required mode and explicit reviewer data authorization are required');
    const routeId = (v:unknown) => typeof v==='string' && /^[A-Za-z0-9][A-Za-z0-9./:_-]{0,127}$/.test(v) ? v : fail('routing.reviewed.reviewer','expected an exact provider/model id');
    const policy:ReviewedPolicy={mode:'required',priority,reviewer:{provider:routeId(reviewer.provider),model:routeId(reviewer.model),allowScenarioData:true}};
    if (Object.hasOwn(reviewed, 'useAutomaticPool')) {
      if (reviewed.useAutomaticPool !== true) fail('routing.reviewed.useAutomaticPool','must be true or omitted');
      policy.useAutomaticPool = true;
    }
    for(const key of ['maxEstimatedUsd','maxEstimatedSeconds','minTaskBenchmarkPct'] as const) if(Object.hasOwn(reviewed,key)) {
      const value=reviewed[key];
      if(typeof value!=='number' || !Number.isFinite(value) || value<0 || key==='maxEstimatedSeconds' && value===0 || key==='minTaskBenchmarkPct' && value>100) fail(`routing.reviewed.${key}`,'invalid numeric bound');
      policy[key]=value;
    }
    result.reviewed=policy;
  }
  if (Object.hasOwn(source, 'defaultTarget')) result.defaultTarget = target(source.defaultTarget, 'routing.defaultTarget');
  if (Object.hasOwn(source, 'behavior')) {
    const path = 'routing.behavior';
    const entry = record(source.behavior, path, ['guidance', 'delegationMode', 'strict', 'smartGuidance']);
    if (!isDelegationMode(entry.delegationMode)) fail(`${path}.delegationMode`, `expected ${DELEGATION_MODES.join(', ')}`);
    result.behavior = { guidance: boolean(entry.guidance, `${path}.guidance`), delegationMode: entry.delegationMode, strict: boolean(entry.strict, `${path}.strict`) };
    if (Object.hasOwn(entry, 'smartGuidance')) {
      result.behavior.smartGuidance = boolean(entry.smartGuidance, `${path}.smartGuidance`);
    }
  }
  if (Object.hasOwn(source, 'builtins')) {
    const map = record(source.builtins, 'routing.builtins');
    for (const key of Object.keys(map)) if (!isBuiltinId(key)) fail(`routing.builtins[${JSON.stringify(key)}]`, 'unknown builtin ID');
    for (const id of BUILTIN_IDS) {
      if (!Object.hasOwn(map, id)) continue;
      const path = `routing.builtins[${JSON.stringify(id)}]`;
      const entry = record(map[id], path, ['enabled', 'binding']);
      const override: BuiltinOverride = {};
      if (Object.hasOwn(entry, 'enabled')) {
        const enabled = boolean(entry.enabled, `${path}.enabled`);
        if (enabled !== BUILTINS[id].defaultEnabled) override.enabled = enabled;
      }
      if (Object.hasOwn(entry, 'binding')) {
        const binding = route(entry.binding, `${path}.binding`, true);
        if (binding.mode !== 'default') override.binding = binding;
      }
      if (Object.keys(override).length !== 0) result.builtins[id] = override;
    }
  }
  if (Object.hasOwn(source, 'custom')) {
    const ids = new Set<string>();
    result.custom = list(source.custom, 'routing.custom', MAX_CUSTOM_CATEGORIES).map((input, index): CustomCategory => {
      const path = `routing.custom[${index}]`;
      const entry = record(input, path, ['id', 'name', 'purpose', 'avoid', 'enabled', 'proactive', 'binding']);
      if (typeof entry.id !== 'string' || entry.id.length < 8 || entry.id.length > 40
        || !CUSTOM_ID_PATTERN.test(entry.id) || /[^a-z0-9-]/.test(entry.id)) fail(`${path}.id`, 'invalid custom category ID');
      if (ids.has(entry.id)) fail(`${path}.id`, 'duplicate custom category ID');
      ids.add(entry.id);
      return {
        id: entry.id,
        name: text(entry.name, 40, `${path}.name`), purpose: text(entry.purpose, 120, `${path}.purpose`),
        ...(Object.hasOwn(entry, 'avoid') ? { avoid: text(entry.avoid, 80, `${path}.avoid`) } : {}),
        enabled: boolean(entry.enabled, `${path}.enabled`), proactive: boolean(entry.proactive, `${path}.proactive`),
        binding: route(entry.binding, `${path}.binding`, true),
      };
    });
  }
  if (source.profiles !== undefined) result.profiles = parseRoleProfiles(source.profiles);
  if (source.scenarioRoutes !== undefined) {
    const routes = record(source.scenarioRoutes, 'routing.scenarioRoutes');
    const normalized: Record<string, ScenarioRouteRule> = {};
    for (const key of Object.keys(routes).sort()) {
      const path = 'routing.scenarioRoutes.' + key;
      if (!(key === '*' || isBuiltinId(key) || SCENARIO_GROUPS.some(g => g.id === key) || result.custom.some(c => c.id === key))) fail(path, 'unknown scenario');
      const rule = record(routes[key], path, ['primary', 'fallback', 'effort', 'profile', 'needsLocalTarget']);
      if (Object.hasOwn(rule, 'needsLocalTarget') && rule.needsLocalTarget !== true)
        fail(path, 'needsLocalTarget must be true or omitted');
      const parsed: ScenarioRouteRule = {
        ...(rule.needsLocalTarget === true && { needsLocalTarget: true }),
        ...(rule.primary === undefined ? {} : {primary: parseEndpoint(rule.primary, path + '.primary')}),
        ...(rule.fallback === undefined ? {} : {fallback: parseEndpoint(rule.fallback, path + '.fallback')}),
        ...(rule.effort === undefined ? {} : {effort: exactId(rule.effort, 48, path + '.effort')}),
        ...(rule.profile === undefined ? {} : { profile: exactId(rule.profile, 64, path + '.profile') }),
      };
      if (parsed.profile && !result.profiles?.[parsed.profile]) fail(path + '.profile', 'unknown profile');
      if (parsed.needsLocalTarget && (parsed.fallback || parsed.primary?.channel === 'dsh'))
        fail(path, 'a paused route may only retain one local suggestion');
      if (parsed.primary || parsed.fallback || parsed.effort || parsed.profile || parsed.needsLocalTarget) normalized[key] = parsed;
    }
    if (Object.keys(normalized).length) result.scenarioRoutes = normalized;
  }
  if (source.effortProfile !== undefined) {
    const path = 'routing.effortProfile';
    const row = record(source.effortProfile, path, ['preset', 'light', 'standard', 'heavy']);
    if (row.preset !== 'balanced' && row.preset !== 'fast' && row.preset !== 'custom') fail(path, 'unknown preset');
    result.effortProfile = { preset: row.preset };
    for (const tier of ['light', 'standard', 'heavy'] as const) {
      if (row[tier] !== undefined) result.effortProfile[tier] = exactId(row[tier], 48, path + '.' + tier);
    }
  }
  if (Object.hasOwn(source, 'historyLimit')) {
    const limit = source.historyLimit;
    if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
      fail('routing.historyLimit', 'must be a safe integer from 1 to 1000');
    }
    result.historyLimit = limit;
  }
  return result;
}

export function usesAutomaticDefault({ smart, reviewed, defaultTarget }: Pick<ParsedRoutingConfig, 'smart' | 'reviewed' | 'defaultTarget'>): boolean {
  return !!smart || reviewed?.useAutomaticPool === true || (!!reviewed && defaultTarget.mode === 'inherit');
}

/**
 * Read legacy V3 without writing the host form. Preserve route precedence: simply deleting
 * a native-only row could silently route its tasks to a wildcard or a billable executor.
 */
export function resolveRoutingConfig(input: unknown): RoutingConfig {
  const parsed = parseRoutingConfig(input);
  const { reviewed, smart, preference, candidatePool, ...config } = parsed;
  const routes = config.scenarioRoutes ?? {};
  for (const [id, rule] of Object.entries(routes)) {
    if (rule.primary?.channel !== 'dsh' && rule.fallback?.channel !== 'dsh') continue;
    const local = [rule.primary, rule.fallback].find(endpoint => endpoint?.channel === 'local');
    routes[id] = {
      ...(local && { primary: local }),
      // A former OpenCode fallback can now use a paid ACP provider. Keep it
      // visible for confirmation instead of silently making it the primary.
      ...((!local || rule.primary?.channel === 'dsh' && local.agent === 'opencode') && { needsLocalTarget: true }),
      ...(rule.effort && { effort: rule.effort }),
      ...(rule.profile && { profile: rule.profile }),
    };
  }

  function retireBinding(id: string) {
    const higher = scenarioRule(routes, id);
    if (!higher?.primary && !higher?.fallback && !higher?.needsLocalTarget)
      routes[id] = { ...routes[id], needsLocalTarget: true };
  }
  // A saved category override (including explicit inherit) formerly chose a native child.
  for (const id of BUILTIN_IDS) {
    const row = config.builtins[id];
    if (!row?.binding) continue;
    retireBinding(id);
    delete row.binding;
    if (row.enabled === undefined) delete config.builtins[id];
  }
  for (const row of config.custom) {
    if (row.binding.mode !== 'default') retireBinding(row.id);
    row.binding = { mode: 'default' };
  }
  if (config.defaultTarget.mode === 'explicit' && !usesAutomaticDefault(parsed)) retireBinding('*');
  if (Object.keys(routes).length) config.scenarioRoutes = routes;
  config.defaultTarget = { mode: 'inherit' };
  config.behavior = { guidance: config.behavior.guidance, delegationMode: config.behavior.delegationMode, strict: false };
  return config;
}

export function resolveRoutingSettings(raw: unknown) {
  return { config: raw === undefined ? createDefaultRoutingConfig() : resolveRoutingConfig(raw) };
}

export function routingConfigForSave(input: unknown): RoutingConfig {
  return resolveRoutingConfig(input);
}

export function routingConfigFingerprint(input: unknown): string {
  return fingerprintNormalized(parseRoutingConfig(input));
}
