import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { z } from 'zod';
import { sortEfforts, type AgentAccountStatus, type LocalAgentModelEntry } from '../../../core/local-agents.ts';
import { allowedOpenCodeModel, isOpenCodeEffortId, isOpenCodeModelId, liveZenGrant, OpenCodeFailure,
  type OpenCodeDeclarations, type OpenCodeDeclaredCapabilities, type OpenCodeModel,
  type OpenCodePrice } from '../../../core/opencode.ts';
import type { OpenCodeAccount } from './identities.ts';
import { localModelRef, validLocalProvider } from '../../../core/opencode-local.ts';

export const maxOpenCodeModels = 1024;
export const nativeChatBase = 'https://opencode.ai/inference/openai/v1';
export const nativeChatPackage = '@opencode/ai/providers/openai-compatible';
const maxVariants = 64;
const maxCapabilityInputs = 16;
const amount = z.number().finite().nonnegative();
// OpenCode 2.5.1 Model.Cost. All context tiers and both cache rates count.
// An extra, missing or malformed charge cannot serve as evidence of zero cost.
const rates = z.array(z.strictObject({
  tier: z.strictObject({ type: z.literal('context'), size: z.number().int().positive() }).optional(),
  input: amount, output: amount, cache: z.strictObject({ read: amount, write: amount }),
})).min(1);

export function openCodePrice(cost: unknown): OpenCodePrice {
  if (!Array.isArray(cost) || cost.length > 64) return 'unknown';
  const parsed = rates.safeParse(cost);
  if (!parsed.success || !parsed.data.some(rate => !rate.tier)) return 'unknown';
  return parsed.data.some(({ input, output, cache }) => input || output || cache.read || cache.write) ? 'paid' : 'free';
}

