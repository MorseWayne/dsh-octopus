import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { z } from 'zod';
import type { OpenCodeLocalProvider } from '../../../core/local-agent-accounts.ts';
import { localBaseURL, localModelId, localProviderId, validLocalProvider } from '../../../core/opencode-local.ts';
import { validZenKey } from './zen.ts';

export const compatiblePackage = '@opencode/ai/providers/openai-compatible';
export const localScope = z.strictObject({
  provider: z.string(), baseURL: z.string(), models: z.array(z.string()).max(64), source: z.enum(['config', 'login']),
}).refine(validLocalProvider);
const config = ['.config', 'opencode', 'opencode.json'] as const;
const login = ['.local', 'share', 'opencode', 'auth.json'] as const;
type Fields = Record<string, unknown>;
const fields = (value: unknown): value is Fields => !!value && typeof value === 'object' && !Array.isArray(value);
const only = (value: Fields, keys: string[]) => Object.keys(value).every(name => keys.includes(name));
const fd = (handle: FileHandle) => '/proc/self/fd/' + handle.fd;
const maxSize = 512 * 1024;
const changed = () => new Error('OpenCode local source unavailable or changed');

// Linux O_PATH avoids opening a malicious FIFO/device. Walk from a pinned HOME,
// rejecting links at every component. No cwd, environment expansion or XDG override.
async function readSource(parts: typeof config | typeof login) {
  const home = homedir();
  if (process.platform !== 'linux' || !isAbsolute(home)) throw changed();
  const flags = 0x200000 | constants.O_NOFOLLOW;
  let file = await open(home, flags | constants.O_DIRECTORY);
  try {
    for (const part of parts) {
      const dir = await file.stat();
      if (!dir.isDirectory() || dir.uid !== process.getuid!() || (dir.mode & 0o022)) throw changed();
      const next = await open(join(fd(file), part), flags);
      await file.close();
      file = next;
    }
    const st = await file.stat({ bigint: true });
    if (!st.isFile() || st.nlink !== 1n || st.uid !== BigInt(process.getuid!()) ||
        (st.mode & 0o022n) || st.size <= 0 || st.size > maxSize) throw changed();
    if (parts === login && (st.mode & 0o077n)) throw changed();
    const reader = await open(fd(file), 'r');
    const data = Buffer.alloc(Number(st.size) + 1);
    try {
      const { bytesRead } = await reader.read(data);
      if (bytesRead !== Number(st.size) || (await reader.stat({ bigint: true })).ctimeNs !== st.ctimeNs) throw changed();
      const body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(0, bytesRead)));
      if (!fields(body)) throw new SyntaxError();
      return { body, private: !(st.mode & 0o077n), hash: createHash('sha256').update(data).digest('hex') };
    } finally { data.fill(0); await reader.close(); }
  } finally { await file.close(); }
}
type Source = Awaited<ReturnType<typeof readSource>>;
function definitions(body: Fields) {
  if (Object.hasOwn(body, 'providers') === Object.hasOwn(body, 'provider')) return;
  const providers = body.providers ?? body.provider;
  if (!fields(providers) || !Object.keys(providers).length || Object.keys(providers).length > 32) return;
  return providers;
}

function revalidate(file: Source, auth: Source | undefined, provider: string) {
  const body = file.body;
  const item = definitions(body)?.[provider];
  if (!localProviderId(provider) || !fields(item)) throw changed();
  for (const name of ['disabled_providers', 'enabled_providers']) {
    const list = body[name];
    if (list === undefined) continue;
    if (!Array.isArray(list) || list.some(value => typeof value !== 'string')) throw changed();
    if (list.includes(provider) === (name === 'disabled_providers')) throw changed();
  }
  const legacy = body.provider !== undefined;
  const pkg = legacy ? 'npm' : 'package';
  const settings = legacy ? 'options' : 'settings';
  if (item[pkg] !== (legacy ? '@ai-sdk/openai-compatible' : compatiblePackage)) throw changed();
  const options = item[settings];
  if (!only(item, [pkg, settings, 'models', 'name']) || !fields(options) || !only(options, ['baseURL', 'apiKey'])) throw changed();
  const baseURL = typeof options.baseURL === 'string' && options.baseURL.endsWith('/')
    ? options.baseURL.slice(0, -1) : options.baseURL;
  if (!localBaseURL(baseURL)) throw changed();
  if (!fields(item.models) || Object.keys(item.models).length > 64) throw changed();
  const models: string[] = [];
  for (const [id, model] of Object.entries(item.models)) {
    if (!localModelId(id) || !fields(model) || !only(model, ['name', 'modelID', 'capabilities', 'limit', 'cost', pkg, settings]) ||
        (model[pkg] !== undefined && model[pkg] !== item[pkg]) ||
        (model.modelID !== undefined && model.modelID !== id)) throw changed();
    const repeated = model[settings];
    if (repeated !== undefined && (!fields(repeated) || !only(repeated, ['baseURL']) ||
        repeated.baseURL !== options.baseURL)) throw changed();
    models.push(provider + '/' + id);
  }
  const source = options.apiKey === undefined ? 'login' : 'config';
  const local: OpenCodeLocalProvider = { provider, baseURL, models, source };
  if (!validLocalProvider(local)) throw changed();
  let key = options.apiKey;
  if (source === 'login') {
    if (!auth) throw changed();
    const entry = auth.body[provider];
    if (!fields(entry) || entry.type !== 'api' || !only(entry, ['type', 'key'])) throw changed();
    key = entry.key;
  }
  if (!(source === 'login' ? auth : file)?.private) throw changed();
  if (!validZenKey(key) || JSON.stringify(local).includes(key)) throw changed();
  const sourceHash = createHash('sha256').update(file.hash + (source === 'login' ? auth!.hash : '')).digest('hex');
  return { local, key, sourceHash };
}

// A confirmed explicit turn only revalidates the exact sources of that grant.
// Inventory, probes, rename, disable and removal never touch the user's files.
export async function localBindingKey(grant: { local: OpenCodeLocalProvider; sourceHash: string }) {
  const file = await readSource(config).catch(() => { throw changed(); });
  const auth = grant.local.source === 'login' ? await readSource(login).catch(() => { throw changed(); }) : undefined;
  const current = revalidate(file, auth, grant.local.provider);
  if (current.sourceHash !== grant.sourceHash ||
      JSON.stringify(current.local) !== JSON.stringify(grant.local)) throw changed();
  return current.key;
}
