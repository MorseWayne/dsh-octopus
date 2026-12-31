import { OCTOPUS_VERSION } from '../shared/product.ts';
import { workerUsage } from './tool-usage.ts';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { Session as InspectorSession } from 'node:inspector';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { ToolCallId } from '@deepseek-ai/dsh-llm';
import type { ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline';
import { projectToolSchema, type ToolDefinition, type ToolStep, type ToolBatchInput, type ToolBatchResult } from '@deepseek-ai/dsh-tools';
import {
  classifyShareableHostTool,
  isMnemonReadOnlyTool,
  isPresetHostTool,
  isUnshareableHostTool,
  parseMcpToolServerName,
  resolvePermittedBridgeToolNames,
  type BridgeHostCapabilitiesPolicy,
  type HostToolCatalogItem,
  type HostToolLocalizedText,
  type HostToolOriginHint,
} from '../../core/host-tool-policy.ts';
import { redactDelegatedText } from '../../core/delegation-context.ts';
import { safeSlice, type LocalPendingQuestion } from '../../core/local-agent-runs.ts';
import { sanitizeAdditionalReadRoots } from '../sandbox/path-policy.ts';
import { CoordinatorRegistry } from './coordinator-preset.ts';
import { hostToolCoverage, type AuditedRoot, type HostToolCoverage } from './reviewed-coverage.ts';
import { nativeSkillMount, verifiedToolsModule } from './host-tool-probes.ts';
import { LazyToolRegistry } from './lazy-tool-registry.ts';
import { resolveStdioBridgeInvocation } from './local-agent-stdio-bridge.ts';

export { resolveStdioBridgeInvocation };
export type { BridgeHostCapabilitiesPolicy };
export interface BridgeAcpStdioServerSpec {
  name: string;
  command: string;
  args: string[];
  env: Array<{ name: string; value: string }>;
}
export interface BridgeAcpHttpServerSpec {
  type: 'http';
  name: string;
  url: string;
  headers: Array<{ name: string; value: string }>;
}
export type BridgeAcpMcpServerSpec = BridgeAcpStdioServerSpec | BridgeAcpHttpServerSpec;
export interface BridgeSkillSummary {
  name: string;
  description: string;
  whenToUse?: string;
  source?: string;
}

type Fields = Record<string, unknown>;
export interface BridgeToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}
export interface BridgeToolSchema {
  name: string;
  description: string;
  inputSchema: Fields;
  annotations?: BridgeToolAnnotations;
}
type BridgeContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string };
interface BridgeToolResult { content: BridgeContentBlock[]; isError: boolean }
type MaybePromise<T> = T | Promise<T>;
export interface LocalAgentCapabilityBridgeOptions {
  ctx?: Context;
  agent?: Agent;
  cwd?: string;
  coverage?: HostToolCoverage;
  preparationSignal?: AbortSignal;
  executor?: string;
  policy: BridgeHostCapabilitiesPolicy;
  /** Undefined from the live reader means the turn has lost its authority. */
  livePolicy?: () => BridgeHostCapabilitiesPolicy | undefined;
  lifetime?: AbortSignal;
  readOnlyRun: boolean;
  strictReadOnly?: boolean;
  serverName?: string;
  listTools?: () => MaybePromise<readonly BridgeToolSchema[]>;
  callTool?: (name: string, args: Fields, signal: AbortSignal) => MaybePromise<BridgeToolResult>;
  originatingStep?: ToolStep;
  maxConcurrentCalls?: number;
  /** Expose built-in `ask_coordinator` tool so child agents can pause with a structured question. */
  enableAskCoordinator?: boolean;
  onAskCoordinator?: (question: LocalPendingQuestion) => MaybePromise<string | void>;
}

const GATEWAY_RESERVED = new Set(['dsh_discover_tools', 'dsh_call_tool', 'ask_coordinator']);
function shareable(name: string) {
  return !GATEWAY_RESERVED.has(name) && !isUnshareableHostTool(name) && !name.startsWith('job_');
}

function summarizeOneLine(description: string, maxChars = 160): string {
  const first = description.replace(/\r\n/g, '\n').trim().split('\n', 1)[0]?.trim() ?? '';
  return first.length > maxChars ? `${safeSlice(first, maxChars - 1)}…` : first;
}

const fnOriginCache = new WeakMap<Function, HostToolOriginHint | null>();
const dirOriginCache = new Map<string, HostToolOriginHint | null>();

const OPTIONAL_DSH_PACKAGES = new Set([
  '@deepseek-ai/dsh-timeline',
  '@deepseek-ai/dsh-feishu',
  '@deepseek-ai/dsh-wecom',
  '@deepseek-ai/dsh-dingtalk',
  '@deepseek-ai/dsh-tencent-meeting',
  '@deepseek-ai/dsh-notion',
  '@deepseek-ai/dsh-tencent-docs',
  '@deepseek-ai/dsh-linear',
  '@deepseek-ai/dsh-deepseek-chat-import',
]);
const OPTIONAL_DSH_PREFIXES = [
  '@deepseek-ai/dsh-cua',
  '@deepseek-ai/dsh-read-aloud',
  '@deepseek-ai/dsh-subagent-',
  '@deepseek-ai/dsh-experimental-',
];

function isDshBuiltinPackage(packageName: string): boolean {
  if (!packageName.startsWith('@deepseek-ai/')) return false;
  if (packageName === '@deepseek-ai/dsh-experimental-tool-worktree') return true;
  if (OPTIONAL_DSH_PACKAGES.has(packageName)) return false;
  return !OPTIONAL_DSH_PREFIXES.some(prefix => packageName.startsWith(prefix));
}

function readLocaleMeta(pkgDir: string, lang: 'en' | 'zh'): { title?: string; description?: string } {
  try {
    const file = join(pkgDir, 'locale', `${lang}.json`);
    if (!existsSync(file)) return {};
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { meta?: { title?: unknown; description?: unknown } };
    const title = typeof parsed?.meta?.title === 'string' ? summarizeOneLine(parsed.meta.title, 120) : '';
    const description = typeof parsed?.meta?.description === 'string' ? summarizeOneLine(parsed.meta.description, 160) : '';
    return {
      ...(title ? { title } : {}),
      ...(description ? { description } : {}),
    };
  } catch {
    return {};
  }
}

