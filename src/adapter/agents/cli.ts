import { accessSync, constants } from 'node:fs';
import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, delimiter, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { LocalAgentId, LocalAgentStatus, LocalAgentEntryConfig } from '../../core/local-agents.ts';
import type { AgentAdapter } from './types.ts';

const execFileAsync = promisify(execFile);
const VERSION_TIMEOUT_MS = 5_000;
function isExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function candidateBinaryPaths(id: LocalAgentId, env: NodeJS.ProcessEnv = process.env): string[] {
  const home = env.HOME || homedir();
  const pathDirs = (env.PATH ?? '').split(delimiter).filter(Boolean);
  const commonDirs = id === 'opencode' ? [join(home, '.opencode', 'bin')] : [
    join(home, '.local', 'bin'),
    '/usr/local/bin',
    '/opt/homebrew/bin',
    ...(id === 'codex' ? [join(home, '.codex', 'packages', 'standalone', 'current', 'bin')] : []),
  ];
  const seen = new Set<string>();
  const candidates: string[] = [];
  for (const dir of [...pathDirs, ...commonDirs]) {
    const full = resolve(dir, id);
    if (!seen.has(full)) {
      seen.add(full);
      candidates.push(full);
    }
  }
  return candidates;
}

export function resolveLocalAgentCommand(
  id: LocalAgentId,
  configuredCommand?: string,
  env: NodeJS.ProcessEnv = process.env,
): { command?: string; error?: string } {
  const custom = configuredCommand?.trim();
  if (custom && !(id === 'opencode' && custom === id)) {
    if (custom.includes('/') || custom.includes('\\')) {
      const full = id === 'opencode' && custom.startsWith('~/') ? resolve(env.HOME || homedir(), custom.slice(2)) : resolve(custom);
      return isExecutable(full)
        ? { command: full }
        : { error: `Configured ${id} executable not found or not executable: ${custom}` };
    }
    for (const dir of (env.PATH ?? '').split(delimiter).filter(Boolean)) {
      const full = resolve(dir, custom);
      if (isExecutable(full)) return { command: full };
    }
    const homeBin = resolve(env.HOME || homedir(), '.local', 'bin', custom);
    if (isExecutable(homeBin)) return { command: homeBin };
    return { error: `Configured ${id} executable "${custom}" not found on PATH` };
  }

  for (const candidate of candidateBinaryPaths(id, env)) {
    if (isExecutable(candidate)) return { command: candidate };
  }
  return { error: `${id} CLI not detected` };
}

export function envWithBinaryDir(command: string, baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const dir = dirname(command);
  const current = baseEnv.PATH ?? '';
  const parts = current.split(delimiter).filter(Boolean);
  if (parts.includes(dir)) return { ...baseEnv };
  return { ...baseEnv, PATH: [dir, ...parts].join(delimiter) };
}

function ensureLoopbackNoProxy(env: NodeJS.ProcessEnv): void {
  const existing = (env.NO_PROXY ?? env.no_proxy ?? '').split(',').map(s => s.trim()).filter(Boolean);
  for (const host of ['127.0.0.1', 'localhost']) {
    if (!existing.includes(host)) existing.push(host);
  }
  const combined = existing.join(',');
  env.NO_PROXY = combined;
  env.no_proxy = combined;
}

const ISOLATED_STRIP_EXACT = new Set([
  'CODEX_HOME',
  'CODEX_API_KEY',
  'OPENCODE_DB',
  'OPENCODE_CONFIG',
  'OPENCODE_CONFIG_DIR',
  'OPENCODE_CONFIG_CONTENT',
  'OPENCODE_API_KEY',
  'OPENCODE_SERVER_PASSWORD',
  'XDG_DATA_HOME',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'AWS_ACCESS_KEY_ID',
  'AWS_SECRET_ACCESS_KEY',
  'AWS_SESSION_TOKEN',
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GITLAB_TOKEN',
  'NPM_TOKEN',
]);

