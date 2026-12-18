import { allowedOpenCodeModel, isOpenCodeModelId, isOpenCodeModelRef, openCodeMessage, openCodeModelAvailable, openCodeReady,
  openCodePairMatches, openCodeSupportsMcp, type OpenCodeCode, type ServiceDiagnosticReason, type OpenCodeDeclarations,
  type OpenCodeDeclaredCapabilities, type OpenCodePrice } from './opencode.ts';
import { nativeLoginModel } from './opencode-login.ts';
import { benchmarkOrder, basisCopy, type SelectionBasis, type Measurement, type BenchmarkCoverage } from './combination-benchmarks.ts';
import { agyDispatchGuidance, unavailableOperations } from './local-task-capabilities.ts';
import { BUILTIN_AGENT_MANIFESTS, builtinManifest, executorRefusal, openCodeNativeManifest, openCodeReadOperations, manifestRefusal, inferModelQuotaGroup, isValidAgentId, type DelegatedApprovalPolicy, type AgentAccountStatus, type AgentCapabilityManifest, type AgentQuotaHealth, type RouteDecisionExplanation, type TaskConstraints } from './agent-adapter.ts';
import { atlasForRoute } from './capability-atlas.ts';
import { BUILTIN_IDS, CUSTOM_ID_PATTERN, isBuiltinId } from './categories.ts';
import { PreparationRefused } from './dispatch-receipt.ts';
import { isNativeControlTool, HOST_TOOL_NAME_RE, MAX_ALLOWED_HOST_TOOLS, type LocalAgentHostCapabilitiesConfig } from './host-tool-policy.ts';
import type { Scenario, RankingPolicy } from './reviewed-routing.ts';
import {
  IncompatibleEffortProfile, endpointRank, resolveScenarioEffort, selectedModelEffort, scenarioRule, SCENARIO_GROUPS,
  type Difficulty, type EffortProfile, type RouteEndpoint, type ScenarioRouteRule
} from './scenario-routing.ts';
import { genericAcpConfigFingerprint, parseGenericAcpAgents, type GenericAcpAgentConfig } from './generic-acp.ts';
export * from './agent-adapter.ts';
export * from './generic-acp.ts';

export * from './host-tool-policy.ts';

export const LOCAL_AGENT_IDS = Object.freeze(['codex', 'agy', 'opencode'] as const);
export type LocalAgentId = string;
export type BuiltinLocalAgentId = typeof LOCAL_AGENT_IDS[number];

export const LOCAL_AGENT_WRITE_POLICIES = Object.freeze(['read-only', 'worktree', 'workspace-write'] as const);
export type LocalAgentWritePolicy = typeof LOCAL_AGENT_WRITE_POLICIES[number];
const DEFAULT_WRITE_POLICY = 'worktree';
export const DEFAULT_LOCAL_EXECUTION = Object.freeze({ maxConcurrentPerSession: 10, wakeOnResult: true });

/** These categories need an explicit request for either kind of write. */
export const LOCAL_AGENT_READ_ONLY_CATEGORIES = Object.freeze(['code-review', 'scout'] as const);

export interface LocalAgentStatusSnapshot {
  agents: LocalAgentStatus[];
  checkedAt?: number;
  expiresAt?: number;
  partial?: boolean;
  refreshing?: boolean;
  fresh?: boolean;
}

export const LOCAL_AGENT_STATUS_PATH = 'api/octopus/status';
export const LOCAL_AGENT_STATUS_TTL_MS = 5 * 60_000;
export const LOCAL_AGENT_DEFAULT_TIMEOUT_SECONDS = 600;
export const LOCAL_AGENT_MIN_TIMEOUT_SECONDS = 30;
export const LOCAL_AGENT_MAX_TIMEOUT_SECONDS = 3600;
export const MAX_LOCAL_AGENT_EXCEPTIONS = 64;
export const MAX_WORKTREE_SHARED_DIRS = 32;
export const MAX_WORKTREE_SETUP_COMMAND_CHARS = 1024;
export const DEFAULT_WORKTREE_AUTO_CLEAN_DAYS = 7;
export const MIN_WORKTREE_AUTO_CLEAN_DAYS = 0;
export const MAX_WORKTREE_AUTO_CLEAN_DAYS = 365;
// Accept these retired V3 keys on input, but never include them in normalized settings.
export const RETIRED_MERGE_KEYS = ['worktreeAutoAgentMerge', 'worktreeCleanupAfterMerge',
  'worktreeCheckTimeoutSeconds', 'worktreeCheckBudgetSeconds', 'worktreeMergeRepairRounds'] as const;
const WORKTREE_DEFAULTS = Object.freeze({
  worktreeAutoCleanDays: DEFAULT_WORKTREE_AUTO_CLEAN_DAYS,
  worktreeSyncUncommitted: false,
});

export const LOCAL_AGENT_LABELS: Readonly<Record<LocalAgentId, string>> = Object.freeze({
  codex: BUILTIN_AGENT_MANIFESTS.codex.label,
  agy: BUILTIN_AGENT_MANIFESTS.agy.label,
  opencode: BUILTIN_AGENT_MANIFESTS.opencode.label,
});

/** Maps each local CLI agent to the closest canonical channel provider in capability-atlas / model-evidence. */
export const LOCAL_AGENT_ATLAS_PROVIDER: Readonly<Record<LocalAgentId, string>> = Object.freeze({
  codex: BUILTIN_AGENT_MANIFESTS.codex.atlasProvider,
  agy: BUILTIN_AGENT_MANIFESTS.agy.atlasProvider,
  opencode: BUILTIN_AGENT_MANIFESTS.opencode.atlasProvider,
});

export interface LocalAgentEntryConfig {
  enabled: boolean;
  /** Built-in automatic routing preference. Only OpenCode defaults to off. */
  autoParticipate?: boolean;
  fastMode?: boolean;
  /** Optional explicit executable path; omitted means auto-detect. */
  command?: string;
}

export function openCodeWriteAllowed(config: LocalAgentsConfig, boundary: LocalAgentWritePolicy) {
  return boundary !== 'read-only' && config.writePolicy === boundary;
}

export interface LocalAgentException {
  agent: LocalAgentId;
  /** '*' applies to all tasks for that agent; otherwise an active category ID. */
  scope: string;
  /** Canonical model ID advertised by the local agent (e.g. gpt-6.2-astra, gemini-4-neon). */
  model: string;
  /** Optional reasoning effort level (e.g. low, medium, high, xhigh, max). */
  effort?: string;
}

export type NativeStorage = 'shared' | 'isolated';
export type NativeCleanup = 'none' | 'archive' | 'delete';
export const DEFAULT_NATIVE_STORAGE: NativeStorage = 'isolated';

export function sessionStorageFor(config: LocalAgentsConfig, agent: string, accountId?: string): NativeStorage {
  if (agent === 'codex' && !accountId) return config.codexSessionStorage ?? DEFAULT_NATIVE_STORAGE;
  if (agent === 'opencode') return config.opencodeSessionStorage ?? DEFAULT_NATIVE_STORAGE;
  // Named Codex accounts always use their own private home, independent of the CLI setting.
  return 'shared';
}

export function inheritHostConfigFor(
  config: LocalAgentsConfig | undefined,
  agent: 'codex' | 'agy' | 'opencode',
): boolean {
  if (agent === 'codex') return config?.codexInheritHostConfig !== false;
  if (agent === 'agy') return config?.agyInheritHostConfig !== false;
  return config?.opencodeInheritHostConfig !== false;
}

export interface LocalAgentsConfig {
  codexSessionStorage?: NativeStorage;
  opencodeSessionStorage?: NativeStorage;
  codexInheritHostConfig?: boolean;
  agyInheritHostConfig?: boolean;
  opencodeInheritHostConfig?: boolean;
  codexAutoArchive?: boolean;
  nativeCleanupOnForget?: NativeCleanup;
  codexTitlePrefix?: string;
  /** Separate opt-in, ineffective without an executor-owned confined action. */
  agyPermissionReview?: boolean;
  hostCapabilities?: LocalAgentHostCapabilitiesConfig;
  agents: Record<'codex' | 'agy', LocalAgentEntryConfig> & Record<string, LocalAgentEntryConfig>;
  /** User-configured generic ACP v1 local CLI executors (e.g. Gemini CLI, Goose, custom ACP). */
  customAcpAgents?: GenericAcpAgentConfig[];
  exceptions: LocalAgentException[];
  /** Three-tier write policy: read-only (default), automatic isolated Git worktree, or direct workspace-write. */
  writePolicy: LocalAgentWritePolicy;
  timeoutSeconds: number;
  /** Optional repository-relative gitignored directories to symlink into new isolated worktrees (e.g. node_modules, .cache). */
  worktreeSharedDirs?: string[];
  /** Optional setup command executed inside newly created isolated worktrees. */
  worktreeSetupCommand?: string;
  /** Days before clean orphan worktree directories are automatically removed (0 disables TTL auto-cleanup; default 7). */
  worktreeAutoCleanDays?: number;
  worktreeAutoAgentMerge?: boolean;
  worktreeMergeRepairRounds?: number;
  worktreeCheckBudgetSeconds?: number;
  worktreeCheckTimeoutSeconds?: number;
  worktreeSyncUncommitted?: boolean;
  worktreeCleanupAfterMerge?: boolean;
}

export interface LocalAgentModelEntry {
  id: string;
  label: string;
  efforts: string[];
  openCode?: {
    anonymous: boolean;
    price: OpenCodePrice;
    origin?: 'zen' | 'local' | 'native';
    declared?: OpenCodeDeclaredCapabilities;
    zenDeclared?: OpenCodeDeclaredCapabilities;
    nativeChat?: true;
    workspaceTool?: true;
  };
  defaultEffort?: string;
  /** Adapter-defined key in the account's modelGroupQuotas. */
  quotaGroup?: string;
  serviceTiers?: string[];
  defaultServiceTier?: string;
  /** Variant IDs passed directly to CLI when the CLI encodes effort into the model flag (AGY). */
  cliModelByEffort?: Record<string, string>;
  /** Raw model ID passed to CLI when no variant mapping applies. */
  cliModel?: string;
  imageInput?: boolean;
  isDefault?: boolean;
}

export type LocalAgentQuotaStatus = 'ok' | 'warning' | 'exhausted';

export interface LocalAgentQuotaWindow {
  group?: string;
  label: string;
  usedPercent: number;
  remainingPercent: number;
  resetsAt?: number;
}

export interface LocalAgentQuotaInfo {
  status: LocalAgentQuotaStatus;
  tightestUsedPercent?: number;
  resetsAt?: number;
  planType?: string;
  creditsBalance?: string;
  ordinaryUsageAllowed?: boolean;
  windows: LocalAgentQuotaWindow[];
  probedAt: number;
}