function resolveOriginFromDirectory(startDir: string): HostToolOriginHint | null {
  if (dirOriginCache.has(startDir)) return dirOriginCache.get(startDir) ?? null;
  let dir = startDir;
  let resolved: HostToolOriginHint | null = null;
  const visited: string[] = [];
  while (true) {
    visited.push(dir);
    if (dirOriginCache.has(dir)) {
      resolved = dirOriginCache.get(dir) ?? null;
      break;
    }
    const pkgPath = join(dir, 'package.json');
    if (existsSync(pkgPath)) {
      try {
        const manifest = JSON.parse(readFileSync(pkgPath, 'utf8')) as { name?: unknown; description?: unknown };
        const pkgName = typeof manifest?.name === 'string' ? manifest.name.trim() : '';
        if (pkgName) {
          if (pkgName === 'dsh-octopus') {
            resolved = null;
          } else if (isDshBuiltinPackage(pkgName)) {
            resolved = { kind: 'dsh-builtin' };
          } else {
            const enMeta = readLocaleMeta(dir, 'en');
            const zhMeta = readLocaleMeta(dir, 'zh');
            const manifestDesc = typeof manifest.description === 'string' ? summarizeOneLine(manifest.description, 160) : '';
            const groupTitles: HostToolLocalizedText = {
              ...(enMeta.title ? { en: enMeta.title } : {}),
              ...(zhMeta.title ? { zh: zhMeta.title } : {}),
            };
            const enDesc = enMeta.description || manifestDesc;
            const groupDescriptions: HostToolLocalizedText = {
              ...(enDesc ? { en: enDesc } : {}),
              ...(zhMeta.description ? { zh: zhMeta.description } : {}),
            };
            resolved = {
              kind: 'plugin',
              packageName: pkgName,
              ...(Object.keys(groupTitles).length > 0 ? { groupTitles } : {}),
              ...(Object.keys(groupDescriptions).length > 0 ? { groupDescriptions } : {}),
            };
          }
          break;
        }
      } catch {
        // Ignore malformed package.json and keep walking upward.
      }
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  for (const d of visited) dirOriginCache.set(d, resolved);
  return resolved;
}

function resolveOriginFromScriptUrl(scriptUrl: string | undefined): HostToolOriginHint | null {
  if (!scriptUrl) return null;
  if (scriptUrl.startsWith('cordis-dyn-')) {
    return {
      kind: 'plugin',
      packageName: 'cordis-dynamic',
      groupTitles: { en: 'Dynamic runtime scripts', zh: '动态运行脚本工具' },
      groupDescriptions: {
        en: 'Tools registered dynamically in this DSH runtime.',
        zh: '在当前 DSH 运行时通过动态脚本注册的工具。',
      },
    };
  }
  if (!scriptUrl.startsWith('file://')) return null;
  try {
    return resolveOriginFromDirectory(dirname(fileURLToPath(scriptUrl)));
  } catch {
    return null;
  }
}

interface CdpPropertyDescriptor {
  name: string;
  value?: { type?: string; objectId?: string; value?: unknown };
}
interface CdpInternalPropertyDescriptor {
  name: string;
  value?: { type?: string; objectId?: string; value?: { scriptId?: string } };
}
interface CdpGetPropertiesResult {
  result?: CdpPropertyDescriptor[];
  internalProperties?: CdpInternalPropertyDescriptor[];
}

function resolveFunctionOriginsBatch(fns: readonly Function[]): void {
  const uncached: Function[] = [];
  const seen = new Set<Function>();
  for (const fn of fns) {
    if (!fnOriginCache.has(fn) && !seen.has(fn)) {
      seen.add(fn);
      uncached.push(fn);
    }
  }
  if (uncached.length === 0) return;

  const token = `octopus_attr_${randomBytes(8).toString('hex')}`;
  const sym = Symbol(token);
  const objectGroup = token;
  const g = globalThis as Record<PropertyKey, unknown>;
  g[sym] = uncached;

  let session: InspectorSession | undefined;
  let debuggerEnabled = false;
  try {
    session = new InspectorSession();
    const scripts = new Map<string, string>();
    session.on('Debugger.scriptParsed', message => {
      const params = message?.params as { scriptId?: unknown; url?: unknown } | undefined;
      if (typeof params?.scriptId === 'string' && typeof params?.url === 'string') {
        scripts.set(params.scriptId, params.url);
      }
    });
    session.connect();

    const post = <T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): T => {
      let out: T | undefined;
      let failure: Error | null = null;
      session!.post(method, params, (err, result) => {
        failure = err;
        out = result as T;
      });
      if (failure) throw failure;
      return out as T;
    };

    post('Debugger.enable');
    debuggerEnabled = true;

    const evalRes = post<{ result?: { objectId?: string } }>('Runtime.evaluate', {
      expression: `globalThis[Object.getOwnPropertySymbols(globalThis).find(s => s.description === ${JSON.stringify(token)})]`,
      objectGroup,
    });
    const arrayObjectId = evalRes?.result?.objectId;
    if (arrayObjectId) {
      const arrayProps = post<CdpGetPropertiesResult>('Runtime.getProperties', {
        objectId: arrayObjectId,
        ownProperties: true,
      });

      const getFnProps = (objectId: string) =>
        post<CdpGetPropertiesResult>('Runtime.getProperties', { objectId, ownProperties: false });

      const unwrapBound = (objectId: string): CdpGetPropertiesResult => {
        let props = getFnProps(objectId);
        const targetId = props.internalProperties?.find(p => p.name === '[[TargetFunction]]')?.value?.objectId;
        if (targetId) props = getFnProps(targetId);
        return props;
      };

      const getOwnLocationScriptId = (props: CdpGetPropertiesResult): string | undefined =>
        props.internalProperties?.find(p => p.name === '[[FunctionLocation]]')?.value?.value?.scriptId;

      const findClosureFnObjectId = (props: CdpGetPropertiesResult, targetNames: readonly string[]): string | undefined => {
        const scopesId = props.internalProperties?.find(p => p.name === '[[Scopes]]')?.value?.objectId;
        if (!scopesId) return undefined;
        const scopes = post<CdpGetPropertiesResult>('Runtime.getProperties', { objectId: scopesId, ownProperties: true });
        for (const targetName of targetNames) {
          for (const scope of scopes.result ?? []) {
            const scopeObjId = scope.value?.objectId;
            if (!scopeObjId) continue;
            const vars = post<CdpGetPropertiesResult>('Runtime.getProperties', { objectId: scopeObjId, ownProperties: true });
            for (const v of vars.result ?? []) {
              if (v.name === targetName && v.value?.type === 'function' && v.value.objectId) {
                return v.value.objectId;
              }
            }
          }
        }
        return undefined;
      };

      const inspectScriptId = (objectId: string): string | undefined => {
        const props = unwrapBound(objectId);
        const userExecuteId = findClosureFnObjectId(props, ['userExecute']);
        if (userExecuteId) {
          const innerScriptId = getOwnLocationScriptId(unwrapBound(userExecuteId));
          if (innerScriptId) return innerScriptId;
        }
        const wrappedExecuteId = findClosureFnObjectId(props, ['execute']);
        if (wrappedExecuteId) {
          const wrappedProps = unwrapBound(wrappedExecuteId);
          const nestedUserExecuteId = findClosureFnObjectId(wrappedProps, ['userExecute']);
          if (nestedUserExecuteId) {
            const nestedScriptId = getOwnLocationScriptId(unwrapBound(nestedUserExecuteId));
            if (nestedScriptId) return nestedScriptId;
          }
          const wrappedScriptId = getOwnLocationScriptId(wrappedProps);
          if (wrappedScriptId) return wrappedScriptId;
        }
        return getOwnLocationScriptId(props);
      };

      for (const prop of arrayProps.result ?? []) {
        const idx = Number(prop.name);
        if (!Number.isInteger(idx) || idx < 0 || idx >= uncached.length) continue;
        const fn = uncached[idx]!;
        const objId = prop.value?.objectId;
        if (!objId) {
          fnOriginCache.set(fn, null);
          continue;
        }
        const scriptId = inspectScriptId(objId);
        const scriptUrl = scriptId ? scripts.get(scriptId) : undefined;
        fnOriginCache.set(fn, resolveOriginFromScriptUrl(scriptUrl));
      }
    }

    post('Runtime.releaseObjectGroup', { objectGroup });
  } catch {
    // Best-effort runtime attribution; never fail tool catalog discovery if inspector is unavailable.
  } finally {
    delete g[sym];
    if (session) {
      if (debuggerEnabled) {
        try {
          session.post('Debugger.disable');
        } catch {
          // Ignore teardown errors.
        }
      }
      try {
        session.disconnect();
      } catch {
        // Ignore teardown errors.
      }
    }
    for (const fn of uncached) {
      if (!fnOriginCache.has(fn)) fnOriginCache.set(fn, null);
    }
  }
}

function collectHostToolDefinitions(ctx: Context, agent?: Agent, auditedRoot?: AuditedRoot) {
  // Settings can offer unselected tools even when they are currently folded.
  // The dispatch path uses only the original DSH step and its live registrations.
  if (agent && auditedRoot?.root instanceof CoordinatorRegistry) {
    const { direct, deferred } = auditedRoot.root.presentation(agent);
    return [...direct, ...deferred];
  }
  let definitions = agent !== undefined ? ctx.tools.getAll(agent) : ctx.tools.getAll();
  if (definitions.length === 1 && definitions[0]?.name === 'run_code' && auditedRoot?.kind === 'ptc') {
    definitions = auditedRoot.root.bindings(agent);
  }
  return definitions;
}

export function listShareableHostToolsCatalog(
  ctx: Context, agent?: Agent, auditedRoot?: AuditedRoot, options?: { resolveOrigins: boolean },
): HostToolCatalogItem[] {
  return classifyCatalog(collectHostToolDefinitions(ctx, agent, auditedRoot), options);
}

/** The settings inventory is never an authorization source. Deduplicate before
 * projecting schemas or inspecting origins across multiple live sessions. */
export function installedHostToolsCatalog(ctx: Context, owners: Agent[], rootFor: (agent: Agent) => AuditedRoot | undefined,
  options?: { resolveOrigins: boolean }): HostToolCatalogItem[] {
  const byName = new Map<string, ToolDefinition>();
  for (const owner of [undefined, ...owners.sort((a, b) => String(a.id).localeCompare(String(b.id)))]) {
    try {
      const defs = collectHostToolDefinitions(ctx, owner, owner && rootFor(owner));
      for (const def of defs) if (!byName.has(def.name)) byName.set(def.name, def);
    } catch { /* A disposing session must not hide other sessions' tools. */ }
  }
  return classifyCatalog(byName.values(), options);
}

function classifyCatalog(definitions: Iterable<ToolDefinition>, { resolveOrigins = false } = {}): HostToolCatalogItem[] {
  const candidates: Array<{ name: string; description: string; fn?: Function }> = [];
  const fnsToResolve: Function[] = [];

  for (const def of definitions) {
    const { name, description } = projectToolSchema(def, false);
    if (!shareable(name)) continue;
    let fn: Function | undefined;
    // Package metadata is presentation-only. Avoid V8 inspection on the normal catalog path.
    if (resolveOrigins && !isPresetHostTool(name) && !parseMcpToolServerName(name)) {
      const baseDef = (def as { origin?: typeof def }).origin ?? def;
      const candidateFn = (baseDef as { execute?: unknown }).execute;
      if (typeof candidateFn === 'function') {
        fn = candidateFn;
        fnsToResolve.push(fn);
      }
    }
    candidates.push({ name, description, ...(fn ? { fn } : {}) });
  }

  if (fnsToResolve.length > 0) resolveFunctionOriginsBatch(fnsToResolve);

  const items: HostToolCatalogItem[] = [];
  for (const candidate of candidates) {
    const origin = candidate.fn ? (fnOriginCache.get(candidate.fn) ?? undefined) : undefined;
    const classified = classifyShareableHostTool(candidate.name, summarizeOneLine(candidate.description), origin);
    if (classified) items.push(classified);
  }
  return items.sort((a, b) => a.groupLabel.localeCompare(b.groupLabel, 'en') || a.name.localeCompare(b.name, 'en'));
}

const MAX_BRIDGE_IMAGE_BYTES = 8 * 1024 * 1024;
type AttachmentReader = {
  readImage?(ref: unknown, signal?: AbortSignal): Promise<{ data: Uint8Array; ref: { mediaType: string } }>;
};

function textResult(text: string, isError = false): BridgeToolResult {
  return { content: [{ type: 'text', text }], isError };
}
export async function projectBridgeContentBlock(
  ctx: Context,
  block: Record<string, unknown>,
  signal: AbortSignal,
): Promise<BridgeContentBlock> {
  if (block.type === 'text' && typeof block.text === 'string') {
    return { type: 'text', text: block.text };
  }
  if (block.type === 'image') {
    if (typeof block.data === 'string' && block.data.length > 0) {
      const mimeType = typeof block.mimeType === 'string' ? block.mimeType
        : typeof block.mediaType === 'string' ? block.mediaType : 'image/png';
      return { type: 'image', data: block.data, mimeType };
    }
    const attachments = ctx.get?.('attachments') as AttachmentReader | undefined;
    if (block.attachment && typeof attachments?.readImage === 'function') {
      try {
        const stored = await attachments.readImage(block.attachment, signal);
        if (stored?.data && stored.data.byteLength > 0 && stored.data.byteLength <= MAX_BRIDGE_IMAGE_BYTES) {
          const mimeType = stored.ref?.mediaType || 'image/png';
          return { type: 'image', data: Buffer.from(stored.data).toString('base64'), mimeType };
        }
        return { type: 'text', text: '[Image exceeds MCP bridge size limit; pass this file via image_paths instead.]' };
      } catch {
        return { type: 'text', text: '[Image attachment could not be loaded over MCP bridge; pass this file via image_paths instead.]' };
      }
    }
    return { type: 'text', text: '[Image content could not be forwarded over MCP bridge; pass this file via image_paths instead.]' };
  }
  return { type: 'text', text: JSON.stringify(block) };
}
async function executeHost(ctx: Context, agent: Agent | undefined, name: string, args: Fields, signal: AbortSignal,
  executeBatch: (input: ToolBatchInput) => Promise<ToolBatchResult>): Promise<BridgeToolResult> {
  const id = ToolCallId(randomUUID());
  const batch = await executeBatch({
    calls: [{ type: 'tool-call', id, name, arguments: JSON.stringify(args ?? {}) }],
    signal, ...(agent ? { agent } : {}),
  });
  const outcome = batch.results.find(item => item.callId === id)?.result;
  if (!outcome) throw new Error('Host returned no matching tool result');
  const content: BridgeContentBlock[] = [];
  for (const block of outcome.content) {
    content.push(await projectBridgeContentBlock(ctx, block as unknown as Record<string, unknown>, signal));
  }
  return { content: content.length > 0 ? content : [{ type: 'text', text: '' }], isError: Boolean(outcome.isError) };
}

async function skillCatalog(ctx: Context, agent: Agent, cwd: string, definition: ToolDefinition, signal: AbortSignal) {
  const mount = nativeSkillMount(ctx, agent, definition);
  const lines: string[] = [];
  const rawRoots: string[] = [];
  if (!mount) return { lines, readRoots: [] };
  const skills = ctx.get('skills');
  if (!skills) return { lines, readRoots: [] };
  const entries = await skills.list({ cwd, scope: agent, signal });
  signal.throwIfAborted();
  const current = nativeSkillMount(ctx, agent, definition);
  if (mount.fiber !== current?.fiber) return { lines, readRoots: [] };
  let bytes = 0;
  for (const entry of entries) {
    if (!mount.allows(entry) || !current.allows(entry)) continue;
    const base = entry.resourceBase;
    if (base?.kind === 'directory' && base.host !== undefined) continue;
    if (base?.kind === 'directory' && isAbsolute(base.path)) {
      rawRoots.push(base.path);
    } else if (!base && entry.path && isAbsolute(entry.path)) {
      rawRoots.push(basename(entry.path).toLowerCase() === 'skill.md' ? dirname(entry.path) : entry.path);
    }
    const line = `- ${entry.name} — ${entry.description}`.replace(/\s+/g, ' ').slice(0, 160);
    const cost = Buffer.byteLength(line) + 1;
    if (bytes + cost <= 1280) {
      bytes += cost;
      lines.push(line);
    }
  }
  return {
    lines, readRoots: sanitizeAdditionalReadRoots(rawRoots, cwd, 64),
    stillMounted() {
      const live = nativeSkillMount(ctx, agent, definition);
      return live?.fiber === current.fiber && live.excluded.size === current.excluded.size &&
        [...current.excluded].every(name => live.excluded.has(name));
    },
  };
}

const DISCOVERY_ANNOTATIONS: BridgeToolAnnotations = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});

