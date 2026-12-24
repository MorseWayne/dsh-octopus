import { isValidAgentId } from './agent-adapter.ts';

export const MAX_CUSTOM_ACP_AGENTS = 8;
export const MAX_CUSTOM_ACP_ARGS = 32;
export const MAX_CUSTOM_ACP_ENV_ALLOWLIST = 32;

const RESERVED_BUILTIN_IDS = new Set(['codex', 'agy']);
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const UNSAFE_TEXT = /[\p{Cc}\u2028\u2029\u200E\u200F\u202A-\u202E\u2066-\u2069]/u;
const SEMVER_FLOOR_RE = /^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/;

export type GenericAcpMcpBridgeMode = 'none' | 'http';

export interface GenericAcpAgentConfig {
  /** Unique agent ID matching AGENT_ID_PATTERN; must not collide with built-in IDs. */
  id: string;
  /** Human-readable display label shown in Workbench and routing explanations. */
  label: string;
  /** Executable name on PATH or absolute path. */
  command: string;
  /** CLI arguments passed to start ACP over stdio (e.g. ['acp'] or ['--experimental-acp']). */
  args: string[];
  /** Optional minimum semver version checked against initialize.agentInfo.version. */
  minimumVersion?: string;
  /** Fallback model ID when the ACP peer does not advertise a model catalog during probe. */
  defaultModel?: string;
  /** Explicit host environment variable names forwarded into the confined child process. */
  envAllowlist?: string[];
  /** Legacy optional provider hint kept for config compatibility (defaults to 'acp'). */
  atlasProvider?: string;
  /** Whether to attach the per-turn HTTP MCP bridge when advertised by the peer. */
  mcpBridge?: GenericAcpMcpBridgeMode;
}

export interface GenericAcpTemplate {
  readonly templateId: string;
  readonly name: string;
  readonly descriptionEn: string;
  readonly descriptionZh: string;
  readonly config: GenericAcpAgentConfig;
}

/**
 * Pure configuration presets for well-known open-source ACP-capable CLIs.
 * Zero engine-specific code: every template runs through the exact same GenericAcpAdapter.
 */
export const GENERIC_ACP_TEMPLATES: readonly GenericAcpTemplate[] = Object.freeze([
  {
    templateId: 'opencode',
    name: 'OpenCode (ACP)',
    descriptionEn: 'OpenCode CLI over standard ACP stdio (opencode acp), with a separate session database.',
    descriptionZh: 'OpenCode 开源编程代理，通过标准 ACP 协议（opencode acp）接入，使用独立的会话数据库。',
    config: {
      id: 'opencode',
      label: 'OpenCode',
      command: 'opencode',
      args: ['acp'],
      atlasProvider: 'opencode',
      mcpBridge: 'http',
    },
  },
  {
    templateId: 'gemini-cli',
    name: 'Gemini CLI (ACP)',
    descriptionEn: 'Google Gemini CLI over standard ACP stdio (--experimental-acp).',
    descriptionZh: 'Google Gemini CLI，通过标准 ACP 协议（--experimental-acp）接入。',
    config: {
      id: 'gemini-cli',
      label: 'Gemini CLI',
      command: 'gemini',
      args: ['--experimental-acp'],
      defaultModel: 'gemini-2.5-pro',
      envAllowlist: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION'],
      atlasProvider: 'google',
      mcpBridge: 'http',
    },
  },
  {
    templateId: 'goose',
    name: 'Goose (ACP)',
    descriptionEn: 'Block Goose coding agent over standard ACP stdio (goose acp).',
    descriptionZh: 'Block Goose 开源编程代理，通过标准 ACP 协议（goose acp）接入。',
    config: {
      id: 'goose',
      label: 'Goose',
      command: 'goose',
      args: ['acp'],
      envAllowlist: ['GOOSE_PROVIDER', 'GOOSE_MODEL', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GOOGLE_API_KEY'],
      atlasProvider: 'acp',
      mcpBridge: 'http',
    },
  },
  {
    templateId: 'custom-acp',
    name: 'Custom ACP CLI',
    descriptionEn: 'Any local CLI implementing Zed Agent Client Protocol v1 over stdio.',
    descriptionZh: '任意实现了标准 ACP v1（JSON-RPC over stdio）协议的本地 CLI。',
    config: {
      id: 'custom-acp',
      label: 'Custom ACP',
      command: 'my-acp-agent',
      args: ['acp'],
      atlasProvider: 'acp',
      mcpBridge: 'http',
    },
  },
]);

function fail(path: string, message: string): never {
  throw new TypeError(`${path}: ${message}`);
}

function ownRecord(value: unknown, path: string, allowed: readonly string[]): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail(path, 'must be a plain object');
  const proto = Object.getPrototypeOf(value);
  if (proto !== null && proto !== Object.prototype) fail(path, 'must be a plain object');
  const out: Record<string, unknown> = Object.create(null);
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string') fail(path, 'symbol fields are not allowed');
    if (UNSAFE_KEYS.has(key)) fail(path, `unsafe key ${JSON.stringify(key)}`);
    if (!allowed.includes(key)) fail(`${path}.${key}`, 'unknown field');
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (!desc || !Object.hasOwn(desc, 'value')) fail(`${path}.${key}`, 'must be an own data property');
    out[key] = desc.value;
  }
  return out;
}

function cleanSingleLine(value: unknown, maxLen: number, path: string): string {
  if (typeof value !== 'string') fail(path, 'must be a string');
  if (UNSAFE_TEXT.test(value)) fail(path, 'must be single-line text without control characters');
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen) fail(path, `must be 1..${maxLen} characters`);
  return trimmed;
}