export interface LocalAgentStatus {
  /** Saved setting projected by the host, independent of readiness and probe age. */
  autoParticipate?: boolean;
  declared?: OpenCodeDeclarations;
  code?: OpenCodeCode;
  serviceReason?: ServiceDiagnosticReason;
  coInstallConflict?: { detected: true; owner: string; reason: string };
  manifest?: AgentCapabilityManifest;
  /** Probe evidence only. Dispatch must still obtain a turn-scoped grant. */
  verifiedMcpBridge?: 'http';
  verifiedReadOnlyShell?: true;
  atlasProvider?: string;
  accounts?: readonly AgentAccountStatus[];
  id: LocalAgentId;
  label: string;
  enabled: boolean;
  available: boolean;
  /** Positive evidence only. A timeout, protocol error or empty catalog is inconclusive. */
  unavailableReason?: 'missing-executable' | 'signed-out';
  command?: string;
  version?: string;
  signedIn?: boolean;
  error?: string;
  models: LocalAgentModelEntry[];
  defaultServiceTier?: string;
  quota?: LocalAgentQuotaInfo;
  probedAt: number;
}

export interface LocalAgentStatusResponse {
  agents: LocalAgentStatus[];
  checkedAt?: number;
  expiresAt?: number;
  fresh?: boolean;
}

export function localAgentEnabled(config: LocalAgentsConfig, id: string, manifest?: AgentCapabilityManifest): boolean {
  return config.agents[id]?.enabled ?? manifest?.defaultEnabled ?? builtinManifest(id)?.defaultEnabled ?? true;
}

export interface LocalAgentParticipationRequest {
  agent?: string | undefined;
  rule?: ScenarioRouteRule | undefined;
  model?: string | undefined;
}

export function automaticParticipation(id: BuiltinLocalAgentId, config?: LocalAgentsConfig): boolean {
  const saved = config?.agents[id]?.autoParticipate;
  return id === 'opencode' ? saved === true : saved !== false;
}

export function participatesInRoute(id: string, manifest: AgentCapabilityManifest | undefined,
  request: LocalAgentParticipationRequest, config?: LocalAgentsConfig): boolean {
  const policy = builtinManifest(id)?.routingParticipation ?? (manifest?.id === id ? manifest.routingParticipation : undefined);
  if (request.agent === id) return true;
  // Opting out narrows the built-in executor to explicit routes, never its model or account inventory.
  if (policy !== 'explicit' && (!isBuiltinLocalAgentId(id) || automaticParticipation(id, config))) return true;
  if (request.agent) return false;
  if (id === 'opencode' && config?.agents.opencode?.enabled && automaticParticipation(id, config) &&
      !request.rule?.primary && !request.rule?.fallback) return true;
  if (!isBuiltinLocalAgentId(id) && config?.agents[id]?.enabled && config.agents[id]?.autoParticipate === true &&
      !request.rule?.primary && !request.rule?.fallback) return true;
  return [request.rule?.primary, request.rule?.fallback].some(e => e?.channel === 'local' && e.agent === id && (!request.model || e.model === request.model));
}

export function localDiscoveryKey(config: LocalAgentsConfig): string {
  const extra = Object.keys(config.agents).filter(id => !isBuiltinLocalAgentId(id)).sort();
  return JSON.stringify([
    sessionStorageFor(config, 'codex'), sessionStorageFor(config, 'opencode'),
    inheritHostConfigFor(config, 'codex'), inheritHostConfigFor(config, 'agy'), inheritHostConfigFor(config, 'opencode'),
    ...LOCAL_AGENT_IDS.map(id => [localAgentEnabled(config, id), config.agents[id]?.command ?? '']),
    ...extra.map(id => [id, config.agents[id]!.enabled, config.agents[id]!.command ?? '']),
    ...(config.customAcpAgents?.length ? [genericAcpConfigFingerprint(config.customAcpAgents)] : []),
  ]);
}

export function isLocalAgentId(value: unknown): value is LocalAgentId {
  return isValidAgentId(value);
}

export function formatLocalAgentLabel(id: string, fallbackLabel?: string): string {
  return fallbackLabel ?? (Object.hasOwn(LOCAL_AGENT_LABELS, id) ? LOCAL_AGENT_LABELS[id]! : id);
}

export function isBuiltinLocalAgentId(value: unknown): value is BuiltinLocalAgentId {
  return value === 'codex' || value === 'agy' || value === 'opencode';
}

export function isLocalAgentWritePolicy(value: unknown): value is LocalAgentWritePolicy {
  return value === 'read-only' || value === 'worktree' || value === 'workspace-write';
}

export function effectiveLocalAgentWritePolicy(
  config: { writePolicy?: unknown; allowWrite?: unknown } | undefined,
  basePath = 'routing.localAgents',
): LocalAgentWritePolicy {
  if (config === undefined) return DEFAULT_WRITE_POLICY;
  if (Object.hasOwn(config, 'allowWrite') && typeof config.allowWrite !== 'boolean') {
    fail(`${basePath}.allowWrite`, 'must be a boolean');
  }
  if (Object.hasOwn(config, 'writePolicy')) {
    if (!isLocalAgentWritePolicy(config.writePolicy)) {
      fail(`${basePath}.writePolicy`, `expected ${LOCAL_AGENT_WRITE_POLICIES.join(', ')}`);
    }
    return config.writePolicy;
  }
  if (Object.hasOwn(config, 'allowWrite')) {
    return config.allowWrite === true ? 'workspace-write' : 'read-only';
  }
  return DEFAULT_WRITE_POLICY;
}

export function shouldAutoWorktree(
  writePolicy: LocalAgentWritePolicy,
  categoryId: string,
  explicitWorktree?: boolean,
): boolean {
  if (explicitWorktree === true) return true;
  if (explicitWorktree === false) return false;
  if (writePolicy !== 'worktree') return false;
  return !(LOCAL_AGENT_READ_ONLY_CATEGORIES as readonly string[]).includes(categoryId);
}

export function localTurnWriteBoundary(policy: LocalAgentWritePolicy, category: string,
  mode?: LocalAgentWritePolicy, worktree?: boolean): LocalAgentWritePolicy {
  if (mode && worktree !== undefined && worktree !== (mode === 'worktree'))
    throw new PreparationRefused('Conflicting worktree and writeMode constraints.');
  if (mode === 'workspace-write' && policy !== 'workspace-write')
    throw new PreparationRefused('Current policy does not allow workspace-write.');
  if (mode) return mode;
  if (shouldAutoWorktree(policy, category, worktree)) return 'worktree';
  return policy === 'workspace-write' && !(LOCAL_AGENT_READ_ONLY_CATEGORIES as readonly string[]).includes(category)
    ? 'workspace-write' : 'read-only';
}

export function createDefaultLocalAgentsConfig(): LocalAgentsConfig {
  return {
    agents: {
      codex: { enabled: true },
      agy: { enabled: true },
    },
    exceptions: [],
    writePolicy: DEFAULT_WRITE_POLICY,
    timeoutSeconds: LOCAL_AGENT_DEFAULT_TIMEOUT_SECONDS,
    ...WORKTREE_DEFAULTS,
  };
}

export function effectiveLocalAgentsConfig(localAgents: LocalAgentsConfig | undefined) {
  // In-progress editor values (e.g. a blank numeric field) are validated on save.
  const source = localAgents ?? createDefaultLocalAgentsConfig();
  const config = Object.hasOwn(source, 'allowWrite') || !isLocalAgentWritePolicy(source.writePolicy)
    ? parseLocalAgentsConfig(source) : source;
  const current = { ...WORKTREE_DEFAULTS, ...config };
  for (const key of RETIRED_MERGE_KEYS) delete current[key];
  return current;
}

const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const UNSAFE_TEXT = /[\p{Cc}\u2028\u2029\u200E\u200F\u202A-\u202E\u2066-\u2069]/u;
const UNSAFE_MULTILINE_TEXT = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u2028\u2029\u200E\u200F\u202A-\u202E\u2066-\u2069]/u;
const KNOWN_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const;
const EFFORT_SUFFIX_RE = /^(.+?)(?:-|::|:)(none|minimal|low|medium|high|xhigh|max|ultra)$/i;
const DISPLAY_EFFORT_SUFFIX_RE = /\s*\((?:none|minimal|low|medium|high|xhigh|max|ultra)\)\s*$/i;

function fail(path: string, message: string): never {
  throw new TypeError(`${path}: ${message}`);
}

function ownRecord(value: unknown, path: string, allowed: readonly string[] | ((key: string) => boolean)): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(path, 'must be a plain object');
  const proto = Object.getPrototypeOf(value);
  if (proto !== null && proto !== Object.prototype) fail(path, 'must be a plain object');
  const out: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string') fail(path, 'symbol fields are not allowed');
    if (UNSAFE_KEYS.has(key)) fail(path, `unsafe key ${JSON.stringify(key)}`);
    if (!(typeof allowed === 'function' ? allowed(key) : allowed.includes(key))) fail(`${path}.${key}`, 'unknown field');
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc || !Object.hasOwn(desc, 'value')) fail(`${path}.${key}`, 'must be an own data property');
    out[key] = desc.value;
  }
  return out;
}

function cleanText(value: unknown, limit: number, path: string): string {
  if (typeof value !== 'string' || UNSAFE_TEXT.test(value)) fail(path, 'must be single-line text with no control characters');
  const trimmed = value.trim();
  if (trimmed.length === 0 || [...trimmed].length > limit) fail(path, `must have 1–${limit} characters`);
  return trimmed;
}

function parseScope(value: unknown, path: string): string {
  const scope = cleanText(value, 64, path);
  if (scope === '*') return scope;
  if (isBuiltinId(scope) || (scope.length >= 8 && scope.length <= 40 && CUSTOM_ID_PATTERN.test(scope) && !/[^a-z0-9-]/.test(scope))) {
    return scope;
  }
  fail(path, 'must be "*" or a valid category ID');
}

export function normalizeWorktreeRelativePath(raw: string): string | undefined {
  if (UNSAFE_TEXT.test(raw)) return undefined;
  let normalized = raw.trim().replace(/\\/g, '/');
  while (normalized.startsWith('./')) normalized = normalized.slice(2);
  while (normalized.endsWith('/')) normalized = normalized.slice(0, -1);
  if (!normalized) return undefined;
  if (normalized.startsWith('/') || /^[a-zA-Z]:/.test(normalized)) return undefined;
  if (normalized.includes('*') || normalized.includes('?') || normalized.startsWith('!')) return undefined;
  const segments = normalized.split('/');
  if (segments.some(seg => !seg || seg === '.' || seg === '..' || seg === '.git')) return undefined;
  return segments.join('/');
}

