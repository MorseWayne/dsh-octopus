import { catalogId, catalogModel, connectionLimit, modelLimit, providerLimit, type ProviderSnapshot } from '../../../core/opencode-providers.ts';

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
    if (integrationID === undefined && source && (source.oauth || source.keys || source.env || source.providers.length)) {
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
  return { partial, sources: [...sources.values()].filter(s => connected(s) || s.providers.length)
    .sort((a, b) => connected(b) - connected(a) || a.integration.localeCompare(b.integration)) };
}