export interface OpenCodeCatalogMetadata {
  price: OpenCodePrice;
  efforts: readonly string[];
  capabilities?: OpenCodeDeclaredCapabilities;
  nativeChat?: true;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseVariants(raw: unknown): readonly string[] {
  if (!Array.isArray(raw) || raw.length > maxVariants) return [];
  const seen = new Set<string>();
  const valid = new Set<string>();
  for (const variant of raw) {
    if (!isPlainRecord(variant) || !isOpenCodeEffortId(variant.id)) continue;
    const id = variant.id;
    if (seen.has(id)) { valid.delete(id); continue; }
    seen.add(id);
    const settings = variant.settings;
    if ((variant.disabled !== undefined && variant.disabled !== false) ||
        (variant.enabled !== undefined && variant.enabled !== true) ||
        (settings !== undefined && (!isPlainRecord(settings) ||
          (settings.disabled !== undefined && settings.disabled !== false) ||
          (settings.reasoningEffort !== undefined && settings.reasoningEffort !== id)))) continue;
    valid.add(id);
  }
  return sortEfforts(valid);
}

function parseCapabilities(raw: unknown): { declared?: OpenCodeDeclaredCapabilities; missingTextInput: boolean } {
  if (raw === undefined) return { missingTextInput: false };
  if (!isPlainRecord(raw)) return { declared: { imageInput: false, tools: false }, missingTextInput: true };
  let imageInput = false;
  let missingTextInput = false;
  if (raw.input !== undefined) {
    if (!Array.isArray(raw.input) || raw.input.length > maxCapabilityInputs ||
        raw.input.some(item => typeof item !== 'string' || item.length > 64)) {
      return { declared: { imageInput: false, tools: false }, missingTextInput: true };
    }
    imageInput = raw.input.some(item => item === 'image' || item.startsWith('image/'));
    missingTextInput = !raw.input.some(item => item === 'text' || item.startsWith('text/'));
  }
  const tools = raw.tools === undefined ? undefined : typeof raw.tools === 'boolean' ? raw.tools : false;
  return {
    declared: { imageInput, ...(tools !== undefined && { tools }) },
    missingTextInput,
  };
}

/** Only called on the pinned, isolated CLI's GET /api/model body. Never use ACP labels or price hints. */
export function parseModelMetadata(rows: unknown, source?: 'keyless' | 'zen'): ReadonlyMap<string, OpenCodeCatalogMetadata> {
  if (!Array.isArray(rows) || rows.length > maxOpenCodeModels) throw new OpenCodeFailure('opencode_model');
  const models = new Map<string, OpenCodeCatalogMetadata>();
  const paidInputs = new Set<string>();
  for (const row of rows) {
    if (!isPlainRecord(row) || row.providerID !== 'opencode' || typeof row.id !== 'string') continue;
    const id = 'opencode/' + row.id;
    if (!isOpenCodeModelId(id) || row.enabled !== true || row.modelID !== row.id ||
        (row.type !== undefined && row.type !== 'chat')) continue;
    if (models.has(id)) {
      models.set(id, { price: 'unknown', efforts: [], capabilities: { imageInput: false, tools: false } });
      continue;
    }
    const { declared, missingTextInput } = parseCapabilities(row.capabilities);
    const price = missingTextInput ? 'unknown' : openCodePrice(row.cost);
    const efforts = price === 'free' ? parseVariants(row.variants) : [];
    if (price === 'paid' && Array.isArray(row.cost) && row.cost.some(rate => rate.input > 0)) paidInputs.add(id);
    // Retain only the verified predicate. Never copy provider settings into a status.
    const nativeChat = source === 'keyless' && price === 'free' && declared?.tools === true &&
      row.package === nativeChatPackage && isPlainRecord(row.settings) &&
      row.settings.baseURL === nativeChatBase && row.settings.apiKey === 'public';
    models.set(id, {
      price,
      efforts,
      ...(nativeChat && { nativeChat: true }),
      ...(declared !== undefined && { capabilities: missingTextInput ? { imageInput: false, tools: false } : declared }),
    });
  }
  // The pinned CLI hides positive input rates in public mode. If the
  // placeholder was ignored, don't misidentify the public list as Zen.
  if (source === 'zen' && ![...paidInputs].some(id => models.get(id)?.price === 'paid'))
    throw new OpenCodeFailure('opencode_model');
  return models;
}

export async function readModelMetadata(child: ChildProcessWithoutNullStreams, signal: AbortSignal, mode: 'keyless' | 'zen') {
  const failure = new OpenCodeFailure('opencode_model');
  const done = Promise.withResolvers<Buffer>();
  const abort = () => done.reject(failure);
  const chunks: Buffer[] = [];
  let size = 0;
  child.once('error', abort);
  child.stdout.on('error', abort).on('data', (chunk: Buffer) => {
    if ((size += chunk.length) > 4_000_000) return abort();
    chunks.push(chunk);
  });
  child.once('close', code => code === 0 ? done.resolve(Buffer.concat(chunks)) : abort());
  child.stderr.on('error', abort).resume();
  child.stdin.on('error', abort).end();
  signal.addEventListener('abort', abort, { once: true });
  try {
    if (signal.aborted) abort();
    const snapshot = JSON.parse((await done.promise).toString('utf8'));
    if (snapshot?.location?.directory !== '/workspace') throw failure;
    return parseModelMetadata(snapshot.data, mode);
  } catch { throw failure; }
  finally { signal.removeEventListener('abort', abort); }
}

function prices(metadata: ReadonlyMap<string, OpenCodeCatalogMetadata>) {
  return new Map([...metadata].map(([id, meta]) => [id, meta.price]));
}

export function parseModelCatalog(rows: unknown, mode?: 'keyless' | 'zen'): ReadonlyMap<string, OpenCodePrice> {
  return prices(parseModelMetadata(rows, mode));
}

export async function readModelCatalog(child: ChildProcessWithoutNullStreams, signal: AbortSignal, mode: 'keyless' | 'zen') {
  return prices(await readModelMetadata(child, signal, mode));
}

/** Host-only turn binding. Never populate this from a tool argument or a peer message. */
export interface OpenCodeSelection {
  readonly model: string;
  readonly accountId?: string;
  readonly effort?: string;
  check(): void;
}

export function checkSelection(
  model: unknown,
  selection: OpenCodeSelection | undefined,
  named: boolean,
  effort?: unknown,
): asserts model is string {
  if (effort !== undefined && !isOpenCodeEffortId(effort)) throw new OpenCodeFailure('opencode_model');
  if (!(isOpenCodeModelId(model) || (named && selection && effort === undefined && localModelRef(model))) || (selection
    ? selection.model !== model || (selection.accountId !== undefined) !== named || selection.effort !== effort
    : !allowedOpenCodeModel(model) || effort !== undefined)) throw new OpenCodeFailure('opencode_model');
  selection?.check();
}

export function modelSettings(model: string) {
  return {
    model, small_model: model, enabled_providers: ['opencode'],
    agents: { title: { model }, summary: { model }, compaction: { model } },
  };
}

/** Rebuild public rows from IDs only. No ACP names, config, variants or provider settings escape. */
export function textModel(id: string, isDefault: boolean): LocalAgentModelEntry {
  return { id, label: id, efforts: [], imageInput: false, isDefault };
}

export interface OpenCodeCatalogs {
  keylessCatalog?: ReadonlyMap<string, OpenCodePrice | OpenCodeCatalogMetadata>;
  zenCatalog?: ReadonlyMap<string, OpenCodePrice | OpenCodeCatalogMetadata>;
}

function toMeta(entry: OpenCodePrice | OpenCodeCatalogMetadata | undefined): OpenCodeCatalogMetadata | undefined {
  if (entry === undefined) return undefined;
  return typeof entry === 'string' ? { price: entry, efforts: [] } : entry;
}

export function openCodeInventory({ models: observed, keylessCatalog, zenCatalog, declared }: OpenCodeCatalogs & {
  models: readonly LocalAgentModelEntry[];
  declared?: OpenCodeDeclarations;
}, rows: readonly OpenCodeAccount[], verifiedImage: (model: string) => boolean = () => false) {
  if (observed.length > maxOpenCodeModels) throw new OpenCodeFailure('opencode_model');
  const keyless = new Map<string, boolean>();
  for (const { id, isDefault } of observed) {
    if (!isOpenCodeModelId(id)) continue;
    if (keyless.has(id)) throw new OpenCodeFailure('opencode_model');
    keyless.set(id, isDefault === true);
  }
  const selectable = new Set<string>();
  const paidZen = new Set<string>();
  const bound = rows.filter(a => !a.local && zenCatalog?.size && a.enabled && (!('origin' in a) || a.origin === 'zen'));
  // The synthetic Zen catalog still vetoes conflicting prices on public IDs.
  // Only an enabled legacy Zen binding needs additional IDs for billing consent.
  const ids = new Set(keyless.keys());
  if (bound.length && zenCatalog) for (const id of zenCatalog.keys()) ids.add(id);
  const models: LocalAgentModelEntry[] = [...ids].filter(isOpenCodeModelId).map(id => {
    // Pre-inventory probes can only retain the reviewed text pair. Never
    // derive named account access from an anonymous observation.
    if (!keylessCatalog && !zenCatalog && allowedOpenCodeModel(id)) return textModel(id, !!keyless.get(id));
    const keylessMeta = toMeta(keylessCatalog?.get(id));
    const zenMeta = toMeta(zenCatalog?.get(id));
    const keylessPrice = keylessMeta?.price;
    const zenPrice = zenMeta?.price;
    const price = keylessPrice && zenPrice && keylessPrice !== zenPrice ? 'unknown' : keylessPrice ?? zenPrice ?? 'unknown';
    const anonymous = keyless.has(id) && keylessPrice === 'free' && price === 'free';
    if (zenPrice === 'free' && price === 'free') selectable.add(id);
    const paid = bound.length > 0 && zenPrice === 'paid' && price === 'paid';
    if (paid) paidZen.add(id);
    const capabilities = anonymous ? keylessMeta?.capabilities : zenMeta?.capabilities;
    const efforts = price !== 'free' ? [] : anonymous
      ? keylessMeta!.efforts.filter(e => !zenMeta || zenMeta.efforts.includes(e))
      : [...(zenMeta?.efforts ?? [])];
    const imageInput = anonymous && capabilities?.imageInput === true && declared?.image === true && verifiedImage(id);
    return { ...textModel(id, anonymous && !!keyless.get(id)), efforts, imageInput,
      openCode: { anonymous, price, ...(paid && { origin: 'zen' as const }),
        ...(capabilities && { declared: capabilities }),
        ...(bound.length > 0 && anonymous && zenMeta?.capabilities && { zenDeclared: zenMeta.capabilities }),
        ...(anonymous && keylessMeta?.nativeChat === true && capabilities?.tools === true && { nativeChat: true }),
      } } satisfies OpenCodeModel;
  });
  // Local eligibility only. The static catalog cannot prove remote authentication,
  // entitlement, quota or consent to incur a charge.
  const byId = new Map(models.map(m => [m.id, m]));
  const accounts: AgentAccountStatus[] = bound.map(({ accountId, label, models: restriction, paidModels }) => {
    const permitted = (id: string) => !restriction || restriction.includes(id);
    const grants = paidModels?.filter(g => liveZenGrant(g) && paidZen.has(g.model) && permitted(g.model)) ?? [];
    const accountModels = [...[...selectable].filter(permitted), ...grants.map(g => g.model)];
    const named = accountModels.map(id => byId.get(id)!);
    const withEffort = named.filter(m => m.efforts.length);
    const withImage = named.filter(m => m.imageInput);
    return {
      accountId, label, explicitOnly: true as const, quotaState: 'unknown' as const, modelsComplete: true,
      models: accountModels,
      ...(withEffort.length && { modelEfforts: Object.fromEntries(withEffort.map(m => [m.id, [...m.efforts]])) }),
      ...(withImage.length && { modelCapabilities: Object.fromEntries(withImage.map(m => [m.id, { imageInput: false }])) }),
      ...(grants.length && { zenPaidUntil: Object.fromEntries(grants.map(g => [g.model, g.expiresAt])) }),
    };
  });
  for (const { accountId, label, enabled, local } of rows) {
    if (!enabled || !local || !validLocalProvider(local)) continue;
    for (const id of local.models) {
      if (ids.has(id)) continue;
      ids.add(id);
      models.push({ ...textModel(id, false), openCode: { anonymous: false, price: 'unknown', origin: 'local' } });
    }
    accounts.push({ accountId, label, origin: 'local', explicitOnly: true, quotaState: 'unknown', modelsComplete: true, models: [...local.models] });
  }
  return { models, accounts };
}
