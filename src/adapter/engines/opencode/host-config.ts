import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { NativeStorage } from '../../../core/local-agents.ts';
import { agentHomeLayout } from '../../sandbox/agent-homes.ts';
import { resolveRealPath } from '../../sandbox/path-policy.ts';

const SYNC_MARKER = '.octopus-inherited-config';
const MAX_CONFIG_BYTES = 512 * 1024;
const MAX_SYNC_FILES = 256;
const MAX_SYNC_BYTES = 8 * 1024 * 1024;
const SAFE_SUBDIRS = ['agents', 'commands', 'skills', 'instructions', 'modes', 'themes'] as const;
const SECRET_FILENAME_RE = /^(?:auth\.json|opencode\.db(?:-wal|-shm)?|.*(?:secret|token|credential|key).*\.json)$/i;

function stripJsonComments(raw: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    const next = raw[i + 1];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < raw.length && raw[i] !== '\n') i++;
      if (i < raw.length) out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) i++;
      i++;
      continue;
    }
    out += ch;
  }
  return out.replace(/,\s*([}\]])/g, '$1');
}

function isEnvReference(value: unknown): boolean {
  return typeof value === 'string' && /^\s*\{env:[^}]+\}\s*$/.test(value);
}

/** Strips literal inline API keys from provider blocks while keeping structure, models and `{env:...}` placeholders. */
export function sanitizeOpenCodeHostConfig(raw: Record<string, unknown>): Record<string, unknown> {
  const clone = structuredClone(raw);
  for (const field of ['provider', 'providers'] as const) {
    const group = clone[field];
    if (!group || typeof group !== 'object' || Array.isArray(group)) continue;
    for (const entry of Object.values(group as Record<string, unknown>)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const rec = entry as Record<string, unknown>;
      if ('apiKey' in rec && !isEnvReference(rec.apiKey)) delete rec.apiKey;
      const options = rec.options;
      if (options && typeof options === 'object' && !Array.isArray(options)) {
        const opts = options as Record<string, unknown>;
        if ('apiKey' in opts && !isEnvReference(opts.apiKey)) delete opts.apiKey;
      }
    }
  }
  return clone;
}

function copyTreeBounded(src: string, dest: string, budget: { files: number; bytes: number }, depth = 0): void {
  if (depth > 8 || budget.files <= 0 || budget.bytes <= 0) return;
  const st = lstatSync(src, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink()) return;
  if (st.isFile()) {
    if (st.size > budget.bytes) return;
    budget.files--;
    budget.bytes -= st.size;
    copyFileSync(src, dest);
    return;
  }
  if (!st.isDirectory()) return;
  mkdirSync(dest, { recursive: true, mode: 0o700 });
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    if (budget.files <= 0 || budget.bytes <= 0) break;
    if (entry.name.startsWith('.') || SECRET_FILENAME_RE.test(entry.name)) continue;
    copyTreeBounded(join(src, entry.name), join(dest, entry.name), budget, depth + 1);
  }
}

export function resolveHostOpenCodeConfigHome(explicit?: string): string {
  return explicit?.trim() || process.env.XDG_CONFIG_HOME?.trim() || join(homedir(), '.config');
}

/**
 * Prepares the `XDG_CONFIG_HOME` directory for OpenCode.
 * - When `inheritHostConfig` is false, returns `undefined` (caller uses a blank temp config home).
 * - In `shared` mode with inheritance enabled, returns the host `XDG_CONFIG_HOME`.
 * - In `isolated` mode with inheritance enabled, projects a sanitized copy of host config (stripping
 *   literal `apiKey` values so host credentials are never implicitly reused) under `<stateDir>/isolated-homes/opencode/config`.
 */
export function prepareOpenCodeConfigHome(options: {
  stateDir?: string | undefined;
  nativeStorage?: NativeStorage | undefined;
  inheritHostConfig?: boolean | undefined;
  hostConfigHome?: string | undefined;
}): string | undefined {
  if (options.inheritHostConfig === false) return undefined;
  const hostRoot = resolveHostOpenCodeConfigHome(options.hostConfigHome);
  if (options.nativeStorage !== 'isolated') {
    return existsSync(join(hostRoot, 'opencode')) ? hostRoot : undefined;
  }
  if (!options.stateDir) return undefined;
  const resolvedState = resolve(options.stateDir);
  mkdirSync(resolvedState, { recursive: true, mode: 0o700 });
  const canonicalState = resolveRealPath(resolvedState) ?? resolvedState;
  const configRoot = agentHomeLayout(canonicalState, 'opencode').configDir;
  const targetDir = join(configRoot, 'opencode');
  const hostDir = join(hostRoot, 'opencode');
  mkdirSync(targetDir, { recursive: true, mode: 0o700 });

  if (!existsSync(hostDir) || resolveRealPath(hostDir) === resolveRealPath(targetDir)) {
    return configRoot;
  }

  // Re-sync cleanly when host config directory exists.
  const configFile = ['opencode.json', 'opencode.jsonc']
    .map(name => join(hostDir, name))
    .find(file => {
      const st = lstatSync(file, { throwIfNoEntry: false });
      return st?.isFile() && st.size <= MAX_CONFIG_BYTES;
    });
  const targetJson = join(targetDir, 'opencode.json');
  if (configFile) {
    try {
      const parsed = JSON.parse(stripJsonComments(readFileSync(configFile, 'utf8'))) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const sanitized = sanitizeOpenCodeHostConfig(parsed as Record<string, unknown>);
        writeFileSync(targetJson, JSON.stringify(sanitized, null, 2) + '\n', { mode: 0o600 });
      }
    } catch { /* ignore unreadable/malformed host json */ }
  } else if (existsSync(join(targetDir, SYNC_MARKER))) {
    rmSync(targetJson, { force: true });
  }

  const budget = { files: MAX_SYNC_FILES, bytes: MAX_SYNC_BYTES };
  for (const sub of SAFE_SUBDIRS) {
    const srcSub = join(hostDir, sub);
    const destSub = join(targetDir, sub);
    rmSync(destSub, { recursive: true, force: true });
    if (existsSync(srcSub)) {
      copyTreeBounded(srcSub, destSub, budget);
    }
  }
  writeFileSync(join(targetDir, SYNC_MARKER), '1\n', { mode: 0o600 });
  return configRoot;
}
