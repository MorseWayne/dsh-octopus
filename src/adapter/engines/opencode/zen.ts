import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { Writable } from 'node:stream';
import { checkSelection, modelSettings, type OpenCodeSelection } from './catalog.ts';
import { isOpenCodeModelId } from '../../../core/opencode.ts';
import type { OpenCodeMcpGrant } from './mcp.ts';

export interface ZenIdentity {
  digest: string;
  binding: string;
  readKey(): Promise<string>;
}

export function validZenKey(key: unknown): key is string {
  // Bearer token characters exclude OpenCode config substitutions, newlines and whitespace.
  return typeof key === 'string' && key.length >= 16 && key.length <= 512 && /^[a-zA-Z0-9._~+/-]+=*$/.test(key);
}

type Grant = Pick<OpenCodeMcpGrant, 'serverName' | 'toolNames'> & { context?: unknown };

export function zenTools(mcp?: Grant) {
  if (mcp && (mcp.context || mcp.serverName !== 'dsh_octopus' || !mcp.toolNames.length || mcp.toolNames.length > 2 ||
      mcp.toolNames.some(name => name !== 'team_task_get' && name !== 'team_task_list')))
    throw new Error('Invalid OpenCode MCP grant');
  return mcp?.toolNames.map(name => 'dsh_octopus_' + name) ?? [];
}

export function zenConfig(model: string, apiKey: string, mcp?: Grant, selection?: OpenCodeSelection, effort?: string) {
  checkSelection(model, selection, true, effort);
  if (!isOpenCodeModelId(model) || !validZenKey(apiKey)) throw new Error('Invalid OpenCode model or credential');
  const tools = zenTools(mcp);
  return {
    ...modelSettings(model),
    providers: { opencode: { settings: { apiKey } } },
    policies: [
      { action: 'provider.use', resource: '*', effect: 'deny' },
      { action: 'provider.use', resource: 'opencode', effect: 'allow' },
      ...['plugin.use', 'skill.use', 'websearch.use', 'integration.connect', 'tool.use'].map(action =>
        ({ action, resource: '*', effect: 'deny' })),
      ...tools.map(name => ({ action: 'tool.use', resource: name + ':*', effect: 'allow' })),
    ],
    permissions: [
      { action: '*', resource: '*', effect: 'deny' },
      ...tools.map(action => ({ action, resource: '*', effect: 'allow' })),
    ],
  };
}

// FD 3 is the verified executable. bwrap consumes FD 4 before the shell starts.
// The caller creates an empty mount point under the read-only /rules directory.
export const zenMount = ['--perms', '0400', '--ro-bind-data', '4', '/rules/opencode.json'] as const;

export function deliverZenConfig(child: ChildProcessWithoutNullStreams,
  config: ReturnType<typeof zenConfig | typeof import('./local-provider.ts').localProviderConfig>): Promise<void> {
  const pipe = child.stdio[4] as Writable | null;
  if (!pipe?.writable) throw new Error('Missing OpenCode configuration pipe');
  const bytes = Buffer.from(JSON.stringify(config));
  return new Promise<void>((resolve, reject) => {
    const fail = () => reject(new Error('OpenCode configuration delivery failed'));
    pipe.on('error', fail);
    pipe.once('close', () => { if (!pipe.writableFinished) fail(); });
    pipe.end(bytes, (error?: Error | null) => error ? fail() : resolve());
  }).finally(() => {
    // Node implements a child pipe with a duplex socket. Close our end fully
    // after the write, so bwrap's read-to-EOF cannot wait on the reverse half.
    pipe.destroy();
    bytes.fill(0);
  });
}