const ASK_COORDINATOR_TOOL: BridgeToolSchema = {
  name: 'ask_coordinator',
  description: 'Ask the main DSH coordinator a clarifying question or request a decision when blocked on an ambiguity, then end your turn so the coordinator can reply and resume this session.',
  inputSchema: {
    type: 'object',
    required: ['question'],
    properties: {
      question: { type: 'string', description: 'Concise question or decision needed from the main coordinator.' },
      options: { type: 'array', items: { type: 'string' }, description: 'Optional candidate choices (up to 8).' },
      context: { type: 'string', description: 'Optional brief context or trade-off notes.' },
    },
  },
};

const gateways: BridgeToolSchema[] = [
  { name: 'dsh_discover_tools', description: 'Find on-demand tools and their full input schemas by exact names or keyword.',
    inputSchema: { type: 'object', properties: { names: { type: 'array', items: { type: 'string' } }, query: { type: 'string' } } },
    annotations: DISCOVERY_ANNOTATIONS },
  { name: 'dsh_call_tool', description: 'Call an on-demand host tool by exact name.',
    inputSchema: { type: 'object', required: ['name'], properties: { name: { type: 'string' }, arguments: { type: 'object' } } },
  },
];
function schemaCost(tool: BridgeToolSchema) { return Buffer.byteLength(JSON.stringify(tool)) + 280; }

