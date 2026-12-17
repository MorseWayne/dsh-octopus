import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { DEFAULT_NATIVE_STORAGE, type NativeStorage } from '../../../core/local-agents.ts';
import { agentHomeLayout } from '../../sandbox/agent-homes.ts';
import { syncHostConfigProjection } from '../../sandbox/host-config-sync.ts';
import { resolveRealPath } from '../../sandbox/path-policy.ts';

const LEGACY_SYNC_MARKER = '.octopus-inherited-config';
const MAX_CONFIG_BYTES = 512 * 1024;
const SAFE_SUBDIRS = ['agents', 'commands', 'skills', 'instructions', 'modes', 'themes'] as const;
const SAFE_FILES = ['AGENTS.md'] as const;

// Whitelisted non-execution, non-credential top-level OpenCode config keys.
// Explicitly excludes `mcp`, `plugin`, `plugins`, `permission`, `permissions`, `automations`,
// `tools`, `share`, `autoupdate`, `update`, and `command` so host side-effect configs never bypass S3/S5.
const ALLOWED_TOP_LEVEL_KEYS = new Set([
  '$schema',
  'model',
  'small_model',
  'default_agent',
  'provider',
  'providers',
  'agent',
  'agents',
  'instructions',
  'theme',
  'keybinds',
  'username',
  'formatter',
  'layout',
  'tui',
  'compaction',
]);

const SECRET_KEY_RE =
  /(?:^|[_-])(?:api[_-]?key|apikey|token|secret|password|passwd|authorization|credential|cookie|bearer|private[_-]?key|client[_-]?secret|access[_-]?key[_-]?id|secret[_-]?access[_-]?key)$|^x-api-key$/i;

const FILE_REF_RE = /^\s*\{file:[^}]+\}\s*$/i;

/** Strips JSONC comments and trailing commas strictly outside string literals. */
export function stripJsonComments(raw: string): string {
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
    if (ch === ',') {
      // Look ahead past whitespace & comments for a closing `}` or `]`.
      let j = i + 1;
      while (j < raw.length) {
        const c = raw[j]!;
        if (c === ' ' || c === '\t' || c === '\r' || c === '\n') {
          j++;
        } else if (c === '/' && raw[j + 1] === '/') {
          j += 2;
          while (j < raw.length && raw[j] !== '\n') j++;
        } else if (c === '/' && raw[j + 1] === '*') {
          j += 2;
          while (j < raw.length && !(raw[j] === '*' && raw[j + 1] === '/')) j++;
          j += 2;
        } else {
          break;
        }
      }
      if (raw[j] === '}' || raw[j] === ']') continue;
    }
    out += ch;
  }
  return out;
}

export function parseOpenCodeConfigFile(configDir: string): Record<string, unknown> | undefined {
  for (const name of ['opencode.json', 'opencode.jsonc']) {
    const candidate = join(configDir, name);
    const real = resolveRealPath(candidate);
    if (!real) continue;
    const st = statSync(real, { throwIfNoEntry: false });
    if (!st?.isFile() || st.size > MAX_CONFIG_BYTES) continue;
    try {
      const parsed = JSON.parse(stripJsonComments(readFileSync(real, 'utf8'))) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch { /* ignore malformed json */ }
  }
  return undefined;
}

function isEnvReference(value: unknown): boolean {
  return typeof value === 'string' && /^\s*\{env:[^}]+\}\s*$/.test(value);
}

function sanitizeValue(value: unknown): unknown {
  if (typeof value === 'string') {
    return FILE_REF_RE.test(value) ? undefined : value;
  }
  if (Array.isArray(value)) {
    return value.map(sanitizeValue).filter(item => item !== undefined);
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY_RE.test(k) && !isEnvReference(v)) continue;
      const cleaned = sanitizeValue(v);
      if (cleaned !== undefined) out[k] = cleaned;
    }
    return out;
  }
  return value;
}

/**
 * Projects only safe, non-execution top-level keys from a host `opencode.json(c)` and recursively
 * strips inline credentials (`apiKey`, auth headers, tokens, `{file:...}` secret refs) while preserving
 * non-secret structure, models, and `{env:...}` placeholders.
 */
export function sanitizeOpenCodeHostConfig(raw: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!ALLOWED_TOP_LEVEL_KEYS.has(key)) continue;
    const cleaned = sanitizeValue(value);
    if (cleaned !== undefined) result[key] = cleaned;
  }
  return result;
}

export function resolveHostOpenCodeConfigHome(explicit?: string): string {
  const custom = explicit?.trim();
  if (custom) return custom;
  const xdg = process.env.XDG_CONFIG_HOME?.trim();
  if (xdg && isAbsolute(xdg)) return xdg;
  return join(homedir(), '.config');
}