export function isReservedBuiltinAgentId(id: string): boolean {
  return RESERVED_BUILTIN_IDS.has(id);
}

export function parseGenericAcpAgents(input: unknown, basePath = 'routing.localAgents.customAcpAgents'): GenericAcpAgentConfig[] {
  if (!Array.isArray(input) || Object.getPrototypeOf(input) !== Array.prototype) {
    fail(basePath, 'must be a plain array');
  }
  if (input.length > MAX_CUSTOM_ACP_AGENTS) {
    fail(basePath, `must contain at most ${MAX_CUSTOM_ACP_AGENTS} entries`);
  }
  const seen = new Set<string>();
  const out: GenericAcpAgentConfig[] = [];
  for (let i = 0; i < input.length; i++) {
    const rowPath = `${basePath}[${i}]`;
    const row = ownRecord(input[i], rowPath, [
      'id', 'label', 'command', 'args', 'minimumVersion', 'defaultModel', 'envAllowlist', 'atlasProvider', 'mcpBridge',
    ]);
    const id = cleanSingleLine(row.id, 32, `${rowPath}.id`);
    if (!isValidAgentId(id)) fail(`${rowPath}.id`, 'invalid agent ID (use lowercase letters, digits, hyphens)');
    if (RESERVED_BUILTIN_IDS.has(id)) fail(`${rowPath}.id`, `cannot override built-in agent "${id}"`);
    if (seen.has(id)) fail(`${rowPath}.id`, `duplicate custom ACP agent ID "${id}"`);
    seen.add(id);

    const label = cleanSingleLine(row.label, 64, `${rowPath}.label`);
    const command = cleanSingleLine(row.command, 512, `${rowPath}.command`);

    let args: string[] = [];
    if (Object.hasOwn(row, 'args') && row.args !== undefined) {
      if (!Array.isArray(row.args) || Object.getPrototypeOf(row.args) !== Array.prototype) {
        fail(`${rowPath}.args`, 'must be a plain string array');
      }
      if (row.args.length > MAX_CUSTOM_ACP_ARGS) {
        fail(`${rowPath}.args`, `must contain at most ${MAX_CUSTOM_ACP_ARGS} arguments`);
      }
      args = row.args.map((arg, idx) => cleanSingleLine(arg, 256, `${rowPath}.args[${idx}]`));
    }

    const parsed: GenericAcpAgentConfig = { id, label, command, args };

    if (Object.hasOwn(row, 'minimumVersion') && row.minimumVersion !== undefined) {
      const ver = cleanSingleLine(row.minimumVersion, 48, `${rowPath}.minimumVersion`);
      if (!SEMVER_FLOOR_RE.test(ver)) fail(`${rowPath}.minimumVersion`, 'must be a semver string (e.g. 1.0.0)');
      parsed.minimumVersion = ver;
    }

    if (Object.hasOwn(row, 'defaultModel') && row.defaultModel !== undefined) {
      parsed.defaultModel = cleanSingleLine(row.defaultModel, 128, `${rowPath}.defaultModel`);
    }

    if (Object.hasOwn(row, 'envAllowlist') && row.envAllowlist !== undefined) {
      if (!Array.isArray(row.envAllowlist) || Object.getPrototypeOf(row.envAllowlist) !== Array.prototype) {
        fail(`${rowPath}.envAllowlist`, 'must be a plain string array');
      }
      if (row.envAllowlist.length > MAX_CUSTOM_ACP_ENV_ALLOWLIST) {
        fail(`${rowPath}.envAllowlist`, `must contain at most ${MAX_CUSTOM_ACP_ENV_ALLOWLIST} entries`);
      }
      const uniqueEnv: string[] = [];
      const seenEnv = new Set<string>();
      for (let j = 0; j < row.envAllowlist.length; j++) {
        const name = cleanSingleLine(row.envAllowlist[j], 64, `${rowPath}.envAllowlist[${j}]`);
        if (!ENV_NAME_RE.test(name)) fail(`${rowPath}.envAllowlist[${j}]`, 'invalid environment variable name');
        if (!seenEnv.has(name)) {
          seenEnv.add(name);
          uniqueEnv.push(name);
        }
      }
      uniqueEnv.sort();
      if (uniqueEnv.length) parsed.envAllowlist = uniqueEnv;
    }

    if (Object.hasOwn(row, 'atlasProvider') && row.atlasProvider !== undefined) {
      parsed.atlasProvider = cleanSingleLine(row.atlasProvider, 48, `${rowPath}.atlasProvider`);
    }

    if (Object.hasOwn(row, 'mcpBridge') && row.mcpBridge !== undefined) {
      if (row.mcpBridge !== 'none' && row.mcpBridge !== 'http') {
        fail(`${rowPath}.mcpBridge`, 'expected "none" or "http"');
      }
      parsed.mcpBridge = row.mcpBridge;
    }

    out.push(parsed);
  }
  out.sort((a, b) => a.id.localeCompare(b.id, 'en'));
  return out;
}

export function genericAcpConfigFingerprint(agents: readonly GenericAcpAgentConfig[] | undefined): string {
  if (!agents?.length) return '';
  return JSON.stringify([...agents].sort((a, b) => a.id.localeCompare(b.id, 'en')));
}

export function createOpenCodeGenericAcpConfig(command?: string): GenericAcpAgentConfig {
  const preset = GENERIC_ACP_TEMPLATES.find(t => t.templateId === 'opencode')!.config;
  const trimmed = command?.trim();
  return {
    ...preset,
    command: trimmed || preset.command,
    args: [...preset.args],
    ...(preset.envAllowlist ? { envAllowlist: [...preset.envAllowlist] } : {}),
  };
}
