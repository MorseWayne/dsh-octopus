import { atlasForRoute } from './capability-atlas.ts';
import { BUILTIN_IDS, CUSTOM_ID_PATTERN, isBuiltinId } from './categories.ts';
import { PreparationRefused } from './dispatch-receipt.ts';
import { HOST_TOOL_NAME_RE, MAX_ALLOWED_HOST_TOOLS, type LocalAgentHostCapabilitiesConfig } from './host-tool-policy.ts';
import { MODEL_BENCHMARKS, MODEL_EVIDENCE, type ModelEvidence, type PublicModelBenchmark } from './model-evidence.ts';
import { tupleKey, type Candidate, type LiveCapability, type RankingPolicy, type Scenario } from './reviewed-routing.ts';
import { rankSmartCandidates, smartCardsForRoute } from './smart-evidence.ts';

export * from './host-tool-policy.ts';

export const LOCAL_AGENT_IDS = Object.freeze(['codex', 'agy'] as const);
export type LocalAgentId = typeof LOCAL_AGENT_IDS[number];

export const LOCAL_AGENT_PRIORITIES = Object.freeze(['dsh-first', 'local-first'] as const);
export type LocalAgentPriority = typeof LOCAL_AGENT_PRIORITIES[number];

export const LOCAL_AGENT_WRITE_POLICIES = Object.freeze(['read-only', 'worktree', 'workspace-write'] as const);
export type LocalAgentWritePolicy = typeof LOCAL_AGENT_WRITE_POLICIES[number];

/** Built-in read-only categories that remain read-only under the automatic `worktree` write policy unless `worktree: true` is passed explicitly. */
export const LOCAL_AGENT_READ_ONLY_CATEGORIES = Object.freeze(['code-review', 'scout'] as const);

export const LOCAL_AGENT_STATUS_PATH = 'api/team-router/local-agents/status';
export const LOCAL_AGENT_STATUS_TTL_MS = 5 * 60_000;
export const LOCAL_AGENT_DEFAULT_TIMEOUT_SECONDS = 600;
export const LOCAL_AGENT_MIN_TIMEOUT_SECONDS = 30;
export const LOCAL_AGENT_MAX_TIMEOUT_SECONDS = 3600;
export const MAX_LOCAL_AGENT_EXCEPTIONS = 64;
export const MAX_WORKTREE_SHARED_DIRS = 32;
export const MAX_WORKTREE_SETUP_COMMAND_CHARS = 1024;

export const LOCAL_AGENT_LABELS: Readonly<Record<LocalAgentId, string>> = Object.freeze({
  codex: 'Codex CLI',
  agy: 'Antigravity (AGY)',
});

/** Maps each local CLI agent to the closest canonical channel provider in capability-atlas / model-evidence. */
export const LOCAL_AGENT_ATLAS_PROVIDER: Readonly<Record<LocalAgentId, string>> = Object.freeze({
  codex: 'openai-codex',
  agy: 'antigravity-acp',
});