export function prepareOpenCodeConfigHomeWithFingerprint(options: {
  stateDir?: string | undefined;
  nativeStorage?: NativeStorage | undefined;
  inheritHostConfig?: boolean | undefined;
  hostConfigHome?: string | undefined;
}): { configHome: string | undefined; fingerprint: string } {
  const nativeStorage = options.nativeStorage ?? (options.stateDir ? DEFAULT_NATIVE_STORAGE : 'shared');
  const hostRoot = resolveHostOpenCodeConfigHome(options.hostConfigHome);

  if (options.inheritHostConfig === false) {
    // Clean up any previously projected files in isolated config home when inheritance is disabled.
    if (nativeStorage === 'isolated' && options.stateDir) {
      const canonicalState = resolveRealPath(resolve(options.stateDir));
      if (canonicalState) {
        const targetDir = join(agentHomeLayout(canonicalState, 'opencode').configDir, 'opencode');
        if (existsSync(targetDir)) {
          syncHostConfigProjection({
            targetRoot: targetDir,
            inheritHostConfig: false,
            hostExists: false,
            stateDir: canonicalState,
            legacyMarker: LEGACY_SYNC_MARKER,
            legacyEntries: ['opencode.json', ...SAFE_FILES, ...SAFE_SUBDIRS],
          });
        }
      }
    }
    return { configHome: undefined, fingerprint: '' };
  }

  if (nativeStorage !== 'isolated') {
    const hostDir = join(hostRoot, 'opencode');
    if (!existsSync(hostDir)) return { configHome: undefined, fingerprint: '' };
    const parsed = parseOpenCodeConfigFile(hostDir);
    const fp = parsed ? JSON.stringify(parsed).length.toString(36) : 'dir';
    return { configHome: hostRoot, fingerprint: `shared:${hostRoot}:${fp}` };
  }

  if (!options.stateDir) return { configHome: undefined, fingerprint: '' };
  const resolvedState = resolve(options.stateDir);
  mkdirSync(resolvedState, { recursive: true, mode: 0o700 });
  const canonicalState = resolveRealPath(resolvedState) ?? resolvedState;
  const configRoot = agentHomeLayout(canonicalState, 'opencode').configDir;
  const targetDir = join(configRoot, 'opencode');
  const hostDir = join(hostRoot, 'opencode');
  mkdirSync(targetDir, { recursive: true, mode: 0o700 });

  const realHostDir = resolveRealPath(hostDir);
  const realTargetDir = resolveRealPath(targetDir) ?? targetDir;
  if (realHostDir && realHostDir === realTargetDir) {
    return { configHome: configRoot, fingerprint: '' };
  }

  const hostExists = Boolean(realHostDir && existsSync(realHostDir));
  const extraFiles: Array<{ relPath: string; content: string; mode: number }> = [];
  if (hostExists && realHostDir) {
    const parsed = parseOpenCodeConfigFile(realHostDir);
    if (parsed) {
      const sanitized = sanitizeOpenCodeHostConfig(parsed);
      extraFiles.push({
        relPath: 'opencode.json',
        content: JSON.stringify(sanitized, null, 2) + '\n',
        mode: 0o600,
      });
    }
  }

  const fingerprint = syncHostConfigProjection({
    targetRoot: realTargetDir,
    inheritHostConfig: true,
    hostExists,
    stateDir: canonicalState,
    legacyMarker: LEGACY_SYNC_MARKER,
    legacyEntries: ['opencode.json', ...SAFE_FILES, ...SAFE_SUBDIRS],
    extraFiles,
    copyFiles: realHostDir ? SAFE_FILES.map(name => ({ src: join(realHostDir, name), relPath: name })) : [],
    copyDirs: realHostDir ? SAFE_SUBDIRS.map(sub => ({ src: join(realHostDir, sub), relPath: sub })) : [],
  });

  return { configHome: configRoot, fingerprint };
}

/**
 * Prepares the `XDG_CONFIG_HOME` directory for OpenCode.
 * - When `inheritHostConfig` is false, cleans up stale projected config and returns `undefined`.
 * - In `shared` mode with inheritance enabled, returns the host `XDG_CONFIG_HOME`.
 * - In `isolated` mode with inheritance enabled, atomically projects a sanitized copy of host config
 *   under `<stateDir>/isolated-homes/opencode/config`.
 */
export function prepareOpenCodeConfigHome(options: {
  stateDir?: string | undefined;
  nativeStorage?: NativeStorage | undefined;
  inheritHostConfig?: boolean | undefined;
  hostConfigHome?: string | undefined;
}): string | undefined {
  return prepareOpenCodeConfigHomeWithFingerprint(options).configHome;
}