function parseHostCapabilities(input: unknown, path: string): LocalAgentHostCapabilitiesConfig {
  const src = ownRecord(input, path, ['enabled', 'mnemonReadOnly', 'skills', 'readOnlyHelpers', 'allowWhitelistInReadOnly', 'allowedTools']);
  const flag = (key: string): boolean => {
    const value = src[key];
    if (typeof value !== 'boolean') fail(`${path}.${key}`, 'must be a boolean');
    return value;
  };
  const tools = src.allowedTools;
  const listPath = `${path}.allowedTools`;
  if (!Array.isArray(tools) || Object.getPrototypeOf(tools) !== Array.prototype) fail(listPath, 'must be a plain array');
  if (tools.length > MAX_ALLOWED_HOST_TOOLS) fail(listPath, `must contain at most ${MAX_ALLOWED_HOST_TOOLS} entries`);
  if (Reflect.ownKeys(tools).length !== tools.length + 1) fail(listPath, 'must contain only indexed tool names');
  const names = new Set<string>();
  for (let i = 0; i < tools.length; i++) {
    const name: unknown = Object.getOwnPropertyDescriptor(tools, i)?.value;
    if (typeof name !== 'string' || !HOST_TOOL_NAME_RE.test(name)) fail(`${listPath}[${i}]`, 'invalid tool name');
    if (!isNativeControlTool(name)) names.add(name);
  }
  return {
    enabled: flag('enabled'), mnemonReadOnly: flag('mnemonReadOnly'), skills: flag('skills'),
    readOnlyHelpers: flag('readOnlyHelpers'), allowWhitelistInReadOnly: flag('allowWhitelistInReadOnly'),
    allowedTools: [...names].sort(),
  };
}

export function parseLocalAgentsConfig(input: unknown, basePath = 'routing.localAgents'): LocalAgentsConfig {
  const src = ownRecord(input, basePath, [
    'codexTitlePrefix', 'codexSessionStorage', 'opencodeSessionStorage',
    'codexInheritHostConfig', 'agyInheritHostConfig', 'opencodeInheritHostConfig',
    'codexAutoArchive', 'nativeCleanupOnForget',
    'agyPermissionReview',
    'hostCapabilities',
    'priority',
    'agents',
    'customAcpAgents',
    'exceptions',
    'allowWrite',
    'writePolicy',
    'timeoutSeconds',
    'worktreeSharedDirs',
    'worktreeSetupCommand',
    'worktreeAutoCleanDays',
    'worktreeSyncUncommitted',
    ...RETIRED_MERGE_KEYS,
  ]);
  const defaults = createDefaultLocalAgentsConfig();
  const settings: Partial<LocalAgentsConfig> = {};
  for (const key of ['codexSessionStorage', 'opencodeSessionStorage'] as const) {
    if (!Object.hasOwn(src, key)) continue;
    const value = src[key];
    if (value !== 'shared' && value !== 'isolated') fail(basePath + '.' + key, 'expected shared or isolated');
    settings[key] = value;
  }
  for (const key of ['codexInheritHostConfig', 'agyInheritHostConfig', 'opencodeInheritHostConfig'] as const) {
    if (!Object.hasOwn(src, key)) continue;
    if (typeof src[key] !== 'boolean') fail(basePath + '.' + key, 'must be a boolean');
    settings[key] = src[key];
  }
  if (Object.hasOwn(src, 'codexAutoArchive')) {
    if (typeof src.codexAutoArchive !== 'boolean') fail(basePath + '.codexAutoArchive', 'must be a boolean');
    settings.codexAutoArchive = src.codexAutoArchive;
  }
  if (Object.hasOwn(src, 'nativeCleanupOnForget')) {
    const mode = src.nativeCleanupOnForget;
    if (mode !== 'none' && mode !== 'archive' && mode !== 'delete')
      fail(basePath + '.nativeCleanupOnForget', 'expected none, archive or delete');
    settings.nativeCleanupOnForget = mode;
  }
  if (src.codexTitlePrefix !== undefined && (typeof src.codexTitlePrefix !== 'string' ||
      src.codexTitlePrefix.length > 32 || UNSAFE_TEXT.test(src.codexTitlePrefix)))
    fail(basePath + '.codexTitlePrefix', 'expected a single line of up to 32 characters');
  if (Object.hasOwn(src, 'agyPermissionReview') && typeof src.agyPermissionReview !== 'boolean') {
    fail(`${basePath}.agyPermissionReview`, 'must be a boolean');
  }

  if (Object.hasOwn(src, 'priority') && src.priority !== 'dsh-first' && src.priority !== 'local-first') fail(basePath + '.priority','unknown legacy priority');
  const customAcpAgents = Object.hasOwn(src, 'customAcpAgents') && src.customAcpAgents !== undefined
    ? parseGenericAcpAgents(src.customAcpAgents, `${basePath}.customAcpAgents`)
    : [];
  const customAcpIds = new Set(customAcpAgents.map(a => a.id));

  const agents: LocalAgentsConfig['agents'] = {
    codex: { ...defaults.agents.codex },
    agy: { ...defaults.agents.agy },
  };
  if (Object.hasOwn(src, 'agents')) {
    const rawAgents = ownRecord(src.agents, `${basePath}.agents`, isValidAgentId);
    const ids = Object.keys(rawAgents).sort();
    if (new Set([...Object.keys(defaults.agents), ...ids]).size > 16) fail(`${basePath}.agents`, 'at most 16 agents');
    for (const id of ids) {
      const entryPath = `${basePath}.agents.${id}`;
      const entry = ownRecord(rawAgents[id], entryPath, ['enabled', 'command', 'fastMode', 'autoParticipate', 'nativeWrite', 'directWrite']);
      if (typeof entry.enabled !== 'boolean') fail(`${entryPath}.enabled`, 'must be a boolean');
      const parsed: LocalAgentEntryConfig = { enabled: entry.enabled };
      if (Object.hasOwn(entry, 'autoParticipate')) {
        if ((!isBuiltinLocalAgentId(id) && !customAcpIds.has(id)) || typeof entry.autoParticipate !== 'boolean')
          fail(entryPath + '.autoParticipate', 'expected a boolean for a built-in or custom ACP agent');
        parsed.autoParticipate = entry.autoParticipate;
      }
      if (Object.hasOwn(entry, 'fastMode')) {
        if (typeof entry.fastMode !== 'boolean') fail(`${entryPath}.fastMode`, 'must be a boolean');
        if (id === 'opencode') fail(entryPath + '.fastMode', 'OpenCode does not support fast mode');
        parsed.fastMode = entry.fastMode;
      }
      // Accept legacy OpenCode booleans on load and omit them on the next save.
      for (const key of ['nativeWrite', 'directWrite']) {
        if (Object.hasOwn(entry, key) && (id !== 'opencode' || typeof entry[key] !== 'boolean'))
          fail(entryPath + '.' + key, 'expected a boolean for OpenCode');
      }
      if (Object.hasOwn(entry, 'command') && entry.command !== undefined) {
        parsed.command = cleanText(entry.command, 512, `${entryPath}.command`);
      }
      agents[id] = parsed;
    }
  }

  const exceptions: LocalAgentException[] = [];
  if (Object.hasOwn(src, 'exceptions')) {
    const rawList = src.exceptions;
    if (!Array.isArray(rawList) || Object.getPrototypeOf(rawList) !== Array.prototype) {
      fail(`${basePath}.exceptions`, 'must be a plain array');
    }
    if (rawList.length > MAX_LOCAL_AGENT_EXCEPTIONS) {
      fail(`${basePath}.exceptions`, `must contain at most ${MAX_LOCAL_AGENT_EXCEPTIONS} rows`);
    }
    const seen = new Set<string>();
    for (let i = 0; i < rawList.length; i++) {
      const rowPath = `${basePath}.exceptions[${i}]`;
      const row = ownRecord(rawList[i], rowPath, ['agent', 'scope', 'model', 'effort']);
      if (!isLocalAgentId(row.agent)) fail(`${rowPath}.agent`, 'expected a valid agent ID');
      const scope = parseScope(row.scope, `${rowPath}.scope`);
      let model: string;
      if (row.agent === 'opencode') {
        if (typeof row.model !== 'string' || UNSAFE_TEXT.test(row.model))
          fail(`${rowPath}.model`, 'must be single-line text with no control characters');
        model = row.model.trim();
        if (!isOpenCodeModelRef(model)) fail(`${rowPath}.model`, 'expected an OpenCode model identifier');
      } else model = cleanText(row.model, 128, `${rowPath}.model`);
      const key = `${row.agent}:${scope}`;
      if (seen.has(key)) fail(rowPath, `duplicate exception for ${row.agent} (${scope})`);
      seen.add(key);
      const parsed: LocalAgentException = { agent: row.agent, scope, model };
      if (Object.hasOwn(row, 'effort') && row.effort !== undefined) {
        parsed.effort = cleanText(row.effort, 48, `${rowPath}.effort`);
      }
      exceptions.push(parsed);
    }
    exceptions.sort((a, b) => (a.agent === b.agent ? a.scope.localeCompare(b.scope, 'en') : a.agent.localeCompare(b.agent, 'en')));
  }

  const writePolicy = effectiveLocalAgentWritePolicy(src, basePath);

  let timeoutSeconds = defaults.timeoutSeconds;
  if (Object.hasOwn(src, 'timeoutSeconds')) {
    const v = src.timeoutSeconds;
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < LOCAL_AGENT_MIN_TIMEOUT_SECONDS || v > LOCAL_AGENT_MAX_TIMEOUT_SECONDS) {
      fail(`${basePath}.timeoutSeconds`, `must be a safe integer from ${LOCAL_AGENT_MIN_TIMEOUT_SECONDS} to ${LOCAL_AGENT_MAX_TIMEOUT_SECONDS}`);
    }
    timeoutSeconds = v;
  }

  let worktreeSharedDirs: string[] | undefined;
  if (Object.hasOwn(src, 'worktreeSharedDirs') && src.worktreeSharedDirs !== undefined) {
    const rawDirs = src.worktreeSharedDirs;
    if (!Array.isArray(rawDirs) || Object.getPrototypeOf(rawDirs) !== Array.prototype) {
      fail(`${basePath}.worktreeSharedDirs`, 'must be an array of relative directory paths');
    }
    if (rawDirs.length > MAX_WORKTREE_SHARED_DIRS) {
      fail(`${basePath}.worktreeSharedDirs`, `must contain at most ${MAX_WORKTREE_SHARED_DIRS} entries`);
    }
    const seen = new Set<string>();
    const dirs: string[] = [];
    for (let i = 0; i < rawDirs.length; i++) {
      const entry = rawDirs[i];
      if (typeof entry !== 'string') {
        fail(`${basePath}.worktreeSharedDirs[${i}]`, 'must be a relative path string');
      }
      const norm = normalizeWorktreeRelativePath(entry);
      if (!norm) {
        fail(`${basePath}.worktreeSharedDirs[${i}]`, 'must be a safe repository-relative path without traversal or .git');
      }
      if (!seen.has(norm)) {
        seen.add(norm);
        dirs.push(norm);
      }
    }
    worktreeSharedDirs = dirs;
  }

  let worktreeSetupCommand: string | undefined;
  if (Object.hasOwn(src, 'worktreeSetupCommand') && src.worktreeSetupCommand !== undefined) {
    if (typeof src.worktreeSetupCommand !== 'string' || UNSAFE_MULTILINE_TEXT.test(src.worktreeSetupCommand)) {
      fail(`${basePath}.worktreeSetupCommand`, 'must be text without NUL or control characters');
    }
    const trimmed = src.worktreeSetupCommand.trim();
    if ([...trimmed].length > MAX_WORKTREE_SETUP_COMMAND_CHARS) {
      fail(`${basePath}.worktreeSetupCommand`, `must be at most ${MAX_WORKTREE_SETUP_COMMAND_CHARS} characters`);
    }
    if (trimmed.length > 0) worktreeSetupCommand = trimmed;
  }

  for (const key of ['worktreeAutoAgentMerge', 'worktreeCleanupAfterMerge', 'worktreeSyncUncommitted'] as const) {
    if (!Object.hasOwn(src, key)) continue;
    const value = src[key];
    if (typeof value !== 'boolean') fail(`${basePath}.${key}`, 'must be a boolean');
  }
  for (const key of ['worktreeCheckBudgetSeconds', 'worktreeCheckTimeoutSeconds'] as const) {
    const seconds = src[key];
    if (seconds !== undefined && (typeof seconds !== 'number' || !Number.isInteger(seconds) || seconds < 1 || seconds > 7200))
      fail(basePath + '.' + key, 'expected 1–7200 seconds');
  }
  const { worktreeMergeRepairRounds: rounds = 0 } = src;
  if (typeof rounds !== 'number' || !Number.isInteger(rounds) || rounds < 0 || rounds > 3) fail(basePath + '.worktreeMergeRepairRounds', 'expected 0–3');
  let worktreeAutoCleanDays = DEFAULT_WORKTREE_AUTO_CLEAN_DAYS;
  if (Object.hasOwn(src, 'worktreeAutoCleanDays') && src.worktreeAutoCleanDays !== undefined) {
    const v = src.worktreeAutoCleanDays;
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < MIN_WORKTREE_AUTO_CLEAN_DAYS || v > MAX_WORKTREE_AUTO_CLEAN_DAYS) {
      fail(`${basePath}.worktreeAutoCleanDays`, `must be a safe integer from ${MIN_WORKTREE_AUTO_CLEAN_DAYS} to ${MAX_WORKTREE_AUTO_CLEAN_DAYS}`);
    }
    worktreeAutoCleanDays = v;
  }

  return {
    ...settings,
    ...(typeof src.codexTitlePrefix === 'string' && { codexTitlePrefix: src.codexTitlePrefix.trim() }),
    ...(typeof src.agyPermissionReview === 'boolean' ? { agyPermissionReview: src.agyPermissionReview } : {}),
    ...(Object.hasOwn(src, 'hostCapabilities') ? { hostCapabilities: parseHostCapabilities(src.hostCapabilities, `${basePath}.hostCapabilities`) } : {}),
    agents,
    ...(customAcpAgents.length ? { customAcpAgents } : {}),
    exceptions,
    writePolicy,
    timeoutSeconds,
    worktreeAutoCleanDays,
    worktreeSyncUncommitted: src.worktreeSyncUncommitted === true,
    ...(worktreeSharedDirs !== undefined ? { worktreeSharedDirs } : {}),
    ...(worktreeSetupCommand ? { worktreeSetupCommand } : {}),
  };
}

