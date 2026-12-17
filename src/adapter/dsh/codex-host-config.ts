import { existsSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { syncHostConfigProjection } from '../sandbox/host-config-sync.ts';
import { resolveRealPath } from '../sandbox/path-policy.ts';

const CONFIG_MARKER = '# octopus:inherited-host-config';
const LEGACY_SYNC_MARKER = '.octopus-inherited-host-config';
const MAX_CONFIG_BYTES = 256 * 1024;
const SAFE_FILES = ['AGENTS.md', 'instructions.md'] as const;
const SAFE_DIRS = ['skills', 'prompts', 'rules'] as const;

// Sections stripped unconditionally to prevent third-party MCP execution, host project trust leakage,
// or sandbox/environment policy overrides inside isolated/managed Codex runs.
const STRIPPED_SECTIONS = new Set([
  'mcp_servers',
  'mcp',
  'projects',
  'shell_environment_policy',
  'sandbox_workspace_write',
]);

// Extra sections stripped only for managed accounts bound to official OpenAI endpoints.
const MANAGED_STRIPPED_SECTIONS = new Set(['model_providers']);

const STRIPPED_KEY_RE =
  /^(?:openai_api_key|api_key|bearer_token|experimental_bearer_token|access_token|refresh_token|secret_key|client_secret|private_key|password|passwd|cli_auth_credentials_store|sandbox_mode|approval_policy|network_access)$/i;

const MANAGED_STRIPPED_KEY_RE = /^(?:model_provider|openai_base_url|chatgpt_base_url|base_url)$/i;

const INLINE_SECRET_RE =
  /(?:^|[{,\s])["']?(?:openai_api_key|api_key|bearer_token|experimental_bearer_token|access_token|refresh_token|authorization|x-api-key|secret|password|token)["']?\s*=/i;

function sectionRootName(headerInner: string): string {
  const first = headerInner.trim().split('.')[0]?.trim() ?? '';
  return first.replace(/^["']|["']$/g, '').toLowerCase();
}

function assignmentKeys(lhs: string): string[] {
  return lhs
    .split('.')
    .map(part => part.trim().replace(/^["']|["']$/g, '').toLowerCase())
    .filter(Boolean);
}

function countTripleQuotes(value: string, delimiter: '"""' | "'''"): number {
  let count = 0;
  let idx = 0;
  while ((idx = value.indexOf(delimiter, idx)) >= 0) {
    count++;
    idx += 3;
  }
  return count;
}

/**
 * Structurally sanitizes a host `config.toml` at the TOML section and key-assignment level:
 * - Strips high-risk sections (`[mcp_servers.*]`, `[projects.*]`, `[shell_environment_policy]`,
 *   `[sandbox_workspace_write]`) so isolated Codex runs honor Octopus's sandbox & MCP boundaries.
 * - Strips inline credential keys (bare, quoted, dotted, or inline-table secrets) and multi-line
 *   string values cleanly without leaving broken TOML syntax.
 * - In `managed` mode, also strips custom provider/endpoint overrides (`[model_providers.*]`,
 *   `model_provider`, `openai_base_url`, `chatgpt_base_url`) so host relay configs never break
 *   managed accounts.
 * - Always pins `cli_auth_credentials_store = "file"`.
 */
export function sanitizeCodexConfigToml(raw: string, options: { managed?: boolean } = {}): string {
  const managed = options.managed === true;
  const lines = raw.split(/\r?\n/);
  const kept: string[] = [];
  let skipSection = false;
  let pendingMultiline: '"""' | "'''" | undefined;
  let skippingMultiline = false;

  for (const line of lines) {
    if (pendingMultiline) {
      const closes = countTripleQuotes(line, pendingMultiline) % 2 === 1;
      if (!skippingMultiline) kept.push(line);
      if (closes) {
        pendingMultiline = undefined;
        skippingMultiline = false;
      }
      continue;
    }

    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      if (!skipSection) kept.push(line);
      continue;
    }

    const sectionMatch = /^\[\[?([^\]]+)\]\]?\s*(?:#.*)?$/.exec(trimmed);
    if (sectionMatch?.[1]) {
      const root = sectionRootName(sectionMatch[1]);
      skipSection = STRIPPED_SECTIONS.has(root) || (managed && MANAGED_STRIPPED_SECTIONS.has(root));
      if (!skipSection) kept.push(line);
      continue;
    }

    if (skipSection) {
      // Still track multi-line strings inside skipped sections so embedded `[header]` text is not misread.
      const eqIdx = line.indexOf('=');
      if (eqIdx >= 0) {
        const rhs = line.slice(eqIdx + 1).trim();
        for (const delim of ['"""', "'''"] as const) {
          if (rhs.startsWith(delim) && countTripleQuotes(rhs.slice(3), delim) % 2 === 0) {
            pendingMultiline = delim;
            skippingMultiline = true;
            break;
          }
        }
      }
      continue;
    }

    const eqIdx = line.indexOf('=');
    if (eqIdx >= 0) {
      const lhs = line.slice(0, eqIdx);
      const rhs = line.slice(eqIdx + 1).trim();
      const keys = assignmentKeys(lhs);
      const rootKey = keys[0] ?? '';
      const drop =
        STRIPPED_SECTIONS.has(rootKey) ||
        (managed && MANAGED_STRIPPED_SECTIONS.has(rootKey)) ||
        keys.some(k => STRIPPED_KEY_RE.test(k) || (managed && MANAGED_STRIPPED_KEY_RE.test(k))) ||
        (rhs.startsWith('{') && INLINE_SECRET_RE.test(rhs));

      for (const delim of ['"""', "'''"] as const) {
        if (rhs.startsWith(delim) && countTripleQuotes(rhs.slice(3), delim) % 2 === 0) {
          pendingMultiline = delim;
          skippingMultiline = drop;
          break;
        }
      }
      if (drop) continue;
    }

    kept.push(line);
  }

  return `${CONFIG_MARKER}\ncli_auth_credentials_store = "file"\n${kept.join('\n').trimStart()}\n`;
}

export function resolveHostCodexHome(explicit?: string): string {
  return explicit?.trim() || process.env.CODEX_HOME?.trim() || join(homedir(), '.codex');
}

/**
 * Synchronizes non-credential host Codex settings (`config.toml`, `AGENTS.md`, `instructions.md`,
 * `skills/`, `prompts/`, `rules/`) into an isolated or managed Codex home via the shared atomic
 * projection engine, keeping `auth.json` and session history strictly isolated.
 */
export function syncCodexHostConfig(
  targetHome: string,
  inheritHostConfig: boolean,
  hostCodexHome?: string,
  options: { managed?: boolean } = {},
): void {
  const hostHome = resolveHostCodexHome(hostCodexHome);
  const realTarget = resolveRealPath(targetHome);
  const realHost = resolveRealPath(hostHome);
  if (!realTarget || (realHost && realHost === realTarget)) return;

  const hostExists = Boolean(realHost && existsSync(realHost));
  const extraFiles: Array<{ relPath: string; content: string; mode: number; canOverwrite: (p: string) => boolean }> = [];

  if (inheritHostConfig && hostExists && realHost) {
    const hostConfig = join(realHost, 'config.toml');
    const hostConfigReal = resolveRealPath(hostConfig);
    const st = hostConfigReal ? statSync(hostConfigReal, { throwIfNoEntry: false }) : lstatSync(hostConfig, { throwIfNoEntry: false });
    if (st?.isFile() && st.size <= MAX_CONFIG_BYTES) {
      try {
        const sanitized = sanitizeCodexConfigToml(readFileSync(hostConfigReal ?? hostConfig, 'utf8'), options);
        extraFiles.push({
          relPath: 'config.toml',
          content: sanitized,
          mode: 0o600,
          canOverwrite: dest => {
            try { return readFileSync(dest, 'utf8').startsWith(CONFIG_MARKER); }
            catch { return false; }
          },
        });
      } catch { /* ignore unreadable host config */ }
    }
  }

  syncHostConfigProjection({
    targetRoot: realTarget,
    inheritHostConfig,
    hostExists,
    legacyMarker: LEGACY_SYNC_MARKER,
    legacyEntries: ['config.toml', ...SAFE_FILES, ...SAFE_DIRS],
    extraFiles,
    copyFiles: realHost ? SAFE_FILES.map(name => ({ src: join(realHost, name), relPath: name })) : [],
    copyDirs: realHost ? SAFE_DIRS.map(dir => ({ src: join(realHost, dir), relPath: dir })) : [],
  });
}