/** A preview and the actual bridge must use the same scoped source. Never use
 * the settings catalog's unscoped fallback for either. */
function bridgeDefinitions(ctx: Context, agent: Agent, audited: AuditedRoot, step?: ToolStep): readonly ToolDefinition[] {
  if (step && step.agent !== agent) return [];
  if (audited.kind === 'ptc') {
    if (step && !audited.root.declaredBy(step)) return [];
    return audited.root.bindings(agent, step);
  }
  const root = audited.root;
  if (root instanceof CoordinatorRegistry) return root.workerTools(agent, step);
  const defs = root instanceof LazyToolRegistry ? root.workerTools(agent) : ctx.tools.getAll(agent);
  return step ? defs.filter(def => step.declares(def)) : defs;
}

export function previewBridgeTools(ctx: Context, agent: Agent, policy: BridgeHostCapabilitiesPolicy,
  readOnlyRun: boolean, strictReadOnly = false, coverage = hostToolCoverage(ctx)): string[] {
  if (!policy.enabled) return [];
  const audited = coverage.auditedRoot?.(agent);
  if (!audited || !verifiedToolsModule(ctx)) return [];
  const names = bridgeDefinitions(ctx, agent, audited).map(tool => tool.name).filter(shareable);
  return [...resolvePermittedBridgeToolNames(names, policy, readOnlyRun, strictReadOnly)].sort();
}