export function sortEfforts(efforts: Iterable<string>): string[] {
  const unique = [...new Set([...efforts].map(e => e.trim()).filter(Boolean))];
  return unique.sort((a, b) => {
    const ia = (KNOWN_EFFORTS as readonly string[]).indexOf(a.toLowerCase());
    const ib = (KNOWN_EFFORTS as readonly string[]).indexOf(b.toLowerCase());
    if (ia >= 0 && ib >= 0) return ia - ib;
    if (ia >= 0) return -1;
    if (ib >= 0) return 1;
    return a.localeCompare(b, 'en');
  });
}

/**
 * Parses `agy models` stdout into canonical model entries with grouped effort variants.
 * Example line: `gemini-4-neon-high\tGemini 4 Neon (High)` -> id `gemini-4-neon`, effort `high`, cliModel `gemini-4-neon-high`.
 */
export function parseAgyModelsOutput(stdout: string): LocalAgentModelEntry[] {
  const byId = new Map<string, {
    id: string;
    label: string;
    efforts: Set<string>;
    cliModelByEffort: Record<string, string>;
    cliModel?: string;
    hasVariant: boolean;
  }>();
  const order: string[] = [];

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.includes('\t')) continue;
    const [rawIdPart, ...labelParts] = line.split('\t');
    const rawId = rawIdPart?.trim() ?? '';
    const rawLabel = labelParts.join('\t').trim();
    if (!rawId || /\s/.test(rawId)) continue;

    const match = EFFORT_SUFFIX_RE.exec(rawId);
    if (match) {
      const baseId = match[1]!;
      const effort = match[2]!.toLowerCase();
      const baseLabel = rawLabel ? rawLabel.replace(DISPLAY_EFFORT_SUFFIX_RE, '').trim() || rawLabel : baseId;
      let group = byId.get(baseId);
      if (!group) {
        group = { id: baseId, label: baseLabel, efforts: new Set(), cliModelByEffort: {}, hasVariant: true };
        byId.set(baseId, group);
        order.push(baseId);
      }
      group.efforts.add(effort);
      group.cliModelByEffort[effort] = rawId;
    } else {
      let group = byId.get(rawId);
      if (!group) {
        group = { id: rawId, label: rawLabel || rawId, efforts: new Set(), cliModelByEffort: {}, cliModel: rawId, hasVariant: false };
        byId.set(rawId, group);
        order.push(rawId);
      } else {
        group.cliModel = rawId;
      }
    }
  }

  return order.map(id => {
    const g = byId.get(id)!;
    const efforts = sortEfforts(g.efforts);
    const atlas = atlasForRoute('antigravity-acp', id);
    const defaultEffort = efforts.includes('high') ? 'high' : efforts.includes('medium') ? 'medium' : efforts[0];
    return {
      id: g.id,
      label: g.label,
      efforts,
      ...(defaultEffort ? { defaultEffort } : {}),
      ...(g.hasVariant ? { cliModelByEffort: g.cliModelByEffort } : {}),
      ...(g.cliModel ? { cliModel: g.cliModel } : {}),
      ...(atlas?.image === true ? { imageInput: true } : {}),
    };
  });
}

/** Parses `codex app-server` `model/list` JSON-RPC result into canonical model entries. */
export function parseCodexModelList(result: unknown): LocalAgentModelEntry[] {
  const data = typeof result === 'object' && result !== null && 'data' in result && Array.isArray((result as { data: unknown }).data)
    ? (result as { data: unknown[] }).data
    : Array.isArray(result) ? result : [];

  const parsed: Array<LocalAgentModelEntry & { hidden: boolean }> = [];
  for (const item of data) {
    if (typeof item !== 'object' || item === null) continue;
    const row = item as Record<string, unknown>;
    const id = typeof row.id === 'string' ? row.id.trim() : typeof row.model === 'string' ? row.model.trim() : '';
    if (!id) continue;
    const label = typeof row.displayName === 'string' && row.displayName.trim() ? row.displayName.trim() : id;
    const rawEfforts = Array.isArray(row.supportedReasoningEfforts)
      ? row.supportedReasoningEfforts
        .map(e => (typeof e === 'string' ? e : typeof e === 'object' && e !== null && typeof (e as { reasoningEffort?: unknown }).reasoningEffort === 'string'
          ? (e as { reasoningEffort: string }).reasoningEffort : ''))
        .filter(Boolean)
      : [];
    const efforts = sortEfforts(rawEfforts);
    const serviceTiers = new Set<string>();
    if (Array.isArray(row.serviceTiers)) {
      for (const tier of row.serviceTiers) {
        const id: unknown = typeof tier === 'string' ? tier : tier?.id;
        if (typeof id === 'string' && id.trim()) serviceTiers.add(id.trim());
      }
    }
    const defaultServiceTier = typeof row.defaultServiceTier === 'string' ? row.defaultServiceTier.trim() : '';
    const defaultEffort = typeof row.defaultReasoningEffort === 'string' && row.defaultReasoningEffort.trim()
      ? row.defaultReasoningEffort.trim()
      : efforts[0];
    const imageInput = Array.isArray(row.inputModalities) && row.inputModalities.includes('image');
    const isDefault = row.isDefault === true;
    const hidden = row.hidden === true;
    parsed.push({
      id,
      label,
      efforts,
      ...(defaultEffort ? { defaultEffort } : {}),
      cliModel: id,
      ...(serviceTiers.size ? { serviceTiers: [...serviceTiers] } : {}),
      ...(defaultServiceTier ? { defaultServiceTier } : {}),
      ...(Array.isArray(row.inputModalities) ? { imageInput } : {}),
      ...(isDefault ? { isDefault: true } : {}),
      hidden,
    });
  }

  const visible = parsed.filter(item => !item.hidden);
  const finalRows = visible.length > 0 ? visible : parsed;
  return finalRows.map(({ hidden: _hidden, ...entry }) => entry);
}

const QUOTA_WARNING_PERCENT = 80;
const QUOTA_EXHAUSTED_PERCENT = 100;

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function parseTimestampMs(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 1e12 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (typeof raw === 'string' && raw.trim()) {
    const parsed = Date.parse(raw.trim());
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return undefined;
}

/**
 * Parses `agy -p /usage` TSV stdout into normalized quota windows.
 * Example line: `Gemini Models\tFive Hour Limit Remaining\t94%\t2026-12-08T07:50:18Z`
 */
export function parseAgyUsageOutput(stdout: string, now = Date.now()): LocalAgentQuotaInfo | undefined {
  const windows: LocalAgentQuotaWindow[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.includes('\t')) continue;
    const parts = line.split('\t').map(p => p.trim());
    if (parts.length < 3) continue;
    const group = parts[0] || undefined;
    const label = parts[1] || '';
    const pctMatch = /(\d+(?:\.\d+)?)\s*%/.exec(parts[2] ?? '');
    if (!label || !pctMatch) continue;
    const parsedPct = Number.parseFloat(pctMatch[1]!);
    if (!Number.isFinite(parsedPct)) continue;

    const isRemaining = /remaining|left/i.test(label);
    const remainingPercent = clampPercent(isRemaining ? parsedPct : 100 - parsedPct);
    const usedPercent = clampPercent(100 - remainingPercent);
    const resetsAt = parseTimestampMs(parts[3]);
    windows.push({
      ...(group ? { group } : {}),
      label,
      usedPercent,
      remainingPercent,
      ...(resetsAt !== undefined ? { resetsAt } : {}),
    });
  }
  if (windows.length === 0) return undefined;

  let tightest = windows[0]!;
  for (const w of windows) {
    if (w.usedPercent > tightest.usedPercent) {
      tightest = w;
    } else if (w.usedPercent === tightest.usedPercent && w.resetsAt !== undefined && (tightest.resetsAt === undefined || w.resetsAt < tightest.resetsAt)) {
      tightest = w;
    }
  }

  const status: LocalAgentQuotaStatus = tightest.usedPercent >= QUOTA_EXHAUSTED_PERCENT
    ? 'exhausted'
    : tightest.usedPercent >= QUOTA_WARNING_PERCENT
      ? 'warning'
      : 'ok';

  return {
    status,
    tightestUsedPercent: tightest.usedPercent,
    ...(tightest.resetsAt !== undefined ? { resetsAt: tightest.resetsAt } : {}),
    windows,
    probedAt: now,
  };
}

