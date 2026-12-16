import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { resolveRealPath } from '../sandbox/path-policy.ts';

const CONFIG_MARKER = '# octopus:inherited-host-config';
const SYNC_MARKER = '.octopus-inherited-host-config';
const MAX_CONFIG_BYTES = 256 * 1024;
const MAX_SYNC_FILES = 256;
const MAX_SYNC_BYTES = 8 * 1024 * 1024;
const SAFE_FILES = ['AGENTS.md', 'instructions.md'] as const;
const SAFE_DIRS = ['skills', 'prompts', 'rules'] as const;
const SECRET_TOML_LINE_RE = /^\s*(?:openai_api_key|api_key|bearer_token|experimental_bearer_token|access_token|refresh_token)\s*=/i;
const STORE_LINE_RE = /^\s*cli_auth_credentials_store\s*=/i;

/**
 * Strips literal inline credential assignments from a host `config.toml` and pins
 * `cli_auth_credentials_store = "file"` so isolated/managed Codex homes never reuse
 * or collide with the OS keyring or host `auth.json`.
 */
export function sanitizeCodexConfigToml(raw: string): string {
  const lines = raw.split(/\r?\n/).filter(line => !SECRET_TOML_LINE_RE.test(line) && !STORE_LINE_RE.test(line));
  return `${CONFIG_MARKER}\ncli_auth_credentials_store = "file"\n${lines.join('\n').trimStart()}\n`;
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
    if (entry.name === 'auth.json' || entry.name.endsWith('.sqlite') || entry.name.endsWith('.sqlite-wal') || entry.name.endsWith('.sqlite-shm')) {
      continue;
    }
    copyTreeBounded(join(src, entry.name), join(dest, entry.name), budget, depth + 1);
  }
}

export function resolveHostCodexHome(explicit?: string): string {
  return explicit?.trim() || process.env.CODEX_HOME?.trim() || join(homedir(), '.codex');
}

/**
 * Synchronizes non-credential host Codex settings (`config.toml`, `AGENTS.md`, `instructions.md`,
 * `skills/`, `prompts/`, `rules/`) into an isolated or managed Codex home while strictly keeping
 * `auth.json` and session history isolated.
 */
export function syncCodexHostConfig(targetHome: string, inheritHostConfig: boolean, hostCodexHome?: string): void {
  const hostHome = resolveHostCodexHome(hostCodexHome);
  const realTarget = resolveRealPath(targetHome);
  const realHost = resolveRealPath(hostHome);
  if (!realTarget || (realHost && realHost === realTarget)) return;

  const targetConfig = join(realTarget, 'config.toml');
  const markerFile = join(realTarget, SYNC_MARKER);
  const hasMarker = existsSync(markerFile);

  if (!inheritHostConfig) {
    if (existsSync(targetConfig)) {
      try {
        const current = readFileSync(targetConfig, 'utf8');
        if (current.startsWith(CONFIG_MARKER)) rmSync(targetConfig, { force: true });
      } catch { /* ignore */ }
    }
    if (hasMarker) {
      for (const name of [...SAFE_FILES, ...SAFE_DIRS]) {
        rmSync(join(realTarget, name), { recursive: true, force: true });
      }
      rmSync(markerFile, { force: true });
    }
    return;
  }

  if (!realHost || !existsSync(realHost)) return;

  // Sync config.toml only when absent or previously managed by Octopus.
  const hostConfig = join(realHost, 'config.toml');
  const hostConfigStat = lstatSync(hostConfig, { throwIfNoEntry: false });
  const canOverwriteConfig = !existsSync(targetConfig) || (() => {
    try { return readFileSync(targetConfig, 'utf8').startsWith(CONFIG_MARKER); }
    catch { return false; }
  })();
  if (canOverwriteConfig) {
    if (hostConfigStat?.isFile() && hostConfigStat.size <= MAX_CONFIG_BYTES) {
      try {
        const sanitized = sanitizeCodexConfigToml(readFileSync(hostConfig, 'utf8'));
        writeFileSync(targetConfig, sanitized, { mode: 0o600 });
      } catch { /* ignore */ }
    } else if (existsSync(targetConfig)) {
      rmSync(targetConfig, { force: true });
    }
  }

  const budget = { files: MAX_SYNC_FILES, bytes: MAX_SYNC_BYTES };
  for (const name of SAFE_FILES) {
    const src = join(realHost, name);
    const dest = join(realTarget, name);
    const st = lstatSync(src, { throwIfNoEntry: false });
    if (st?.isFile() && st.size <= budget.bytes && budget.files > 0) {
      budget.files--;
      budget.bytes -= st.size;
      try { copyFileSync(src, dest); } catch { /* ignore */ }
    } else if (hasMarker) {
      rmSync(dest, { force: true });
    }
  }
  for (const dir of SAFE_DIRS) {
    const src = join(realHost, dir);
    const dest = join(realTarget, dir);
    if (hasMarker) rmSync(dest, { recursive: true, force: true });
    if (existsSync(src)) {
      copyTreeBounded(src, dest, budget);
    }
  }
  writeFileSync(markerFile, '1\n', { mode: 0o600 });
}