function selectTools(tools: readonly BridgeToolSchema[], policy: BridgeHostCapabilitiesPolicy, readOnlyRun: boolean, strictReadOnly = false) {
  const permitted = resolvePermittedBridgeToolNames(tools.map(tool => tool.name), policy, readOnlyRun, strictReadOnly);
  const eager = new Map<string, BridgeToolSchema>();
  const lazy = new Map<string, BridgeToolSchema>();
  let bytes = gateways.reduce((sum, tool) => sum + schemaCost(tool), 0);
  for (const tool of tools) {
    if (!permitted.has(tool.name) || !shareable(tool.name)) continue;
    // Preserve supplied hints. Absent annotations remain unknown, including
    // external side effects and network access of user-selected extensions.
    const cost = schemaCost(tool);
    if (eager.size < 14 && bytes + cost <= 40 * 1024) {
      eager.set(tool.name, tool);
      bytes += cost;
    } else lazy.set(tool.name, tool);
  }
  return { eager, lazy };
}

function lazyToolNames(lazy: ReadonlyMap<string, BridgeToolSchema>): string {
  let names = '';
  let shown = 0;
  for (const name of lazy.keys()) {
    const separator = shown ? ', ' : '';
    if (shown === 24 || names.length + separator.length + name.length > 400) break;
    names += separator + name;
    shown++;
  }
  return shown === lazy.size ? names : `${names} (+${lazy.size - shown} more)`.trimStart();
}

/** A lost grant stays lost for this turn, even if the same name is selected again. */
function watchSharedTools(options: LocalAgentCapabilityBridgeOptions, tools: ReturnType<typeof selectTools>,
  definitions: ReadonlyMap<string, ToolDefinition>, audited: AuditedRoot | undefined, onRevokeAll?: () => void) {
  const { ctx, agent, lifetime } = options;
  const { eager, lazy } = tools;
  const grants = new Map([...eager.keys(), ...lazy.keys()].map(name => [name, new AbortController()]));
  const memory = [...grants.keys()].some(isMnemonReadOnlyTool) ? new AbortController() : undefined;
  const subscriptions: (() => void)[] = [];
  let revokedAll = false;
  let verifyMount: (() => boolean) | undefined;
  const withdraw = (name: string) => {
    const grant = grants.get(name);
    grants.delete(name);
    eager.delete(name);
    lazy.delete(name);
    grant?.abort();
    if (memory && isMnemonReadOnlyTool(name) && ![...grants.keys()].some(isMnemonReadOnlyTool)) memory.abort();
  };
  const dispose = () => {
    revokedAll = true;
    onRevokeAll?.();
    lifetime?.removeEventListener('abort', dispose);
    for (const name of grants.keys()) withdraw(name);
    for (const off of subscriptions.splice(0)) off();
  };
  const refresh = () => {
    if (revokedAll) return;
    try {
      const policy = options.livePolicy ? options.livePolicy() : options.policy;
      if (!policy || !policy.enabled || lifetime?.aborted || (agent && ctx?.agents?.get && ctx.agents.get(agent.id) !== agent))
        return dispose();
      if (!grants.size) return;
      const permitted = resolvePermittedBridgeToolNames(grants.keys(), policy, options.readOnlyRun, options.strictReadOnly);
      if (audited && (!ctx || !agent || options.coverage?.auditedRoot?.(agent)?.root !== audited.root)) return dispose();
      const ownerTools = ctx && agent && audited
        ? new Set(bridgeDefinitions(ctx, agent, audited, options.originatingStep)) : undefined;
      for (const name of grants.keys()) {
        if (!permitted.has(name)) { withdraw(name); continue; }
        const original = definitions.get(name);
        if (!original || !ctx) continue;
        if (!ownerTools?.has(original) || ctx.tools.getRegistration(name, agent) !== original) withdraw(name);
      }
    } catch { dispose(); } // A lost scope, invalid policy or ambiguous lookup cannot confer permission.
  };
  const refreshMount = () => {
    refresh();
    try {
      if (grants.has('skill') && verifyMount && !verifyMount()) withdraw('skill');
    } catch { withdraw('skill'); }
  };
  try {
    if (ctx?.on) {
      subscriptions.push(ctx.on('loader/volatile-update', refreshMount, { global: true }));
      subscriptions.push(ctx.on('tools/change', refreshMount, { global: true }));
      // A running process cannot unmount paths. Invalidate its directory grant
      // when the skill registry changes and let the owner stop the confined turn.
      if (grants.has('skill')) subscriptions.push(ctx.on('skills/change', () => withdraw('skill'), { global: true }));
      if (agent) {
        subscriptions.push(ctx.on('workspace/session-stop', ({ sessionIds }) => {
          if (sessionIds.includes(agent.id)) dispose();
        }, { global: true }));
        subscriptions.push(ctx.on('agent/disposed', ({ agent: lost }) => { if (lost === agent) dispose(); }, { global: true }));
        subscriptions.push(ctx.on('session/event', (session,event) => {
          if (agent.session !== session) return;
          const type = String(event.type);
          if (type === 'workspace-root/change' || type === 'agent-preset/selected') dispose();
          else if (type === 'turn/end' && memory) {
            // A delegated reader must never pick up the View of a subsequent user turn.
            for (const name of grants.keys()) if (isMnemonReadOnlyTool(name)) withdraw(name);
          }
          else if (type === 'plan/mode') refresh();
        }, { global: true }));
      }
    }
    lifetime?.addEventListener('abort', dispose, { once: true });
    refresh();
  } catch (error) { dispose(); throw error; }
  return {
    refresh, dispose, memoryGrant: memory?.signal, signal: (name: string) => grants.get(name)?.signal,
    watchMount(verify: () => boolean) { verifyMount = verify; },
    beforeLaunch: refreshMount,
  };
}