function formatCodexWindowLabel(durationMins: unknown, fallback: string): string {
  if (typeof durationMins !== 'number' || !Number.isFinite(durationMins) || durationMins <= 0) return fallback;
  if (durationMins >= 1440 && durationMins % 1440 === 0) {
    const days = durationMins / 1440;
    return days === 7 ? 'Weekly limit' : `${days}-day limit`;
  }
  if (durationMins >= 60 && durationMins % 60 === 0) {
    return `${durationMins / 60}-hour limit`;
  }
  return `${durationMins}-min limit`;
}

/** Parses `codex app-server` `account/rateLimits/read` JSON-RPC result into normalized quota info. */
export function parseCodexRateLimits(result: unknown, now = Date.now()): LocalAgentQuotaInfo | undefined {
  if (!result || typeof result !== 'object') return undefined;
  const root = result as Record<string, unknown>;
  const rl = (typeof root.rateLimits === 'object' && root.rateLimits !== null ? root.rateLimits : root) as Record<string, unknown>;
  const windows: LocalAgentQuotaWindow[] = [];

  const readWindow = (raw: unknown, fallbackLabel: string) => {
    if (!raw || typeof raw !== 'object') return;
    const obj = raw as Record<string, unknown>;
    if (typeof obj.usedPercent !== 'number' || !Number.isFinite(obj.usedPercent)) return;
    const usedPercent = clampPercent(obj.usedPercent);
    const remainingPercent = clampPercent(100 - usedPercent);
    const resetsAt = parseTimestampMs(obj.resetsAt);
    windows.push({
      label: formatCodexWindowLabel(obj.windowDurationMins, fallbackLabel),
      usedPercent,
      remainingPercent,
      ...(resetsAt !== undefined ? { resetsAt } : {}),
    });
  };

  readWindow(rl.primary, 'Primary limit');
  readWindow(rl.secondary, 'Secondary limit');

  const creditsObj = (typeof rl.credits === 'object' && rl.credits !== null ? rl.credits : undefined) as Record<string, unknown> | undefined;
  const hasSpendableCredits = Boolean(
    creditsObj?.hasCredits === true
    && (creditsObj.unlimited === true || (typeof creditsObj.balance === 'string' && Number.parseFloat(creditsObj.balance) > 0) || (typeof creditsObj.balance === 'number' && creditsObj.balance > 0)),
  );
  const creditsBalance = typeof creditsObj?.balance === 'string' && creditsObj.balance.trim()
    ? (Number.isFinite(Number.parseFloat(creditsObj.balance)) ? String(Math.round(Number.parseFloat(creditsObj.balance) * 100) / 100) : creditsObj.balance.trim())
    : typeof creditsObj?.balance === 'number' && Number.isFinite(creditsObj.balance)
      ? String(Math.round(creditsObj.balance * 100) / 100)
      : undefined;
  const planType = typeof rl.planType === 'string' && rl.planType.trim() ? rl.planType.trim() : undefined;
  const ordinaryUsageAllowed = typeof root.ordinaryUsageAllowed === 'boolean' ? root.ordinaryUsageAllowed : undefined;
  const limitReached = typeof rl.rateLimitReachedType === 'string' && rl.rateLimitReachedType.trim().length > 0;

  if (windows.length === 0 && !planType && !creditsBalance && ordinaryUsageAllowed === undefined) {
    return undefined;
  }

  let tightestUsedPercent: number | undefined;
  let resetsAt: number | undefined;
  for (const w of windows) {
    if (tightestUsedPercent === undefined || w.usedPercent > tightestUsedPercent) {
      tightestUsedPercent = w.usedPercent;
      resetsAt = w.resetsAt;
    } else if (w.usedPercent === tightestUsedPercent && w.resetsAt !== undefined && (resetsAt === undefined || w.resetsAt < resetsAt)) {
      resetsAt = w.resetsAt;
    }
  }

  const hitCap = (tightestUsedPercent !== undefined && tightestUsedPercent >= QUOTA_EXHAUSTED_PERCENT)
    || limitReached
    || ordinaryUsageAllowed === false;
  const status: LocalAgentQuotaStatus = hitCap
    ? (hasSpendableCredits ? 'warning' : 'exhausted')
    : (tightestUsedPercent !== undefined && tightestUsedPercent >= QUOTA_WARNING_PERCENT)
      ? 'warning'
      : 'ok';

  return {
    status,
    ...(tightestUsedPercent !== undefined ? { tightestUsedPercent } : {}),
    ...(resetsAt !== undefined ? { resetsAt } : {}),
    ...(planType ? { planType } : {}),
    ...(creditsBalance ? { creditsBalance } : {}),
    ...(ordinaryUsageAllowed !== undefined ? { ordinaryUsageAllowed } : {}),
    windows,
    probedAt: now,
  };
}

export function localAgentQuotaTier(quota?: LocalAgentQuotaInfo): 0 | 1 | 2 {
  if (!quota || quota.status === 'ok') return 0;
  return quota.status === 'exhausted' ? 2 : 1;
}

export function pickEffortForDepth(entry: LocalAgentModelEntry, depth: 'routine' | 'complex'): string | undefined {
  return resolveScenarioEffort(entry.efforts, 'deep', depth);
}

export function resolveCliModelInvocation(entry: LocalAgentModelEntry, effort?: string): { cliModel: string; cliEffort?: string } {
  if (entry.cliModelByEffort) {
    const chosenEffort = effort ?? entry.defaultEffort ?? entry.efforts[0];
    if (chosenEffort && entry.cliModelByEffort[chosenEffort]) {
      return { cliModel: entry.cliModelByEffort[chosenEffort]! };
    }
    const firstVariant = Object.values(entry.cliModelByEffort)[0];
    if (firstVariant) return { cliModel: firstVariant };
  }
  return {
    cliModel: entry.cliModel ?? entry.id,
    ...(effort ? { cliEffort: effort } : {}),
  };
}

export type LocalAgentSelectionMode =
  | 'scenario-primary' | 'scenario-fallback'
  | 'requested-once'
  | 'exception-category'
  | 'exception-agent'
  | 'auto-ranked'
  | 'fallback-default';

export interface LocalAgentSelectionRequest {
  /** Internal entry point, never copied from tool parameters. */
  openCodeUse?: 'image' | 'skill' | 'context' | 'edit' | 'resume';
  benchmarks?: readonly Measurement[];
  writeBoundary?: LocalAgentWritePolicy;
  approvalPolicy?: DelegatedApprovalPolicy;
  accountId?: string;
  /** An existing run with no managed identity cannot participate in automatic failover. */
  implicitOnly?: boolean;
  constraints?: TaskConstraints;
  manifests?: Readonly<Record<string, AgentCapabilityManifest>>;
  /** Explicit local agent requested by the user/caller; omitted means auto-choose across enabled ready local agents. */
  agent?: LocalAgentId;
  /** Active category ID (builtin or custom). */
  category: string;
  /** Scenario attributes shared with smart routing. */
  scenario: Scenario;
  /** Optimization priority inherited from Routing settings. */
  priority?: RankingPolicy['priority'];
  scenarioRoutes?: Record<string, ScenarioRouteRule>;
  effortProfile?: EffortProfile;
  difficulty?: Difficulty;
  /** Optional one-time model override explicitly named by the user. */
  requestedModel?: string;
  /** Optional one-time reasoning effort override explicitly named by the user. */
  requestedEffort?: string;
}

export interface LocalAgentSelectionResult {
  nativeLogin?: 'explicit' | 'automatic';
  basis?:SelectionBasis;
  comparison?:string;
  accountPinned?: boolean;
  accountId?: string;
  explanation: RouteDecisionExplanation;
  agent: LocalAgentId;
  model: string;
  effort?: string;
  cliModel: string;
  cliEffort?: string;
  selectionMode: LocalAgentSelectionMode;

}

export function findModelInAgent(status: LocalAgentStatus, modelQuery: string): { entry: LocalAgentModelEntry; impliedEffort?: string } | undefined {
  if (status.id === 'opencode') {
    // Only the complete provider/model is an authorization. Never resolve a display name or CLI alias.
    const entry = status.models.find(m => m.id === modelQuery);
    return entry && /^[^/\s]+\/\S+$/.test(modelQuery) ? { entry } : undefined;
  }
  const exact = status.models.find(m => m.id === modelQuery || m.cliModel === modelQuery);
  if (exact) return { entry: exact };
  for (const m of status.models) {
    if (!m.cliModelByEffort) continue;
    for (const [effort, variantId] of Object.entries(m.cliModelByEffort)) {
      if (variantId === modelQuery) return { entry: m, impliedEffort: effort };
    }
  }
  return undefined;
}

type AccountChoice = { accountId?: string; quotaState: AgentQuotaHealth };
type Exclusion = RouteDecisionExplanation['excluded'][number];

function quotaForModel(manifest: AgentCapabilityManifest | undefined, model: LocalAgentModelEntry,
  status: LocalAgentStatus, account?: AgentAccountStatus): AgentQuotaHealth {
  if (manifest?.quotaGranularity === 'none') return account?.quotaState ?? account?.quota?.status ?? status.quota?.status ?? 'unknown';
  const quota = account ? account.quota : status.quota;
  if (manifest?.quotaGranularity === 'model-group') {
    const group = model.quotaGroup ?? inferModelQuotaGroup(model.id);
    if (account?.modelGroupQuotas) return (group && account.modelGroupQuotas[group]) || account.quotaState || 'unknown';
    if (quota?.windows.some(w => w.group)) {
      const windows = group ? quota.windows.filter(w => w.group === group || (w.group && inferModelQuotaGroup(w.group) === group)) : [];
      if (!windows.length) return 'unknown';
      const used = Math.max(...windows.map(w => w.usedPercent));
      return used >= QUOTA_EXHAUSTED_PERCENT ? 'exhausted' : used >= QUOTA_WARNING_PERCENT ? 'warning' : 'ok';
    }
  }
  return account?.quotaState ?? quota?.status ?? 'unknown';
}

