import { sortEfforts } from '../../../core/local-agents.ts';
import { isOpenCodeEffortId } from '../../../core/opencode.ts';
import { loginModel, type LoginCapabilities } from '../../../core/opencode-login.ts';
import { catalogId, catalogModel, connectionLimit, modelLimit, providerLimit, type ProviderSnapshot } from '../../../core/opencode-providers.ts';

const maxVariants = 64;

function parseVariants(raw: unknown): readonly string[] {
  if (!Array.isArray(raw) || raw.length > maxVariants) return [];
  const seen = new Set<string>();
  const valid = new Set<string>();
  for (const variant of raw) {
    if (!record(variant) || !isOpenCodeEffortId(variant.id)) continue;
    const id = variant.id;
    if (seen.has(id)) { valid.delete(id); continue; }
    seen.add(id);
    const settings = variant.settings;
    if ((variant.disabled !== undefined && variant.disabled !== false) ||
        (variant.enabled !== undefined && variant.enabled !== true) ||
        (settings !== undefined && (!record(settings) ||
          (settings.disabled !== undefined && settings.disabled !== false) ||
          (settings.reasoningEffort !== undefined && settings.reasoningEffort !== id)))) continue;
    valid.add(id);
  }
  return sortEfforts(valid);
}

type Row = Record<string, unknown>;
type Source = ProviderSnapshot['sources'][number];
function record(value: unknown): value is Row {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function requireShape(ok: unknown): asserts ok {
  if (!ok) throw new Error('Unsupported OpenCode response');
}

export function serviceRows(body: unknown, home: string, limit: number): Row[] {
  requireShape(record(body) && record(body.location) && body.location.directory === home &&
    Object.keys(body.location).length === 1 && Array.isArray(body.data) && body.data.length <= limit && body.data.every(record));
  return body.data;
}

// Join only explicit foreign keys. A connection belongs to the integration,
// even when it provides multiple catalogs. No "active" identity is inferred.
export function projectProviders(integrations: Row[], providers: Row[], models: Row[]): ProviderSnapshot {
  const sources = new Map<string, Source>();
  const byProvider = new Map<string, Source>();
  const refs = new Set<string>();
  let partial = false;
  for (const { id, connections } of integrations) {
    if (!catalogId(id)) { if (!Array.isArray(connections) || connections.length) partial = true; continue; }
    requireShape(!sources.has(id) && Array.isArray(connections) && connections.length <= connectionLimit);
    const source: Source = { integration: id, oauth: 0, keys: 0, env: 0, providers: [], models: [] };
    for (const connection of connections) {
      requireShape(record(connection));
      if (connection.status !== undefined) {
        source.needsAuth = (source.needsAuth ?? 0) + 1;
        continue;
      }
      if (connection.type === 'env') source.env++;
      else if (connection.type === 'credential' && connection.method === 'oauth') source.oauth++;
      else if (connection.type === 'credential' && connection.method === 'key') source.keys++;
      else partial = true;
    }
    sources.set(id, source);
  }
  for (const { id, integrationID } of providers) {
    // Standalone custom providers omit integrationID. Show their own catalog
    // without assigning a similarly named integration's credentials to it.
    const key = integrationID === undefined ? id : integrationID;
    if (!catalogId(id) || !catalogId(key)) { partial = true; continue; }
    requireShape(!byProvider.has(id));
    let source = sources.get(key);
    if (integrationID === undefined && source && (source.oauth || source.keys || source.env || source.needsAuth || source.providers.length)) {
      partial = true;
      continue;
    }
    if (!source) {
      if (integrationID !== undefined) partial = true;
      source = { integration: key, oauth: 0, keys: 0, env: 0, providers: [], models: [] };
      sources.set(key, source);
    }
    source.providers.push(id);
    byProvider.set(id, source);
  }
  requireShape(sources.size <= providerLimit && byProvider.size <= providerLimit && models.length <= modelLimit);
  for (const { id, providerID, modelID, enabled, capabilities } of models) {
    const source = catalogId(providerID) && byProvider.get(providerID);
    if (!source || !catalogModel(id) || typeof modelID !== 'string' || typeof enabled !== 'boolean') {
      partial = true;
      continue;
    }
    // The public Zen namespace is not a signed-in dispatch target.
    if (providerID === 'opencode' || source.integration === 'opencode') continue;
    // The catalog id (not the private upstream modelID) is scoped to its provider.
    const ref = providerID + '/' + id;
    requireShape(!refs.has(ref));
    refs.add(ref);
    const caps = record(capabilities) ? capabilities : {};
    const inputs = Array.isArray(caps.input) && caps.input.length <= 16 ? caps.input : [];
    source.models.push({ ref, enabled, text: inputs.includes('text'), image: inputs.includes('image'),
      tools: caps.tools === true, reasoning: caps.reasoning === true });
  }
  const connected = (s: Source) => Number(s.oauth + s.keys + s.env > 0);
  // integration.list also advertises hundreds of unrelated sign-in options.
  return { partial, sources: [...sources.values()].filter(s => connected(s) || s.needsAuth || s.providers.some(id => id !== 'opencode'))
    .sort((a, b) => connected(b) - connected(a) || a.integration.localeCompare(b.integration)) };
}

// Called after projectProviders has checked the response bounds and uniqueness.
// An env connection, an unmapped custom provider or an ambiguous login method
// cannot establish which integration the isolated CLI will use.
export type LoginCatalog = Map<string,string> & { version?: import('../../../core/opencode.ts').OpenCodeVersion; capabilities?: Map<string,LoginCapabilities> };

export function loginCatalog(integrations: Row[], providers: Row[], models: Row[]) {
  // Admit any integration that has at least one healthy saved credential (oauth/key) and no auth-needed errors.
  const saved = new Set(integrations.filter(({ connections }) => Array.isArray(connections) &&
    connections.length > 0 &&
    connections.every(c => record(c) && c.status === undefined) &&
    connections.some(c => record(c) && c.type === 'credential' && (c.method === 'oauth' || c.method === 'key'))).map(i => i.id));
  const mapped = new Map<string, string>();
  const ids = new Set<string>();
  for (const { id, integrationID, enabled, activation } of providers) {
    if (!catalogId(id)) continue;
    if (ids.has(id)) throw new Error('Ambiguous OpenCode integration');
    ids.add(id);
    if (!catalogId(integrationID) || !saved.has(integrationID) || activation === 'disabled' ||
        (enabled !== undefined && enabled !== true)) continue;
    mapped.set(id, integrationID);
  }
  const result: LoginCatalog = new Map();
  for (const { id, providerID, modelID, enabled, type, status, capabilities, variants } of models) {
    const integration = catalogId(providerID) && mapped.get(providerID);
    if (!integration || !catalogModel(id) || typeof modelID !== 'string' || !modelID ||
        enabled !== true || type !== 'chat' || status !== 'active' || !record(capabilities) ||
        capabilities.tools !== true || !Array.isArray(capabilities.input) || !capabilities.input.includes('text') ||
        !Array.isArray(capabilities.output) || !capabilities.output.includes('text')) continue;
    const ref = providerID + '/' + id;
    if (!loginModel(ref) || integration === 'opencode') continue;
    result.set(ref, integration);
    const image = capabilities.input.includes('image');
    const efforts = [...parseVariants(variants)];
    if (image || efforts.length) (result.capabilities ??= new Map()).set(ref, {model:ref,image,efforts});
  }
  return result;
}