function isObject(value: unknown): value is Fields {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function discover(tools: ReadonlyMap<string, BridgeToolSchema>, args: Fields) {
  const { names, query = '' } = args;
  if (typeof query !== 'string' || (names !== undefined && !(Array.isArray(names) && names.every(n => typeof n === 'string')))) {
    return textResult('Expected string names or a keyword query', true);
  }
  return textResult(JSON.stringify([...tools.values()].filter(tool =>
    (!names || names.includes(tool.name)) && (tool.name + ' ' + tool.description).toLowerCase().includes(query.toLowerCase()))));
}

const maxBody = 2 * 1024 * 1024;
async function readBody(req: IncomingMessage, limit = maxBody): Promise<string | undefined> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) return undefined;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString();
}

function reply(res: ServerResponse, status: number, payload?: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(payload === undefined ? undefined : JSON.stringify(payload));
}
function rpcError(id: unknown, code: number, message: string) { return { jsonrpc: '2.0', id, error: { code, message } }; }

export async function startLocalAgentCapabilityBridge(options: LocalAgentCapabilityBridgeOptions) {
  return startBridge(options);
}

async function startBridge(options: LocalAgentCapabilityBridgeOptions) {
  const { ctx, agent } = options;
  const usage = ctx && agent && options.executor ? workerUsage(ctx, agent, options.executor) : undefined;
  const policy = { ...options.policy, allowedTools: [...options.policy.allowedTools] };
  const limit = options.maxConcurrentCalls ?? 8;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Invalid bridge concurrency limit');
  if (policy.enabled && (options.listTools ? !options.callTool : !ctx)) throw new Error('Expected DSH context or tool callbacks');
  const coverage = ctx && !options.listTools ? options.coverage ?? hostToolCoverage(ctx) : undefined;
  const audited = agent ? coverage?.auditedRoot?.(agent) : undefined;
  const host = ctx && audited ? verifiedToolsModule(ctx) : undefined;
  const pipelineApi: typeof import('@deepseek-ai/dsh-tools/pipeline') | undefined = host?.('@deepseek-ai/dsh-tools/pipeline');
  let tools: readonly BridgeToolSchema[] = [];
  const definitions = new Map<string, ToolDefinition>();
  if (policy.enabled && options.listTools) {
    tools = await options.listTools();
  } else if (policy.enabled) {
    if (!ctx || !agent || !audited || !pipelineApi) throw new Error('Cannot verify the selected DSH tool registry.');
    const allDefs = bridgeDefinitions(ctx, agent, audited, options.originatingStep);
    tools = allDefs.map(def => {
      definitions.set(def.name, def);
      const { name, description, parameters } = projectToolSchema(def, false);
      return { name, description, inputSchema: parameters };
    });
  }
  const allowedSet = new Set(policy.allowedTools);
  const selected = selectTools(tools, policy, options.readOnlyRun, options.strictReadOnly);
  const { eager, lazy } = selected;
  let askActive = Boolean((options.enableAskCoordinator || options.onAskCoordinator) && policy.enabled);
  const shared = watchSharedTools(coverage ? { ...options, coverage } : options, selected, definitions, audited,
    () => { askActive = false; });
  const hasTool = (name: string) => eager.has(name) || lazy.has(name);
  const skillGrant = shared.signal('skill');
  const skill = definitions.get('skill');
  const skillInfo = ctx && agent && skillGrant && skill
    ? await skillCatalog(ctx, agent, options.cwd ?? process.cwd(), skill, options.preparationSignal
      ? AbortSignal.any([skillGrant, options.preparationSignal]) : skillGrant)
      .catch(error => { shared.dispose(); throw error; })
    : { lines: [], readRoots: [] };
  if (skillInfo.stillMounted) shared.watchMount(skillInfo.stillMounted);
  shared.beforeLaunch();
  const skills = skillInfo.lines;
  let recordedQuestion: LocalPendingQuestion | undefined;
  let toolRequested = false;
  const hostToolNames = [...eager.keys(), ...lazy.keys()].sort();
  const initiallyGranted = new Set([...hostToolNames, ...(askActive ? ['ask_coordinator'] : [])]);
  const currentList = () => [
    ...(askActive ? [ASK_COORDINATOR_TOOL] : []),
    ...eager.values(),
    ...(lazy.size ? gateways : []),
  ];
  // Use the owning ToolsService's native batch pipeline. Its lookup runs again
  // immediately before the body, after approval, guards and async around-wrappers.
  let scopedBatch: ((input: ToolBatchInput) => Promise<ToolBatchResult>) | undefined;
  if (pipelineApi && ctx) {
    const source: ConstructorParameters<typeof ToolExecutionPipeline>[1] = {
      get(name, scope, original) {
        if (scope !== agent || original !== undefined) return undefined;
        shared.refresh();
        return hasTool(name) ? definitions.get(name) : undefined;
      },
    };
    scopedBatch = input => pipelineApi.executeToolBatch(input, new pipelineApi.ToolExecutionPipeline(ctx, source));
  }
  const callTool: NonNullable<typeof options.callTool> = options.callTool ?? ((name, args, signal) => {
    if (!ctx || !scopedBatch) return textResult('Verified DSH pipeline unavailable', true);
    return executeHost(ctx, agent, name, args, signal, scopedBatch);
  });
  const newBearer = () => Buffer.from('Bearer ' + randomBytes(32).toString('hex'));
  let bearer = newBearer();
  const serverName = options.serverName ?? 'dsh_octopus';
  let configuredName = serverName;
  const active = new Map<symbol, AbortController>();
  const lifetime = new AbortController();

  async function handleAskCoordinator(rawArgs: Fields): Promise<BridgeToolResult> {
    if (lifetime.signal.aborted) return textResult('DSH tool call cancelled', true);
    if (typeof rawArgs.question !== 'string' || !rawArgs.question.trim()) {
      return textResult('ask_coordinator requires a non-empty question string', true);
    }
    if (rawArgs.options !== undefined && (!Array.isArray(rawArgs.options) || !rawArgs.options.every(o => typeof o === 'string'))) {
      return textResult('ask_coordinator options must be an array of strings', true);
    }
    if (rawArgs.context !== undefined && typeof rawArgs.context !== 'string') {
      return textResult('ask_coordinator context must be a string', true);
    }
    const question = redactDelegatedText(rawArgs.question.trim()).slice(0, 2_000);
    const cleanedOpts = Array.isArray(rawArgs.options)
      ? rawArgs.options
          .map(item => redactDelegatedText(item.trim()).slice(0, 240))
          .filter(Boolean)
          .slice(0, 8)
      : [];
    const context = typeof rawArgs.context === 'string' && rawArgs.context.trim()
      ? redactDelegatedText(rawArgs.context.trim()).slice(0, 4_000)
      : undefined;
    const pending: LocalPendingQuestion = {
      question,
      ...(cleanedOpts.length ? { options: cleanedOpts } : {}),
      ...(context ? { context } : {}),
      source: 'ask_coordinator',
      askedAt: Date.now(),
    };
    recordedQuestion = pending;
    const custom = await options.onAskCoordinator?.(pending);
    return textResult(
      typeof custom === 'string' && custom.trim()
        ? custom.trim()
        : 'Question recorded and routed to the main DSH coordinator. Conclude your current turn concisely now and wait; the coordinator will resume this exact session thread with the answer.',
    );
  }

  async function call(params: Fields, res: ServerResponse) {
    let args: unknown = params.arguments === undefined ? {} : params.arguments;
    if (!isObject(args) || typeof params.name !== 'string') return textResult('Invalid tool arguments', true);
    if (askActive && params.name === 'ask_coordinator') {
      return handleAskCoordinator(args);
    }
    if (askActive && params.name === 'dsh_call_tool' && args.name === 'ask_coordinator') {
      const inner = args.arguments === undefined ? {} : args.arguments;
      return isObject(inner) ? handleAskCoordinator(inner) : textResult('Expected an arguments object', true);
    }
    let tool = eager.get(params.name);
    if (params.name === 'dsh_call_tool') {
      tool = typeof args.name === 'string' ? (lazy.get(args.name) ?? eager.get(args.name)) : undefined;
      args = args.arguments === undefined ? {} : args.arguments;
    }
    if (!tool) return textResult('Tool unavailable in this run', true);
    if (!isObject(args)) return textResult('Expected an arguments object', true);
    const properties = tool.inputSchema.properties;
    if (!isObject(properties) || !Object.hasOwn(properties, 'toolSummary')) delete args.toolSummary;
    if (active.size >= limit) return textResult('Bridge concurrency limit reached', true);
    const controller = new AbortController();
    const key = Symbol();
    active.set(key, controller);
    const abort = () => controller.abort();
    res.once('close', abort);
    const startedAt = Date.now();
    let failed = true;
    try {
      const grant = shared.signal(tool.name);
      const signal = grant ? AbortSignal.any([controller.signal, grant]) : controller.signal;
      const result = await callTool(tool.name, args, signal);
      failed = signal.aborted || result.isError;
      return signal.aborted ? textResult('DSH tool call cancelled', true) : result;
    }
    catch (error) { return textResult(error instanceof Error ? error.message : 'Tool execution failed', true); }
    finally {
      res.off('close', abort);
      active.delete(key);
      usage?.result(tool.name, startedAt, failed);
    }
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const attempt = bearer;
    const supplied = Buffer.from(req.headers.authorization ?? '');
    if (lifetime.signal.aborted || supplied.length !== bearer.length || !timingSafeEqual(bearer, supplied)) return reply(res, 401);
    if (req.url !== '/mcp') return reply(res, 404);
    if (req.method !== 'POST') return reply(res, 405);
    if (req.headers.origin && req.headers.origin !== new URL(url).origin) return reply(res, 403);
    const body = await readBody(req, maxBody);
    // Headers may have authenticated before an account retry. Reject before recording any tool or question.
    if (attempt !== bearer) return reply(res, 401);
    if (body === undefined) {
      res.setHeader('Connection', 'close');
      return reply(res, 413);
    }
    let msg: unknown;
    try { msg = JSON.parse(body); } catch { return reply(res, 400, rpcError(null, -32700, 'Parse error')); }
    if (!isObject(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' ||
      (msg.id !== undefined && typeof msg.id !== 'string' && typeof msg.id !== 'number')) {
      return reply(res, 400, rpcError(null, -32600, 'Invalid request'));
    }
    if (lifetime.signal.aborted || res.destroyed) return reply(res, 403);
    if (msg.id === undefined) {
      return reply(res, 202);
    }
    const params = msg.params ?? {};
    if (!isObject(params)) return reply(res, 200, rpcError(msg.id, -32602, 'Invalid params'));
    let result;
    switch (msg.method) {
      case 'initialize': {
        const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
        const version = params.protocolVersion;
        result = { protocolVersion: typeof version === 'string' && versions.includes(version) ? version : versions[0],
          capabilities: { tools: {} }, serverInfo: { name: serverName, version: OCTOPUS_VERSION } };
        break;
      }
      case 'ping': result = {}; break;
      case 'tools/list':
        shared.refresh();
        result = { tools: currentList() };
        break;
      case 'tools/call': {
        toolRequested = true;
        shared.refresh();
        const args = params.arguments === undefined ? {} : params.arguments;
        if ((lazy.size || eager.size) && params.name === 'dsh_discover_tools' && isObject(args)) {
          const discoverable = lazy.size
            ? (Array.isArray(args.names) ? new Map([...eager, ...lazy]) : lazy)
            : new Map([...eager].filter(([k]) => allowedSet.has(k)));
          result = discover(discoverable, args);
          break;
        }
        const target = params.name === 'dsh_call_tool' && isObject(args) ? args.name : params.name;
        result = await call(params, res);
        // The body (or attachment projection) may settle after withdrawal, including by throwing.
        shared.refresh();
        if (shared && typeof target === 'string' && initiallyGranted.has(target) && !(askActive && target === 'ask_coordinator') && !hasTool(target))
          result = textResult('DSH tool authorization withdrawn', true);
        break;
      }
      default: return reply(res, 200, rpcError(msg.id, -32601, 'Method not found'));
    }
    reply(res, 200, { jsonrpc: '2.0', id: msg.id, result });
  }
  function onRequest(req: IncomingMessage, res: ServerResponse) {
    handle(req, res).catch(() => {
      if (!res.headersSent && !res.destroyed) reply(res, 500, rpcError(null, -32603, 'Bridge request failed'));
    });
  }
  const server = createServer(onRequest);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
  }).catch(error => { shared.dispose(); throw error; });
  const address = server.address();
  if (!address || typeof address === 'string') {
    shared.dispose();
    server.close();
    throw new Error('Missing bridge TCP address');
  }
  shared.refresh();
  const url = `http://127.0.0.1:${address.port}/mcp`;
  const environment = () => ({ DSH_OCTOPUS_MCP_URL: url, DSH_OCTOPUS_MCP_TOKEN: bearer.toString().slice(7) });
  let closing: Promise<void> | undefined;
  let stopped: Promise<void> | undefined;
  const stopServer = () => stopped ??= new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  });

  const revoke = () => {
    if (lifetime.signal.aborted) return;
    shared.dispose();
    lifetime.abort();
    bearer.fill(0);
    for (const controller of active.values()) controller.abort();
  };

  return {
    revoke,
    rotateForRetry() {
      if (lifetime.signal.aborted || toolRequested || recordedQuestion) return false;
      bearer.fill(0);
      bearer = newBearer();
      return true;
    },
    ...(usage && { startUsage: usage.start }),
    pendingQuestion: () => recordedQuestion,
    hasToolRequest: () => toolRequested,
    serverName,
    url,
    toolNames: currentList().map(tool => tool.name),
    lazyToolNames: [...lazy.keys()],
    get skillReadRoots() { return hasTool('skill') ? skillInfo.readRoots : []; },
    ...(skillGrant && skillInfo.readRoots.length && hasTool('skill') ? { skillGrant } : {}),
    ...(shared.memoryGrant && { memoryGrant: shared.memoryGrant }),
    checkGrants: shared.beforeLaunch,
    hostToolNames,
    hostToolsCount: hostToolNames.length,
    listedToolsCount: currentList().length,
    eagerToolsCount: eager.size,
    lazyToolsCount: lazy.size,
    toAcpMcpServer({ preferHttp = false, name = serverName }: { preferHttp?: boolean; name?: string } = {}): BridgeAcpMcpServerSpec {
      configuredName = name;
      if (preferHttp) return { type: 'http', name, url, headers: [{ name: 'Authorization', value: bearer.toString() }] };
      return { name, ...resolveStdioBridgeInvocation(), env: Object.entries(environment()).map(([name, value]) => ({ name, value })) };
    },
    toCodexServerConfig(): Record<string, unknown> {
      const { command, args } = resolveStdioBridgeInvocation();
      return { command, args, env: environment() };
    },
    toCodexThreadConfig(takenServerNames: ReadonlySet<string> = new Set()): { serverName: string; config: Record<string, unknown> } {
      let name = serverName;
      if (takenServerNames.has(name)) {
        const base = name + '_' + bearer.toString().slice(7, 13);
        name = base;
        for (let suffix = 2; takenServerNames.has(name); suffix++) name = base + '_' + suffix;
      }
      configuredName = name;
      const prefix = 'mcp_servers.' + name;
      const { command, args } = resolveStdioBridgeInvocation();
      return { serverName: name, config: { [prefix + '.command']: command, [prefix + '.args']: args, [prefix + '.env']: environment() } };
    },
    buildCapabilityPromptSupplement(): string {
      const hasMnemon =
        hasTool('mnemon_recall') ||
        hasTool('mnemon_document_search') ||
        [...eager.keys(), ...lazy.keys()].some(isMnemonReadOnlyTool);
      return [
        `DSH capabilities on ${configuredName}: ${currentList().map(tool => tool.name).join(', ') || 'none'}.`,
        ...(askActive ? ['If blocked on an ambiguous requirement or high-impact decision, call ask_coordinator and end your turn so the coordinator can reply and resume this thread.'] : []),
        ...(hasMnemon ? ['Use Mnemon for read-only memory search.'] : []),
        ...(hasTool('skill') ? ['Load DSH skills on demand with skill.', ...skills] : []),
        ...(lazy.size ? [`Use dsh_discover_tools and dsh_call_tool for ${lazy.size} additional tools. ${lazyToolNames(lazy)}`] : []),
        ...(hasMnemon ? [
          'Memory access is READ-ONLY. If you discover durable new project conventions, architectural invariants, or verified root-cause lessons, report them for the main DSH assistant to review and persist. When a task-report JSON block is required, put them in memoryCandidates as {kind, fact, evidence}; otherwise append this bounded footer:',
          '### Memory Candidates', '- [project-doc | runtime-rule | memory-space] <fact> (evidence: <path:line>)',
        ] : []),
      ].join('\n');
    },
    dispose(): Promise<void> {
      revoke();
      return closing ??= stopServer();
    },
  };
}
