import { createHash } from 'node:crypto';
import { nativeTextModel, nativeTextProviders } from '../../../core/opencode-native-text.ts';

type Row = Record<string, unknown>;
type Provider = typeof nativeTextProviders[number];

// Clean, unconfigured catalog of the pinned 2.5.1 ELF. An identical transport
// can also serve custom model IDs. Recheck this set when changing the pin.
const builtinIds: Record<Provider['id'], ReadonlySet<string>> = {
  google: new Set([
    'gemini-3-flash-preview', 'gemini-3.1-pro-preview', 'gemini-3.1-pro-preview-customtools',
    'gemini-3.5-flash-lite', 'gemini-3.6-flash', 'gemini-3.8-flash',
    'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-4-neon',
    'gemini-flash-latest', 'gemini-flash-lite-latest', 'gemini-pro-latest',
    'gemma-4-26b-a4b-it', 'gemma-4-31b-it',
  ]),
  deepseek: new Set(['deepseek-flash', 'deepseek-v4-pro']),
  groq: new Set(['allam-2-7b', 'openai/gpt-oss-120b', 'openai/gpt-oss-20b']),
  mistral: new Set([
    'ministral-14b-2512', 'ministral-14b-latest', 'ministral-3b-2512', 'ministral-3b-latest',
    'ministral-8b-2512', 'ministral-8b-latest', 'mistral-large-4', 'mistral-large-latest',
    'mistral-small-2603', 'mistral-small-latest', 'voxtral-small-2507', 'voxtral-small-latest',
    'zai-glm-5-3', 'zai-glm-5-3-flash', 'zai-glm-5-4',
  ]),
};

const row = (value: unknown): value is Row => !!value && typeof value === 'object' && !Array.isArray(value);
const exact = (value: Row, fields: string[]) =>
  Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key));
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const unique = (rows: Row[]) => rows.length === 1 ? rows[0] : undefined;
const settings = (value: unknown, provider: Provider) =>
  row(value) && exact(value, ['baseURL']) && value.baseURL === provider.baseURL;

// 'env' in methods advertises a login mechanism. In connections it means
// the effective source is not exclusively an OpenCode-managed API key.
function keyIntegration(value: Row) {
  if (!exact(value, ['id', 'name', 'methods', 'connections']) || typeof value.name !== 'string' ||
      !Array.isArray(value.methods) || value.methods.length !== 2 ||
      !Array.isArray(value.connections) || !value.connections.length) return false;
  const key = value.methods.find(method => row(method) && method.type === 'key');
  const env = value.methods.find(method => row(method) && method.type === 'env');
  if (!row(key) || !(exact(key, ['type']) || (exact(key, ['type', 'label']) && key.label === 'Gemini API key')) ||
      !row(env) || !exact(env, ['type', 'names']) || !Array.isArray(env.names) ||
      !env.names.every(name => typeof name === 'string' && name.length > 0)) return false;
  const ids = new Set<string>();
  for (const entry of value.connections) {
    if (!row(entry) || !exact(entry, ['type', 'id', 'label', 'method']) || entry.type !== 'credential' ||
        entry.method !== 'key' || typeof entry.id !== 'string' || !entry.id.trim() || ids.has(entry.id) ||
        typeof entry.label !== 'string') return false;
    ids.add(entry.id);
  }
  return true;
}

const modelFields = ['capabilities', 'cost', 'enabled', 'family', 'id', 'limit', 'modelID', 'name', 'package',
  'providerID', 'settings', 'status', 'time', 'type', 'variants'];
// Built-in reasoning variants may carry settings. Never accept transport
// overrides inside them, even though the Host never sends a variant.
function transportOverride(value: unknown, depth = 0): boolean {
  if (!value || typeof value !== 'object') return false;
  return depth > 10 || Object.entries(value).some(([key, child]) =>
    /^(?:headers?|url|baseURL|endpoint|package|plugin|request|apiKey|auth|credentials?|providerID|modelID)$/i.test(key) ||
      transportOverride(child, depth + 1));
}
function textModel(model: Row, provider: Provider) {
  const compatibility = model.compatibility;
  if (compatibility !== undefined) {
    const expected = provider.compatibility;
    if (!expected || !row(compatibility) || !exact(compatibility, Object.keys(expected)) ||
        !Object.entries(expected).every(([key, value]) => compatibility[key] === value)) return false;
  }
  const caps = model.capabilities;
  return exact(model, compatibility === undefined ? modelFields : [...modelFields, 'compatibility']) &&
    model.enabled === true && model.status === 'active' && model.type === 'chat' && model.id === model.modelID &&
    model.package === provider.package && settings(model.settings, provider) && !transportOverride(model.variants) && row(caps) &&
    Array.isArray(caps.input) && caps.input.includes('text') &&
    Array.isArray(caps.output) && caps.output.length === 1 && caps.output[0] === 'text';
}

// Only the 2.5.1 built-in shapes qualify. The display projection intentionally
// accepts more sources. Never interpret its connection counts as permission.
export function nativeTextTargets(instance: string, integrations: Row[], providers: Row[], models: Row[]) {
  const targets = new Map<string, string>();
  for (const spec of nativeTextProviders) {
    const integration = unique(integrations.filter(i => i.id === spec.id));
    const provider = unique(providers.filter(p => p.id === spec.id));
    if (!integration || !keyIntegration(integration) || !provider ||
        !exact(provider, ['id', 'integrationID', 'name', 'activation', 'package', 'settings']) ||
        provider.integrationID !== spec.id || typeof provider.name !== 'string' || provider.activation !== 'auto' ||
        provider.package !== spec.package || !settings(provider.settings, spec)) continue;
    // Changing the selected API key is OpenCode's decision. Bind the review
    // to the service, transport and actual model definition, never to a key ID.
    const scope = digest([instance, provider, integration.methods, 'credential/key']);
    const seen = new Set<string>();
    for (const model of models) {
      if (model.providerID !== spec.id || typeof model.id !== 'string' || !builtinIds[spec.id].has(model.id)) continue;
      const ref = spec.id + '/' + model.id;
      if (seen.has(ref)) { targets.delete(ref); continue; }
      seen.add(ref);
      if (nativeTextModel(ref) && textModel(model, spec)) targets.set(ref, digest([scope, model]));
    }
  }
  return targets;
}