function quotaTier(health: AgentQuotaHealth): number {
  return health === 'ok' ? 0 : health === 'unknown' ? 1 : health === 'warning' ? 2 : 3;
}

/** Legacy probes only advertised the original anonymous catalog. They cannot attest a price. */
export function openCodeAnonymous(model: Pick<LocalAgentModelEntry,'id' | 'openCode'>): boolean {
  return model.openCode === undefined ? allowedOpenCodeModel(model.id)
    : isOpenCodeModelId(model.id) && model.openCode.anonymous === true && model.openCode.price === 'free' &&
      (model.openCode.origin === undefined || model.openCode.origin === 'zen');
}

function automaticOpenCodeModel(model: LocalAgentModelEntry): boolean {
  return model.openCode !== undefined && openCodeAnonymous(model);
}

export function hasAutomaticOpenCodeModel(status?: LocalAgentStatus): boolean {
  return status?.id === 'opencode' &&
    status.models.some(m => (automaticOpenCodeModel(m) || nativeLoginModel(m)) && availableModelEfforts(status, m) !== undefined);
}

/** Only definitive discovery failures permit crossing channels before a turn starts. */
export function confirmedUnavailable(status: LocalAgentStatus): boolean {
  return !!status.unavailableReason || (status.id === 'opencode' &&
    (status.code === 'opencode_missing' || status.code === 'opencode_model' || status.code === 'opencode_sandbox'));
}

export function chooseAccount(status: LocalAgentStatus, model: LocalAgentModelEntry, manifest: AgentCapabilityManifest | undefined,
  pin: string | undefined, requestedEffort: string | undefined, excluded: Exclusion[], requiresImageAttachment = false,
  savedEffort?: string, implicitOnly = false, requiresImage = requiresImageAttachment): AccountChoice | undefined {
  function supportsImage(account?: AgentAccountStatus) {
    if (!requiresImage) return true;
    const reported = account?.modelCapabilities
      ? account.modelCapabilities[model.id]?.imageInput : model.imageInput;
    // The original CLI may rely on its legacy atlas. Managed inventories require
    // their own positive observation, even if another account advertises vision.
    const image = reported ?? ((!account?.modelCapabilities || account.implicit)
      ? atlasForRoute(manifest?.atlasProvider ?? status.id, model.id)?.image : undefined);
    if (image) return true;
    excluded.push({ agent: status.id, ...(account && { accountId: account.accountId }), reason: 'missing-capability',
      detail: status.id + '/' + model.id + (image === false ? ' does not support image input.' : ' has no confirmed image input.') });
    return false;
  }
  if (status.id === 'opencode') {
    if (pin === undefined) {
      if ((!openCodeAnonymous(model) && !nativeLoginModel(model)) || !openCodeModelAvailable(status, model.id)) {
        excluded.push({agent: status.id, reason: 'account-mismatch', detail: model.id + ' is unavailable without an explicit OpenCode binding.'});
        return;
      }
      return supportsImage() ? { quotaState: quotaForModel(manifest, model, status) } : undefined;
    }
    if (!openCodeModelAvailable(status, model.id, pin)) {
      excluded.push({ agent: status.id, reason: 'account-mismatch', detail: openCodeMessage('opencode_account') });
      return;
    }
  }
  // Explicit-only bindings never affect an unbound turn.
  if ((!status.accounts && (pin === undefined || pin === manifest?.implicitAccountId)) ||
       (pin === undefined && manifest?.anonymousWithExplicitKeys))
    return supportsImage() ? { quotaState: quotaForModel(manifest, model, status) } : undefined;
  const matches = status.accounts?.filter(a => a.accountId.trim() && (pin !== undefined
    ? a.accountId === pin
    : !a.explicitOnly && (!implicitOnly || a.implicit))) ?? [];
  if (!matches.length) excluded.push(status.id === 'opencode'
    ? { agent: status.id, reason: 'account-mismatch', detail: openCodeMessage('opencode_account') }
    : { agent: status.id, ...(pin !== undefined ? { accountId: pin } : {}),
      reason: 'account-mismatch', detail: `Account ${pin ?? 'catalog'} unavailable for ${model.id}.` });
  const available = [];
  for (const account of matches) {
    if (requiresImageAttachment && account.supportsImageAttachments === false) {
      excluded.push({ agent: status.id, accountId: account.accountId, reason: 'missing-capability',
        detail: `${status.label} cannot deliver image attachments on this account. Select a compatible account or omit imagePaths.` });
      continue;
    }
    let detail: string | undefined;
    const advertisedEfforts = account.modelEfforts?.[model.id];
    if (account.unsupportedModels?.includes(model.id) || (account.modelsComplete && !account.models?.includes(model.id))) {
      detail = `${account.accountId} does not advertise ${model.id}.`;
    } else if (model.efforts.length && advertisedEfforts && !model.efforts.some(e=>advertisedEfforts.includes(e))) {
      detail = `${account.accountId} has no supported effort for ${model.id}.`;
    } else if (requestedEffort && advertisedEfforts && !advertisedEfforts.includes(requestedEffort)) {
      detail = `${account.accountId} does not support effort "${requestedEffort}" for ${model.id}.`;
    }
    if (detail) {
      excluded.push({ agent: status.id, accountId: account.accountId, reason: 'model-mismatch', detail });
      continue;
    }
    if (!supportsImage(account)) continue;
    const namedKey = pin !== undefined && (status.id === 'opencode' || (manifest?.anonymousWithExplicitKeys && account.explicitOnly));
    const usable = account.signedIn === true || (account.signedIn === undefined &&
      (namedKey || (account.implicit && account.accountId === manifest?.implicitAccountId)));
    const quotaState = quotaForModel(manifest, model, status, account);
    if (!usable || quotaState === 'exhausted') {
      excluded.push({ agent: status.id, accountId: account.accountId,
        reason: usable ? 'account-exhausted' : 'account-mismatch',
        detail: `${account.accountId} is ${usable ? 'exhausted' : 'signed out'} for ${model.id}.` });
    } else available.push({ account, quotaState });
  }
  // Smart dispatch repeats the preview's effort at admission. Keep verified support first in both cases.
  const preference = !pin && savedEffort && savedEffort !== 'auto' && (!requestedEffort || requestedEffort === savedEffort) && model.efforts.includes(savedEffort)
    ? savedEffort : undefined;
  const effortRank = (account: AgentAccountStatus) => {
    if (!preference) return 0;
    const advertised = account.modelEfforts?.[model.id];
    return !advertised ? 1 : advertised.includes(preference) ? 2 : 0;
  };
  available.sort((a, b) => effortRank(b.account) - effortRank(a.account)
    || Number(!!b.account.preferredModels?.includes(model.id)) - Number(!!a.account.preferredModels?.includes(model.id))
    || Number(!!b.account.models?.includes(model.id)) - Number(!!a.account.models?.includes(model.id))
    || Number(!!b.account.preferred) - Number(!!a.account.preferred)
    || quotaTier(a.quotaState) - quotaTier(b.quotaState));
  const best = available[0];
  if (!best) return undefined;
  for (const other of available.slice(1)) {
    if (other.quotaState === 'warning' && quotaTier(other.quotaState) > quotaTier(best.quotaState)) excluded.push({ agent: status.id,
      accountId: other.account.accountId, reason: 'quota-avoided', detail: `Tighter quota for ${model.id}.` });
  }
  return { ...(!best.account.implicit && { accountId: best.account.accountId }), quotaState: best.quotaState };
}

/** Advertised efforts for which at least one matching account can run the model. */
export function availableModelEfforts(status:LocalAgentStatus, model:LocalAgentModelEntry, accountId?:string):string[] | undefined {
  if (!status.enabled || !status.available || (status.signedIn===false && !status.accounts?.some(a=>a.signedIn))) return;
  if (status.id === 'opencode' && (!openCodeReady(status) || !findModelInAgent(status, model.id))) return;
  const manifest = status.manifest ?? (isBuiltinLocalAgentId(status.id) ? BUILTIN_AGENT_MANIFESTS[status.id] : undefined);
  const available = (effort?:string) => {
    if (status.id === 'opencode' && !openCodeModelAvailable(status, model.id, accountId, effort)) return false;
    const choice = chooseAccount(status,model,manifest,accountId,effort,[]);
    return !!choice && choice.quotaState !== 'exhausted';
  };
  const efforts = model.efforts.filter(available);
  if (efforts.length || (!model.efforts.length && available())) return efforts;
}

type LocalEndpoint = Extract<RouteEndpoint, { channel: 'local' }>;
type LocalOption = { endpoint: LocalEndpoint; mode: LocalAgentSelectionMode; lock?: string };

export class LocalCandidatesUnavailable extends PreparationRefused {}