const ISOLATED_STRIP_PREFIXES = [
  'OPENAI_',
  'CHATGPT_',
  'ANTHROPIC_',
  'GEMINI_',
  'OPENROUTER_',
  'DEEPSEEK_',
  'AZURE_OPENAI_',
] as const;

const ISOLATED_STRIP_SECRET_RE = /(?:^|_)(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|REFRESH_TOKEN|SECRET_KEY|CLIENT_SECRET|PRIVATE_KEY|PASSWORD|PASSWD|CREDENTIALS?)$/i;

/**
 * Builds a subprocess environment for an isolated or managed local agent.
 * Inherits host runtime settings (proxies, CA bundles, PATH, locale, etc.)
 * while blacklisting host credentials, provider overrides, and host XDG/CODEX pointers.
 */
export function buildIsolatedAgentEnv(
  overrides: NodeJS.ProcessEnv = {},
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (ISOLATED_STRIP_EXACT.has(upper)) continue;
    if (ISOLATED_STRIP_PREFIXES.some(prefix => upper.startsWith(prefix))) continue;
    if (ISOLATED_STRIP_SECRET_RE.test(upper)) continue;
    env[key] = value;
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  ensureLoopbackNoProxy(env);
  return env;
}

export function envForLocalAgent(
  id: LocalAgentId,
  command: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env = envWithBinaryDir(command, baseEnv);
  ensureLoopbackNoProxy(env);
  if (id === 'agy') {
    // Prevent AGY CLI from silently replacing itself mid-probe or mid-run.
    env.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
  }
  return env;
}

async function readVersion(id: LocalAgentId, command: string, signal?: AbortSignal, env?: NodeJS.ProcessEnv): Promise<string | undefined> {
  try {
    const { stdout, stderr } = await execFileAsync(command, ['--version'], {
      timeout: VERSION_TIMEOUT_MS,
      env: envForLocalAgent(id, command, env),
      ...(signal ? { signal } : {}),
    });
    const text = (stdout || stderr).trim().split(/\r?\n/)[0]?.trim() ?? '';
    const match = /\d+\.\d+\.\d+(?:[-+.\w]*)?/.exec(text);
    return match ? match[0] : (text || undefined);
  } catch {
    return undefined;
  }
}

export type ProbeOutput = Pick<LocalAgentStatus, 'models' | 'signedIn' | 'quota' | 'defaultServiceTier' | 'error'> & {
  available?: boolean;
  unavailableReason?: LocalAgentStatus['unavailableReason'];
};

export function cliProbe(id: string, label: string, probeModels: (command: string, signal?: AbortSignal) => Promise<ProbeOutput>, env?: NodeJS.ProcessEnv): AgentAdapter['probe'] {
  return async (entry: LocalAgentEntryConfig, options) => {
    options?.signal?.throwIfAborted();
    const base = { id, label, enabled: entry.enabled, probedAt: Date.now() };
    const { command, error } = resolveLocalAgentCommand(id, entry.command);
    if (!command) return { ...base, available: false, unavailableReason: 'missing-executable', models: [], ...(error ? { error } : {}) };
    const versionPromise = readVersion(id, command, options?.signal, env);
    try {
      const [version, probe] = await Promise.all([versionPromise, probeModels(command, options?.signal)]);
      const { available: explicitAvailable, unavailableReason: explicitReason, ...restProbe } = probe;
      const available = (explicitAvailable ?? true) && probe.signedIn !== false && probe.models.length > 0;
      const unavailableReason = explicitReason ?? (probe.signedIn === false ? 'signed-out' : undefined);
      return { ...base, command, ...restProbe, available, ...(version ? { version } : {}),
        ...(unavailableReason ? { unavailableReason } : {}),
        ...(!available && !probe.error ? { error: probe.signedIn === false ? `${label} is not signed in` : `${label} reported no available models` } : {}) };
    } catch (err) {
      const version = await versionPromise;
      return { ...base, command, available: false, models: [], ...(version ? { version } : {}),
        error: err instanceof Error ? err.message.slice(0, 240) : String(err) };
    }
  };
}