export interface LocalAgentEntryConfig {
  enabled: boolean;
  fastMode?: boolean;
  /** Optional explicit executable path; omitted means auto-detect. */
  command?: string;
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

export interface LocalAgentsConfig {
  /** Separate opt-in, ineffective without an executor-owned confined action. */
  agyPermissionReview?: boolean;
  hostCapabilities?: LocalAgentHostCapabilitiesConfig;
  priority: LocalAgentPriority;
  agents: Record<LocalAgentId, LocalAgentEntryConfig>;
  exceptions: LocalAgentException[];
  /** Legacy boolean kept synchronized with `writePolicy === 'workspace-write'` for backwards compatibility. */
  allowWrite: boolean;
  /** Three-tier write policy: read-only (default), automatic isolated Git worktree, or direct workspace-write. */
  writePolicy?: LocalAgentWritePolicy;
  timeoutSeconds: number;
  /** Optional repository-relative gitignored directories to symlink into new isolated worktrees (e.g. node_modules, .cache). */
  worktreeSharedDirs?: string[];
  /** Optional setup command executed inside newly created isolated worktrees. */
  worktreeSetupCommand?: string;
}

export interface LocalAgentModelEntry {
  id: string;
  label: string;
  efforts: string[];
  defaultEffort?: string;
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

export function localDiscoveryKey(config: LocalAgentsConfig): string {
  return JSON.stringify(LOCAL_AGENT_IDS.map(id => [config.agents[id].enabled, config.agents[id].command ?? '']));
}

export function isLocalAgentId(value: unknown): value is LocalAgentId {
  return value === 'codex' || value === 'agy';
}

export function isLocalAgentPriority(value: unknown): value is LocalAgentPriority {
  return value === 'dsh-first' || value === 'local-first';
}

export function isLocalAgentWritePolicy(value: unknown): value is LocalAgentWritePolicy {
  return value === 'read-only' || value === 'worktree' || value === 'workspace-write';
}

export function effectiveLocalAgentWritePolicy(
  config: Pick<LocalAgentsConfig, 'writePolicy' | 'allowWrite'> | undefined,
): LocalAgentWritePolicy {
  if (config?.writePolicy && isLocalAgentWritePolicy(config.writePolicy)) {
    return config.writePolicy;
  }
  return config?.allowWrite === true ? 'workspace-write' : 'read-only';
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

export function createDefaultLocalAgentsConfig(): LocalAgentsConfig {
  return {
    priority: 'dsh-first',
    agents: {
      codex: { enabled: true },
      agy: { enabled: true },
    },
    exceptions: [],
    allowWrite: false,
    writePolicy: 'read-only',
    timeoutSeconds: LOCAL_AGENT_DEFAULT_TIMEOUT_SECONDS,
  };
}

export function effectiveLocalAgentsConfig(localAgents: LocalAgentsConfig | undefined): LocalAgentsConfig {
  return localAgents ?? createDefaultLocalAgentsConfig();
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

function ownRecord(value: unknown, path: string, allowed: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(path, 'must be a plain object');
  const proto = Object.getPrototypeOf(value);
  if (proto !== null && proto !== Object.prototype) fail(path, 'must be a plain object');
  const out: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string') fail(path, 'symbol fields are not allowed');
    if (UNSAFE_KEYS.has(key)) fail(path, `unsafe key ${JSON.stringify(key)}`);
    if (!allowed.includes(key)) fail(`${path}.${key}`, 'unknown field');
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
    names.add(name);
  }
  return {
    enabled: flag('enabled'), mnemonReadOnly: flag('mnemonReadOnly'), skills: flag('skills'),
    readOnlyHelpers: flag('readOnlyHelpers'), allowWhitelistInReadOnly: flag('allowWhitelistInReadOnly'),
    allowedTools: [...names].sort(),
  };
}

export function parseLocalAgentsConfig(input: unknown, basePath = 'routing.localAgents'): LocalAgentsConfig {
  const src = ownRecord(input, basePath, [
    'agyPermissionReview',
    'hostCapabilities',
    'priority',
    'agents',
    'exceptions',
    'allowWrite',
    'writePolicy',
    'timeoutSeconds',
    'worktreeSharedDirs',
    'worktreeSetupCommand',
  ]);
  const defaults = createDefaultLocalAgentsConfig();
  if (Object.hasOwn(src, 'agyPermissionReview') && typeof src.agyPermissionReview !== 'boolean') {
    fail(`${basePath}.agyPermissionReview`, 'must be a boolean');
  }

  let priority: LocalAgentPriority = defaults.priority;
  if (Object.hasOwn(src, 'priority')) {
    if (!isLocalAgentPriority(src.priority)) fail(`${basePath}.priority`, `expected ${LOCAL_AGENT_PRIORITIES.join(' or ')}`);
    priority = src.priority;
  }

  const agents: Record<LocalAgentId, LocalAgentEntryConfig> = {
    codex: { ...defaults.agents.codex },
    agy: { ...defaults.agents.agy },
  };
  if (Object.hasOwn(src, 'agents')) {
    const rawAgents = ownRecord(src.agents, `${basePath}.agents`, LOCAL_AGENT_IDS);
    for (const id of LOCAL_AGENT_IDS) {
      if (!Object.hasOwn(rawAgents, id)) continue;
      const entryPath = `${basePath}.agents.${id}`;
      const entry = ownRecord(rawAgents[id], entryPath, ['enabled', 'command', 'fastMode']);
      if (typeof entry.enabled !== 'boolean') fail(`${entryPath}.enabled`, 'must be a boolean');
      const parsed: LocalAgentEntryConfig = { enabled: entry.enabled };
      if (Object.hasOwn(entry, 'fastMode')) {
        if (typeof entry.fastMode !== 'boolean') fail(`${entryPath}.fastMode`, 'must be a boolean');
        parsed.fastMode = entry.fastMode;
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
      if (!isLocalAgentId(row.agent)) fail(`${rowPath}.agent`, `expected ${LOCAL_AGENT_IDS.join(' or ')}`);
      const scope = parseScope(row.scope, `${rowPath}.scope`);
      const model = cleanText(row.model, 128, `${rowPath}.model`);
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

  let allowWrite = defaults.allowWrite;
  if (Object.hasOwn(src, 'allowWrite')) {
    if (typeof src.allowWrite !== 'boolean') fail(`${basePath}.allowWrite`, 'must be a boolean');
    allowWrite = src.allowWrite;
  }

  let writePolicy: LocalAgentWritePolicy = allowWrite ? 'workspace-write' : 'read-only';
  if (Object.hasOwn(src, 'writePolicy') && src.writePolicy !== undefined) {
    if (!isLocalAgentWritePolicy(src.writePolicy)) {
      fail(`${basePath}.writePolicy`, `expected ${LOCAL_AGENT_WRITE_POLICIES.join(', ')}`);
    }
    writePolicy = src.writePolicy;
    allowWrite = writePolicy === 'workspace-write';
  }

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
    if (dirs.length > 0) worktreeSharedDirs = dirs;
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

  return {
    priority,
    ...(typeof src.agyPermissionReview === 'boolean' ? { agyPermissionReview: src.agyPermissionReview } : {}),
    ...(Object.hasOwn(src, 'hostCapabilities') ? { hostCapabilities: parseHostCapabilities(src.hostCapabilities, `${basePath}.hostCapabilities`) } : {}),
    agents,
    exceptions,
    allowWrite,
    writePolicy,
    timeoutSeconds,
    ...(worktreeSharedDirs ? { worktreeSharedDirs } : {}),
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
      ...(imageInput ? { imageInput: true } : {}),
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
  if (entry.efforts.length === 0) return undefined;
  const preferred = depth === 'complex'
    ? ['high', 'xhigh', 'medium', 'max', 'low']
    : ['medium', 'high', 'low', 'xhigh'];
  for (const level of preferred) {
    if (entry.efforts.includes(level)) return level;
  }
  return entry.defaultEffort ?? entry.efforts[0];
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
  | 'requested-once'
  | 'exception-category'
  | 'exception-agent'
  | 'auto-ranked'
  | 'fallback-default';

export interface LocalAgentSelectionRequest {
  /** Explicit local agent requested by the user/caller; omitted means auto-choose across enabled ready local agents. */
  agent?: LocalAgentId;
  /** Active category ID (builtin or custom). */
  category: string;
  /** Scenario attributes shared with smart routing. */
  scenario: Scenario;
  /** Optimization priority inherited from Routing settings. */
  priority: RankingPolicy['priority'];
  /** Optional one-time model override explicitly named by the user. */
  requestedModel?: string;
  /** Optional one-time reasoning effort override explicitly named by the user. */
  requestedEffort?: string;
}

export interface LocalAgentCandidateRef {
  agent: LocalAgentId;
  entry: LocalAgentModelEntry;
  effort?: string;
}

export interface LocalAgentSelectionResult {
  agent: LocalAgentId;
  model: string;
  effort?: string;
  cliModel: string;
  cliEffort?: string;
  selectionMode: LocalAgentSelectionMode;
  candidates?: readonly Candidate[];
  candidateMap?: ReadonlyMap<string, LocalAgentCandidateRef>;
  quotaAvoidedAgents?: readonly LocalAgentId[];
}

export function findModelInAgent(status: LocalAgentStatus, modelQuery: string): { entry: LocalAgentModelEntry; impliedEffort?: string } | undefined {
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

function buildResult(
  agent: LocalAgentId,
  entry: LocalAgentModelEntry,
  effort: string | undefined,
  selectionMode: LocalAgentSelectionMode,
  extras?: Pick<LocalAgentSelectionResult, 'candidates' | 'candidateMap' | 'quotaAvoidedAgents'>,
): LocalAgentSelectionResult {
  const { cliModel, cliEffort } = resolveCliModelInvocation(entry, effort);
  return {
    agent,
    model: entry.id,
    ...(effort ? { effort } : {}),
    cliModel,
    ...(cliEffort ? { cliEffort } : {}),
    selectionMode,
    ...extras,
  };
}

function validateExceptionAgainstStatus(
  exception: LocalAgentException,
  status: LocalAgentStatus,
  depth: 'routine' | 'complex',
): { entry: LocalAgentModelEntry; effort?: string } {
  const matched = findModelInAgent(status, exception.model);
  if (!matched) {
    throw new PreparationRefused(
      `Local agent exception for ${status.label} (${exception.scope}) specifies model "${exception.model}", which is not in the live available model list. Update or remove that exception in Local Agents settings.`,
    );
  }
  const effort = exception.effort ?? matched.impliedEffort ?? pickEffortForDepth(matched.entry, depth);
  if (effort !== undefined && matched.entry.efforts.length > 0 && !matched.entry.efforts.includes(effort)) {
    throw new PreparationRefused(
      `Local agent exception for ${status.label} (${exception.scope}) specifies effort "${effort}" for "${matched.entry.id}", which is not advertised live (${matched.entry.efforts.join(', ')}).`,
    );
  }
  return { entry: matched.entry, ...(effort !== undefined ? { effort } : {}) };
}

function rankPoolAcrossLocalAgents(
  entries: ReadonlyArray<{ agent: LocalAgentId; entry: LocalAgentModelEntry; allowedEfforts?: readonly string[] }>,
  priority: RankingPolicy['priority'],
  categoryForRank: string,
  scenario: Scenario,
  baseEvidence: readonly ModelEvidence[],
  benchmarks: readonly PublicModelBenchmark[],
): { ranked: Candidate[]; map: Map<string, LocalAgentCandidateRef> } {
  const cards: ModelEvidence[] = [];
  const caps = new Map<string, LiveCapability>();
  const map = new Map<string, LocalAgentCandidateRef>();

  for (const { agent, entry, allowedEfforts } of entries) {
    const atlasProvider = LOCAL_AGENT_ATLAS_PROVIDER[agent];
    const localProvider = `local:${agent}`;
    const rawEfforts = allowedEfforts
      ? allowedEfforts.filter(e => entry.efforts.length === 0 || entry.efforts.includes(e))
      : entry.efforts.length > 0 ? entry.efforts : ['default'];
    // Exclude experimental CLI-only 'ultra' from automatic benchmark matching unless explicitly requested.
    const liveEfforts = rawEfforts.filter(e => e !== 'ultra');
    if (liveEfforts.length === 0) continue;

    const routeCards = smartCardsForRoute(atlasProvider, entry.id, liveEfforts, baseEvidence, benchmarks);
    const atlas = atlasForRoute(atlasProvider, entry.id);
    for (const card of routeCards) {
      if (card.retired) continue;
      const localCard: ModelEvidence = { ...card, provider: localProvider };
      const key = tupleKey(localCard);
      if (caps.has(key)) continue;
      caps.set(key, {
        efforts: liveEfforts,
        image: entry.imageInput === true || atlas?.image === true,
        contextTokens: card.contextTokens ?? atlas?.context ?? null,
      });
      cards.push(localCard);
      map.set(key, {
        agent,
        entry,
        ...(entry.efforts.length > 0 && entry.efforts.includes(card.effort) ? { effort: card.effort } : {}),
      });
    }
  }

  const ranked = rankSmartCandidates(cards, caps, { priority }, categoryForRank, scenario);
  return { ranked, map };
}

/**
 * Selects a concrete local CLI agent, model, and reasoning effort using a strict 4-tier hierarchy:
 * 1. Explicit one-time request (requestedModel / requestedEffort)
 * 2. Exact category exception rule (agent + category)
 * 3. Agent-wide exception rule (agent + '*')
 * 4. Automatic capability-library ranking (reusing smart-evidence) with deterministic fallback.
 */
export function selectLocalAgentTarget(
  config: LocalAgentsConfig,
  statuses: readonly LocalAgentStatus[],
  request: LocalAgentSelectionRequest,
  dependencies?: { cards?: readonly ModelEvidence[]; benchmarks?: readonly PublicModelBenchmark[] },
): LocalAgentSelectionResult {
  const baseCards = dependencies?.cards ?? MODEL_EVIDENCE;
  const baseBenchmarks = dependencies?.benchmarks ?? MODEL_BENCHMARKS;
  const categoryForRank = isBuiltinId(request.category) ? request.category : 'custom';

  const statusById = new Map<LocalAgentId, LocalAgentStatus>(statuses.map(s => [s.id, s]));
  let eligible: LocalAgentStatus[];
  let quotaAvoidedAgents: LocalAgentId[] = [];

  if (request.agent) {
    const cfg = config.agents[request.agent];
    if (!cfg.enabled) {
      throw new PreparationRefused(`Local agent ${LOCAL_AGENT_LABELS[request.agent]} is disabled in Local Agents settings. No fallback to another agent was attempted.`);
    }
    const status = statusById.get(request.agent);
    if (!status || !status.available) {
      const detail = status?.error ? ` (${status.error})` : '';
      throw new PreparationRefused(`Local agent ${LOCAL_AGENT_LABELS[request.agent]} is currently unavailable${detail}. No fallback to another agent was attempted.`);
    }
    if (status.models.length === 0) {
      throw new PreparationRefused(`Local agent ${LOCAL_AGENT_LABELS[request.agent]} reported no available models. Check its login status and try refreshing.`);
    }
    eligible = [status];
  } else {
    eligible = LOCAL_AGENT_IDS
      .filter(id => config.agents[id].enabled)
      .map(id => statusById.get(id))
      .filter((s): s is LocalAgentStatus => Boolean(s && s.available && s.models.length > 0));
    if (eligible.length === 0) {
      throw new PreparationRefused('No enabled local CLI agent (Codex or AGY) is currently ready with available models.');
    }
    if (!request.requestedModel && eligible.length > 1) {
      const minTier = Math.min(...eligible.map(s => localAgentQuotaTier(s.quota)));
      const healthier = eligible.filter(s => localAgentQuotaTier(s.quota) === minTier);
      const imageSatisfied = !request.scenario.image || healthier.some(s => s.models.some(m => m.imageInput === true));
      if (healthier.length > 0 && healthier.length < eligible.length && imageSatisfied) {
        quotaAvoidedAgents = eligible.filter(s => !healthier.includes(s)).map(s => s.id);
        eligible = healthier;
      }
    }
  }
  const quotaExtras = quotaAvoidedAgents.length > 0 ? { quotaAvoidedAgents } : undefined;

  // Tier 1: Explicit one-time model override
  if (request.requestedModel) {
    const matches: Array<{ status: LocalAgentStatus; entry: LocalAgentModelEntry; impliedEffort?: string }> = [];
    for (const status of eligible) {
      const found = findModelInAgent(status, request.requestedModel);
      if (found) matches.push({ status, ...found });
    }
    if (matches.length === 0) {
      const scopeLabel = request.agent ? LOCAL_AGENT_LABELS[request.agent] : 'any ready local agent';
      throw new PreparationRefused(`Requested model "${request.requestedModel}" is not available on ${scopeLabel}.`);
    }
    if (matches.length > 1) {
      throw new PreparationRefused(`Requested model "${request.requestedModel}" matched multiple local agents (${matches.map(m => m.status.id).join(', ')}); specify agent explicitly.`);
    }
    const { status, entry, impliedEffort } = matches[0]!;
    if (request.requestedEffort && impliedEffort && request.requestedEffort !== impliedEffort) {
      throw new PreparationRefused(`Requested effort "${request.requestedEffort}" conflicts with model variant "${request.requestedModel}".`);
    }
    const effort = request.requestedEffort ?? impliedEffort ?? pickEffortForDepth(entry, request.scenario.depth);
    if (effort !== undefined && entry.efforts.length > 0 && !entry.efforts.includes(effort)) {
      throw new PreparationRefused(`Requested effort "${effort}" is not supported by "${entry.id}" on ${status.label} (available: ${entry.efforts.join(', ')}).`);
    }
    return buildResult(status.id, entry, effort, 'requested-once');
  }

  const findException = (agent: LocalAgentId, scope: string) =>
    config.exceptions.find(e => e.agent === agent && e.scope === scope);

  // Tier 2: Category-specific exception rules
  const categoryExceptions = eligible
    .map(status => ({ status, rule: findException(status.id, request.category) }))
    .filter((item): item is { status: LocalAgentStatus; rule: LocalAgentException } => item.rule !== undefined);

  if (categoryExceptions.length === 1) {
    const { status, rule } = categoryExceptions[0]!;
    const resolved = validateExceptionAgainstStatus(rule, status, request.scenario.depth);
    const effort = request.requestedEffort ?? resolved.effort;
    if (effort !== undefined && resolved.entry.efforts.length > 0 && !resolved.entry.efforts.includes(effort)) {
      throw new PreparationRefused(`Requested effort "${effort}" is not supported by "${resolved.entry.id}" on ${status.label}.`);
    }
    return buildResult(status.id, resolved.entry, effort, 'exception-category', quotaExtras);
  }
  if (categoryExceptions.length > 1) {
    // Both agents define an exception for this exact category: compare only those pinned exceptions.
    const pinnedPool = categoryExceptions.map(({ status, rule }) => {
      const resolved = validateExceptionAgainstStatus(rule, status, request.scenario.depth);
      const effort = request.requestedEffort ?? resolved.effort;
      return { agent: status.id, entry: resolved.entry, ...(effort ? { allowedEfforts: [effort] } : {}) };
    });
    const { ranked, map } = rankPoolAcrossLocalAgents(pinnedPool, request.priority, categoryForRank, request.scenario, baseCards, baseBenchmarks);
    if (ranked.length > 0) {
      const top = map.get(tupleKey(ranked[0]!.card))!;
      return buildResult(top.agent, top.entry, top.effort, 'exception-category', { candidates: ranked, candidateMap: map, ...quotaExtras });
    }
    const first = pinnedPool[0]!;
    return buildResult(first.agent, first.entry, first.allowedEfforts?.[0], 'exception-category', quotaExtras);
  }

  // Tier 3: Agent-wide ('*') exception rules
  if (eligible.length === 1) {
    const status = eligible[0]!;
    const globalRule = findException(status.id, '*');
    if (globalRule) {
      const resolved = validateExceptionAgainstStatus(globalRule, status, request.scenario.depth);
      const effort = request.requestedEffort ?? resolved.effort;
      if (effort !== undefined && resolved.entry.efforts.length > 0 && !resolved.entry.efforts.includes(effort)) {
        throw new PreparationRefused(`Requested effort "${effort}" is not supported by "${resolved.entry.id}" on ${status.label}.`);
      }
      return buildResult(status.id, resolved.entry, effort, 'exception-agent', quotaExtras);
    }
  }

  // Tier 4: Automatic Plan C ranking (respecting any per-agent '*' exception as that agent's single pinned candidate)
  const poolEntries: Array<{ agent: LocalAgentId; entry: LocalAgentModelEntry; allowedEfforts?: readonly string[] }> = [];
  for (const status of eligible) {
    const globalRule = findException(status.id, '*');
    if (globalRule) {
      const resolved = validateExceptionAgainstStatus(globalRule, status, request.scenario.depth);
      const effort = request.requestedEffort ?? resolved.effort;
      poolEntries.push({ agent: status.id, entry: resolved.entry, ...(effort ? { allowedEfforts: [effort] } : {}) });
    } else {
      for (const entry of status.models) {
        if (request.requestedEffort !== undefined && entry.efforts.length > 0 && !entry.efforts.includes(request.requestedEffort)) {
          continue;
        }
        poolEntries.push({
          agent: status.id,
          entry,
          ...(request.requestedEffort !== undefined ? { allowedEfforts: [request.requestedEffort] } : {}),
        });
      }
    }
  }

  if (poolEntries.length === 0) {
    throw new PreparationRefused(`No available model supports the requested effort "${request.requestedEffort}".`);
  }

  const { ranked, map } = rankPoolAcrossLocalAgents(poolEntries, request.priority, categoryForRank, request.scenario, baseCards, baseBenchmarks);
  if (ranked.length > 0) {
    const top = map.get(tupleKey(ranked[0]!.card))!;
    return buildResult(top.agent, top.entry, top.effort, 'auto-ranked', { candidates: ranked, candidateMap: map, ...quotaExtras });
  }

  // Deterministic fallback when no live model matches capability-atlas entries (never fabricate scores).
  const preferredEntry = poolEntries.find(p => p.entry.isDefault) ?? poolEntries[0]!;
  const fallbackEffort = preferredEntry.allowedEfforts?.[0] ?? pickEffortForDepth(preferredEntry.entry, request.scenario.depth);
  return buildResult(preferredEntry.agent, preferredEntry.entry, fallbackEffort, 'fallback-default', quotaExtras);
}

/** Concise write-policy summary reused across local-first guidance and reminders. */
export function localAgentWritePolicySummary(writePolicy: LocalAgentWritePolicy): string {
  if (writePolicy === 'workspace-write') return 'workspace writes enabled; pass `worktree: true` for isolated branches';
  if (writePolicy === 'worktree') return 'auto-worktree for edits; code-review/scout stay read-only';
  return 'read-only by default; pass `worktree: true` for isolated edits';
}

/** Concise system-prompt section emitted only when at least one enabled local CLI agent is available. */
export function buildLocalAgentsGuidance(
  config: LocalAgentsConfig,
  readyAgents: readonly LocalAgentId[],
  options?: { compact?: boolean },
): string {
  if (readyAgents.length === 0) return config.priority === 'local-first' && !LOCAL_AGENT_IDS.some(id => config.agents[id].enabled)
    ? 'Local-first: all local agents are disabled in settings. Explain this before using DSH for an unnamed new task.' : '';
  const list = readyAgents.join(', ');
  const writePolicy = effectiveLocalAgentWritePolicy(config);
  const writeBoundary = writePolicy === 'workspace-write'
    ? 'Workspace writes are enabled for local agents (pass `worktree: true` for isolated Git branch edits with UI diff/merge).'
    : writePolicy === 'worktree'
      ? 'Local agents automatically use isolated Git worktree branches with UI diff/merge for non-read-only tasks (code-review and scout stay read-only; pass `worktree: false` to force read-only, or `worktree: true` to force a worktree).'
      : 'Local agents are read-only by default (pass `worktree: true` to allow safe edits in an isolated Git worktree branch with UI diff/merge; otherwise keep direct workspace edits on DSH subagents).';
  const backgroundContract = 'Local runs execute in the background by default (not DSH jobs). Completion and stall notices are reported to this session; use local_agent_result or local_agent_cancel with the runId and turn from the receipt.';
  const preflight = 'The listed CLIs are enabled candidates, not a live readiness claim. For ordinary local-first work, local_agent_delegate checks readiness. Explain a confirmed pre-start unavailability before using DSH; never switch on uncertain readiness, a started run, or an empty answer.';
  if (config.priority === 'local-first') {
    if (options?.compact) {
      return [
        `[team-router: local-agents (${list}) · local-first]`,
        writeBoundary,
        backgroundContract,
        preflight,
        'Always honor explicit user requests naming Codex, AGY, or DSH subagents directly.',
      ].join('\n');
    }
    return [
      `[team-router: local-agents (${list}) · local-first]`,
      `For unnamed new delegations, prefer \`local_agent_delegate\` (omit \`agent\` to auto-select the best ready local agent and model; runs in the background by default, supports \`worktree: true\` for isolated branch edits and \`resume_run_id\` to continue an existing thread). ${writeBoundary}`,
      backgroundContract,
      preflight,
      'Keep DSH Team board tasks (`taskId`) and conversation forks on DSH subagents. Always honor explicit user requests naming Codex, AGY, or DSH subagents directly.',
    ].join('\n');
  }
  return [
    `[team-router: local-agents (${list}) · dsh-first]`,
    `DSH subagents remain the default for unnamed delegations. Use \`local_agent_delegate\` when the user explicitly names Codex or AGY (pass \`agent\`; omit model/effort for automatic selection; runs in the background by default, supports \`worktree: true\` and \`resume_run_id\`). ${writeBoundary}`,
    backgroundContract,
  ].join('\n');
}

export function isKnownScope(scope: string, customIds: readonly string[]): boolean {
  return scope === '*' || (BUILTIN_IDS as readonly string[]).includes(scope) || customIds.includes(scope);
}