function rankedLocalTargets(config: LocalAgentsConfig, statuses: readonly LocalAgentStatus[],
  request: LocalAgentSelectionRequest): LocalAgentSelectionResult[] {
  const { category, requestedModel, requestedEffort, constraints } = request;
  if (constraints?.requireFreeOpenCode) throw new PreparationRefused(openCodeMessage('opencode_retired'));
  const boundary = request.writeBoundary ?? constraints?.writeMode ?? localTurnWriteBoundary(config.writePolicy, category);
  const rule = scenarioRule(request.scenarioRoutes, category);
  if (rule?.needsLocalTarget && !request.agent && !requestedModel)
    throw new PreparationRefused('Select a local agent for this legacy route in Scenario routing.');
  const participation = { agent: request.agent, rule, model: requestedModel };
  const manifestFor = (s: LocalAgentStatus) => request.manifests?.[s.id] ?? (s.manifest?.id === s.id ? s.manifest : builtinManifest(s.id));
  if (request.accountId !== undefined && !request.agent) {
    // Only an explicit model may narrow the namespace. Never use preset order,
    // automatic ranking, account health or the first matching row to break a tie.
    const owners = statuses.filter(s => s.enabled && s.available && localAgentEnabled(config, s.id, manifestFor(s)) &&
      (!requestedModel || findModelInAgent(s, requestedModel)) &&
      (s.accounts?.some(a => a.accountId === request.accountId) || manifestFor(s)?.implicitAccountId === request.accountId));
    if (new Set(owners.map(s => s.id)).size > 1)
      throw new PreparationRefused('Account ID matches multiple local agents. Specify agent explicitly.');
  }
  const declared = new Map(statuses.map(s => [s.id, manifestFor(s)]));
  const named = { agent: request.agent };
  statuses = statuses.filter(s => participatesInRoute(s.id, manifestFor(s), participation, config));
  const excluded: Exclusion[] = [];
  const options: LocalOption[] = [];
  const add = (endpoint: RouteEndpoint | undefined, mode: LocalAgentSelectionMode, lock?: string) => {
    if (endpoint?.channel === 'local') options.push({ endpoint, mode, ...(lock && {lock}) });
  };
  add(rule?.primary, 'scenario-primary', rule?.effort);
  add(rule?.fallback, 'scenario-fallback', rule?.effort);
  if (!rule?.primary && !rule?.fallback) {
    // A legacy exception cannot opt an agent back in or promote OpenCode ahead of ranked defaults.
    for (const scope of [category, '*']) {
      for (const row of config.exceptions) {
        if (row.scope !== scope || (row.agent === 'opencode' && !request.agent) ||
            !participatesInRoute(row.agent, declared.get(row.agent), named, config)) continue;
        add({ channel: 'local', agent: row.agent, model: row.model }, scope === '*' ? 'exception-agent' : 'exception-category', rule?.effort ?? row.effort);
      }
    }
  }
  const hasChain = !!(rule?.primary || rule?.fallback);
  // An explicit local agent/model can override the chain. Automatic dispatch stays within it.
  if (!hasChain || requestedModel || (request.agent && !options.some(o => o.endpoint.agent === request.agent))) {
    const defaults = statuses.filter(s => participatesInRoute(s.id, manifestFor(s), named, config)).flatMap(status => status.models.map(model => ({
      endpoint: { channel: 'local' as const, agent: status.id, model: model.id }, isDefault: !!model.isDefault,
    }))).sort((a,b) => endpointRank(category,a.endpoint) - endpointRank(category,b.endpoint)
      || Number(b.isDefault) - Number(a.isDefault));
    for (const {endpoint} of defaults) add(endpoint, endpointRank(category,endpoint) === 1000 ? 'fallback-default' : 'auto-ranked', rule?.effort);
  }
  const byId = new Map(statuses.map(s => [s.id,s]));
  const matches = requestedModel ? statuses.filter(s => (!request.agent || s.id === request.agent) && s.enabled && s.available
    && localAgentEnabled(config, s.id, manifestFor(s)) && findModelInAgent(s, requestedModel)) : [];
  if (requestedModel && matches.length > 1 && !request.accountId) throw new PreparationRefused('Requested model matched multiple local agents; specify agent explicitly.');
  const ready: LocalAgentSelectionResult[] = [];
  const seen = new Set<string>();
  for (const {endpoint, mode, lock} of options) {
    const agent = endpoint.agent;
    if (request.agent && request.agent !== agent) continue;
    const account = request.accountId ?? endpoint.accountId;
    const key = JSON.stringify([agent, endpoint.model, account]);
    if (seen.has(key)) continue;
    seen.add(key);
    const status = byId.get(agent);
    // Never let an obsolete Zen target activate a potentially billable fallback.
    if (agent === 'opencode' && (!requestedModel || requestedModel === endpoint.model) &&
        (isOpenCodeModelId(endpoint.model) || account !== undefined) &&
        !status?.models.some(m => m.id === endpoint.model && m.openCode?.origin !== 'native'))
      throw new PreparationRefused(openCodeMessage('opencode_retired'));
    const reject = (reason: Exclusion['reason'], refusal: string | Pick<Exclusion, 'detail' | 'missingOperations'>) =>
      excluded.push({ agent, model: endpoint.model, reason, ...(typeof refusal === 'string' ? { detail: refusal } : refusal) });
    if (mode === 'scenario-primary' && rule?.fallback?.channel === 'local' && rule.fallback.agent === 'opencode' &&
        !requestedModel && status?.enabled && localAgentEnabled(config, agent, manifestFor(status)) &&
        (!status.available || !status.models.length) && !confirmedUnavailable(status))
      throw new PreparationRefused('Local readiness unconfirmed. ' + agent);
    if (agent === 'opencode' && status?.enabled && !openCodeReady(status)) {
      const detail = openCodeMessage(status.code ?? 'opencode_handshake');
      if (mode === 'scenario-primary' && !confirmedUnavailable(status)) throw new PreparationRefused(detail);
      reject('unavailable', detail); continue;
    }
    if (!status || !status.available || (status.signedIn === false && !status.accounts?.some(a => a.signedIn))) {
      reject('unavailable', agent + ' is unavailable or signed out.'); continue;
    }
    if (!status.enabled || !localAgentEnabled(config, agent, manifestFor(status))) { reject('disabled', agent + ' is disabled.'); continue; }
    const match = findModelInAgent(status, endpoint.model);
    if (!match) { reject('model-mismatch', agent + ' does not advertise ' + endpoint.model); continue; }
    const explicit = requestedModel ? findModelInAgent(status, requestedModel) : undefined;
    if (requestedModel && explicit?.entry.id !== match.entry.id) continue;
    const model = match.entry;
    const login = agent === 'opencode' && nativeLoginModel(model);
    if (constraints?.requireAutomaticNativeOpenCode && !login) {
      reject('model-mismatch', 'Native OpenCode automatic selection changed.'); continue;
    }
    let nativeLogin: LocalAgentSelectionResult['nativeLogin'];
    const manifest = manifestFor(status);
    const confinedOpenCode = agent === 'opencode' && manifest?.executionBoundary === 'confined';
    if (login) {
      const named = request.agent === agent && requestedModel === model.id;
      const configured = mode === 'scenario-primary' || mode === 'scenario-fallback';
      nativeLogin = constraints?.requireAutomaticNativeOpenCode || (!named && !configured) ? 'automatic' : 'explicit';
      if (confinedOpenCode) {
        if (account !== undefined || constraints?.requireFreeOpenCode ||
            (nativeLogin === 'automatic' && !automaticParticipation('opencode', config)) ||
            (requestedEffort && !model.efforts.includes(requestedEffort)) ||
            (constraints?.requiresResume && !status.declared?.loadSession) ||
            ((constraints?.requiresImage || constraints?.requiresImageAttachment || request.scenario.image) && !model.imageInput) ||
            (constraints?.requiresWorktree && boundary !== 'worktree')) {
          reject('missing-capability', openCodeMessage('opencode_denied')); continue;
        }
      } else if (account !== undefined || constraints?.requireFreeOpenCode ||
          (nativeLogin === 'automatic' && !automaticParticipation('opencode', config)) ||
          (boundary !== 'read-only' && (!openCodeWriteAllowed(config, boundary) || !model.openCode?.workspaceTool ||
            !status.declared?.httpMcp || (request.openCodeUse && request.openCodeUse !== 'resume'))) ||
          (request.openCodeUse === 'context' && !model.openCode?.workspaceTool) || (request.openCodeUse && !named) ||
          (requestedEffort && !model.efforts.includes(requestedEffort)) || constraints?.requiresMcpBridge || (constraints?.requiresResume && !status.declared?.loadSession) ||
          constraints?.requiresImageAttachment || ((constraints?.requiresImage || request.scenario.image) &&
            (request.openCodeUse !== 'image' || !model.imageInput || !status.declared?.image || boundary !== 'read-only' ||
              constraints?.requiresResume || requestedEffort)) ||
          constraints?.requiresAdditionalReadRoots || (constraints?.requiresWorktree && boundary !== 'worktree')) {
        reject('missing-capability', openCodeMessage('opencode_denied')); continue;
      }
    } else if (agent === 'opencode') {
      if (request.openCodeUse === 'edit' && (!allowedOpenCodeModel(model.id) || account !== undefined || requestedEffort)) {
        reject('missing-capability', openCodeMessage('opencode_denied'));
        continue;
      }
      const configured = mode === 'scenario-primary' || mode === 'scenario-fallback';
      const automatic = constraints?.requireFreeOpenCode || (!configured && !request.agent);
      if (automatic && (!automaticParticipation(agent, config) || account !== undefined || !automaticOpenCodeModel(model))) {
        reject('model-mismatch', model.id + ' is not eligible for automatic OpenCode routing. Automatic Zen routing requires a verified free anonymous model.');
        continue;
      }
      const legacy = !model.openCode && openCodeAnonymous(model) && !status.models.some(m => m.openCode);
      if (!legacy && model.openCode?.price !== 'free' &&
          !openCodePairMatches(account, model.id, request.accountId, requestedModel, configured ? rule : undefined)) {
        reject('model-mismatch', model.id + ' requires an explicit model selection (price: ' + (model.openCode?.price ?? 'unknown') + ').');
        continue;
      }
      if ((constraints?.requiresMcpBridge || request.openCodeUse === 'skill' || request.openCodeUse === 'context') &&
          ((request.openCodeUse === 'context' && account !== undefined) || !openCodeSupportsMcp(status, model.id, account))) {
        reject('missing-capability', openCodeMessage('opencode_denied'));
        continue;
      }
    }
    // Naming a model must not append an unpinned copy of a configured endpoint.
    if (requestedModel && (mode === 'auto-ranked' || mode === 'fallback-default') &&
        [rule?.primary, rule?.fallback].some(e => e?.channel === 'local' && e.agent === agent && e.accountId &&
          findModelInAgent(status, e.model)?.entry === model)) continue;
    const advertised = request.manifests?.[agent] ?? status.manifest;
    // A read-only projection belongs to the authenticated workspace-capable
    // model, not to every model sharing a CLI or a text/image-only grant.
    const canQuery = agent !== 'opencode' || confinedOpenCode || (login && status.declared?.httpMcp && model.openCode?.workspaceTool &&
      request.openCodeUse !== 'image' && request.openCodeUse !== 'edit');
    const native = agent === 'opencode' && !confinedOpenCode && openCodeWriteAllowed(config, boundary);
    if (native && !login && (!automaticOpenCodeModel(model) || !model.openCode?.nativeChat)) {
      reject('missing-capability', 'OpenCode edits require a signed-in model with tools.'); continue;
    }
    if (native && (account !== undefined || constraints?.requiresMcpBridge || constraints?.requiresImage ||
        (!login && boundary === 'workspace-write' && constraints?.requiresResume))) {
      reject('missing-capability', 'OpenCode native writes require a text turn without external tools.'); continue;
    }
    const routeManifest = native ? openCodeNativeManifest(manifest) : manifest;
    const operations = confinedOpenCode
      ? (routeManifest?.workspaceOperations ?? advertised?.workspaceOperations)
      : native ? routeManifest?.workspaceOperations : !canQuery ? undefined
      : agent !== 'opencode' ? advertised?.workspaceOperations
      : openCodeReadOperations(advertised, status);
    if (agent === 'opencode' && !confinedOpenCode && boundary === 'read-only' && constraints?.requiresShell &&
        request.openCodeUse && request.openCodeUse !== 'resume') {
      reject('missing-capability', 'OpenCode requiresShell needs a standalone read-only workspace turn.'); continue;
    }
    const missing = executorRefusal(agent, routeManifest, boundary, constraints, native)
      ?? unavailableOperations(agent, operations, boundary === 'read-only', request.approvalPolicy === 'file-only', constraints)
      ?? manifestRefusal(routeManifest, constraints, status);
    if (missing) { reject('missing-capability', missing); continue; }
    if (requestedEffort && explicit?.impliedEffort && requestedEffort !== explicit.impliedEffort)
      throw new PreparationRefused('Requested effort conflicts with model variant.');
    const override = requestedEffort ?? explicit?.impliedEffort;
    const firstAccountExclusion = excluded.length;
    const choice = chooseAccount(status, model, manifest, account, override, excluded, constraints?.requiresImageAttachment,
      rule?.effort, request.implicitOnly, !!(constraints?.requiresImageAttachment || constraints?.requiresImage || request.scenario.image));
    for (let i = firstAccountExclusion; i < excluded.length; i++) excluded[i]!.model = model.id;
    if (!choice) continue;
    if (native && choice.accountId !== undefined) {
      reject('account-mismatch', 'OpenCode writes cannot use an account binding.'); continue;
    }
    if (choice.quotaState === 'exhausted') { reject('account-exhausted', agent + '/' + model.id + ' is exhausted.'); continue; }
    const accountEfforts = status.accounts?.find(a => choice.accountId === undefined ? a.implicit : a.accountId === choice.accountId)?.modelEfforts?.[model.id];
    const efforts = accountEfforts ? model.efforts.filter(e => accountEfforts.includes(e)) : model.efforts;
    if (override && !efforts.includes(override)) { reject('model-mismatch', 'Requested effort "' + override + '" is not supported by ' + model.id); continue; }
    // A legacy continuation or tool grant may have no selected variant.
    // Do not invent one on those paths. Explicit tiers still require ACP confirmation.
    const keepDefault = agent === 'opencode' && !override && ((login && !request.difficulty && (!lock || lock === 'auto')) || request.openCodeUse === 'edit' ||
      ((request.openCodeUse || constraints?.requiresMcpBridge) && !request.difficulty && (!lock || lock === 'auto')));
    let effort;
    try {
      effort = keepDefault ? undefined : selectedModelEffort(model.id, efforts, category, request.scenario.depth, request.difficulty,
        request.effortProfile, lock ?? match.impliedEffort, override);
    } catch (error) {
      if (!ready.length || !(error instanceof IncompatibleEffortProfile)) throw error;
      continue;
    }
    if (!keepDefault && !effort && (efforts.length || (model.cliModelByEffort && !efforts.length))) { reject('model-mismatch', model.id + ' has no eligible effort.'); continue; }
    if (agent === 'opencode' && effort && !openCodeModelAvailable(status, model.id, choice.accountId, effort)) {
      reject('model-mismatch', openCodeMessage('opencode_model'));
      continue;
    }
    const selectionMode = requestedModel || requestedEffort ? 'requested-once' : mode;
    const saved = rule?.effort;
    const chosen = {agent, label: status.label, model: model.id, ...choice, ...(effort && {effort}),
      ...(!override && saved && saved !== 'auto' && effort !== saved && { unavailableEffort: saved })};
    const result = { agent, model: model.id, ...(nativeLogin && { nativeLogin }), ...(account && {accountPinned:true}), ...(effort && {effort}), ...(choice.accountId && {accountId: choice.accountId}),
      ...resolveCliModelInvocation(model, effort), selectionMode,
      explanation: {selectionMode, chosen, excluded, summary: routeSummary(chosen,selectionMode)} };
    if (mode !== 'auto-ranked' && mode !== 'fallback-default' || requestedModel) return [result];
    ready.push(result);
  }
  if (ready.length) {
    const candidates = ready.map(result => ({endpoint:{channel:'local' as const,agent:result.agent,model:result.model},effort:result.effort,result}));
    const {ordered,reason,basis,coverage} = benchmarkOrder(candidates,request.benchmarks ?? [],category,request.scenario.workload);
    const first = ordered[0]!.result;
    first.basis = basis;
    if (reason) first.comparison = reason;
    first.explanation.summary += ' · ' + basisCopy[basis].en + (reason ? ' · '+reason : '');
    if (coverage) {
      first.explanation.benchmarkCoverage = coverage;
      first.explanation.summary += ` · ${coverage.matched}/${coverage.eligible} eligible combinations measured`;
    }
    return ordered.map(c=>c.result);
  }
  const reasons = [...new Set(excluded.map(e => e.detail))].join(' ');
  if (requestedModel && !matches.length) {
    if (request.agent === 'opencode') {
      const status = byId.get('opencode');
      const Refusal = status && (openCodeReady(status) || confirmedUnavailable(status)) ? LocalCandidatesUnavailable : PreparationRefused;
      throw new Refusal(openCodeMessage(status?.code ?? 'opencode_model'));
    }
    const executor = request.agent ? ' on ' + formatLocalAgentLabel(request.agent, byId.get(request.agent)?.label) : '';
    throw new PreparationRefused([`Requested model "${requestedModel}" is not available${executor}.`, reasons].filter(Boolean).join(' '));
  }
  const inconclusive = statuses.some(s => s.enabled && localAgentEnabled(config, s.id, manifestFor(s)) && (!request.agent || request.agent === s.id)
    && (!s.available || !s.models.length || (s.id === 'opencode' && !openCodeReady(s))) && !confirmedUnavailable(s));
  if (inconclusive) throw new PreparationRefused('Local readiness unconfirmed. '+reasons);
  throw new LocalCandidatesUnavailable(reasons || 'No enabled local agent is ready.');
}

export function selectLocalAgentTarget(config: LocalAgentsConfig, statuses: readonly LocalAgentStatus[],
  request: LocalAgentSelectionRequest): LocalAgentSelectionResult {
  return rankedLocalTargets(config,statuses,request)[0]!;
}

export function routeSummary(chosen: RouteDecisionExplanation['chosen'], mode: LocalAgentSelectionMode): string {
  const fallback = chosen.unavailableEffort
    ? ` · saved effort "${chosen.unavailableEffort}" unavailable on this route, using ${chosen.effort ?? 'model default'}` : '';
  return `${mode}: ${chosen.label} · ${chosen.model}${chosen.effort ? ' (' + chosen.effort + ')' : ''}${chosen.accountId ? ' · account ' + chosen.accountId : ''} · quota ${chosen.quotaState}${fallback}`;
}

export function previewWorkload(group:string): Scenario['workload'] {
  if (group === 'debugging-qa') return 'terminal';
  if (group === 'engineering') return 'repository-code';
  return 'general';
}
interface PreviewCandidate {
  endpoint: RouteEndpoint;
  effort?: string | undefined;
  basis: SelectionBasis;
  comparison?: string | undefined;
  benchmarkCoverage?: BenchmarkCoverage | undefined;
}
export interface ScenarioPreview {
  primary?: PreviewCandidate;
  fallback?: PreviewCandidate;
  blocked?: string;
}
export function scenarioPreviews(statuses: readonly LocalAgentStatus[], _legacyCatalog?: unknown,
  config = createDefaultLocalAgentsConfig(), benchmarks: readonly Measurement[] = [], profile?: EffortProfile,
  routes?: Record<string,ScenarioRouteRule>, localError?:string): Record<string,ScenarioPreview> {
  const owner = (e: RouteEndpoint) => e.channel === 'local' ? 'local:' + e.agent : 'dsh:' + e.provider;
  function preview(group: typeof SCENARIO_GROUPS[number]): ScenarioPreview {
    // For mixed groups like scout-quick (['scout', 'quick', 'unspecified']),
    // check needsLocalTarget across all member categories and evaluate against a
    // writable member if any exists so worktree policy doesn't recommend a read-only route.
    const category = group.categories.find(cat => !(LOCAL_AGENT_READ_ONLY_CATEGORIES as readonly string[]).includes(cat)) ?? group.categories[0]!;
    if (group.categories.some(cat => scenarioRule(routes, cat)?.needsLocalTarget)) {
      return { blocked: 'Select a local agent for this legacy route in Scenario routing.' };
    }
    const rule = scenarioRule(routes, category) ?? scenarioRule(routes, group.categories[0]!);
    const lock = rule?.effort;
    const scenario:Scenario = {workload:previewWorkload(group.id),depth:'routine',focus:'none',image:false,minContextTokens:0};
    const ranked:PreviewCandidate[] = [];
    try {
      if (localError) throw new PreparationRefused(localError);
      const writeBoundary=localTurnWriteBoundary(config.writePolicy,category);
      const local = rankedLocalTargets(config,statuses,{category,scenario,benchmarks,
        ...(writeBoundary === 'worktree' && {constraints:{requiresWorktree:true}}),
        writeBoundary,
        ...(profile && {effortProfile:profile}),
        ...(lock && {scenarioRoutes:{[category]:{effort:lock}}})});
      for (const choice of local) ranked.push({endpoint:{channel:'local',agent:choice.agent,model:choice.model},
        effort:choice.effort,basis:choice.basis ?? (['auto-ranked','fallback-default'].includes(choice.selectionMode) ? 'preset' : 'configured'),
        comparison:choice.comparison,benchmarkCoverage:choice.explanation.benchmarkCoverage});
    } catch (error) {
      if (error instanceof LocalCandidatesUnavailable) return {};
      if (!(error instanceof PreparationRefused)) throw error;
      return {blocked:error.message};
    }
    const primary=ranked[0];
    if (!primary) return {};
    const fallback=ranked.find(c=>c.endpoint.channel===primary.endpoint.channel && owner(c.endpoint)!==owner(primary.endpoint)) ?? ranked[1];
    return {primary,...(fallback && {fallback})};
  }
  return Object.fromEntries(SCENARIO_GROUPS.map(g=>[g.id,preview(g)]));
}

export function recommendScenarioRoutes(...args:Parameters<typeof scenarioPreviews>): Record<string,ScenarioRouteRule> {
  return Object.fromEntries(Object.entries(scenarioPreviews(...args)).map(([id,{primary,fallback}]) =>
    [id,{...(primary && {primary:primary.endpoint}),...(fallback && {fallback:fallback.endpoint})}]));
}

export function localAgentWritePolicySummary(writePolicy: LocalAgentWritePolicy): string {
  if (writePolicy === 'workspace-write') return 'Workspace writes enabled. Code review and scout default to read-only. Use worktree: true for isolated edits.';
  if (writePolicy === 'worktree') return 'Use isolated Git worktrees for edits. Code review and scout default to read-only.';
  return 'Read-only by default. Use worktree: true for isolated edits.';
}

export function buildLocalAgentsGuidance(config: LocalAgentsConfig, agents: readonly LocalAgentId[]): string {
  if (!agents.length) return '';
  return [
    'Configured local agents: ' + agents.join(', ') + '. Omit agent and model for automatic routing. Respect explicit choices.',
    localAgentWritePolicySummary(config.writePolicy),
    ...(agents.includes('agy') ? [agyDispatchGuidance] : []),
    'Runs are background by default. Do independent work first. Rely on completion notices. Do not poll.',
    'Use runId and turn for local_agent_result or local_agent_cancel. Continue the same run via resume_run_id. Never retry an uncertain submission.',
  ].join('\n');
}
