import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { SessionId } from '@deepseek-ai/dsh-session';
import type {} from '@deepseek-ai/dsh-session-data';
import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { isWithinRoots } from '../sandbox/path-policy.ts';

const keys = ['sandboxMode', 'workingDirectory', 'workingDirectoryHost'] as const;
const environmentKeys = ['environment'] as const;
function denied(): never { throw new Error('target_write_denied'); }

interface WorkspaceEnvironmentRegistry {
  environments?: {
    get?(id: string): { resources?: readonly { path?: unknown }[] } | undefined;
  };
}

function resolveEnvironmentDirectories(ctx: Context, envState: unknown, mainDir: string | null): string[] {
  if (!envState || typeof envState !== 'object' || Array.isArray(envState)) return [];
  const envId = (envState as { id?: unknown }).id;
  if (typeof envId !== 'string' || !envId) return [];
  const registry = ctx.get('workspaceRegistry') as WorkspaceEnvironmentRegistry | undefined;
  const resources = registry?.environments?.get?.(envId)?.resources;
  if (!Array.isArray(resources) || !resources.length) return [];
  let canonicalMain: string | undefined;
  if (mainDir) {
    try { canonicalMain = realpathSync.native(mainDir); } catch { canonicalMain = mainDir; }
  }
  const resolved: string[] = [];
  for (const resource of resources) {
    const candidate = resource?.path;
    if (typeof candidate !== 'string' || !isAbsolute(candidate) || candidate.includes('\0')) continue;
    try {
      const real = realpathSync.native(candidate);
      if (real !== candidate || !lstatSync(real).isDirectory()) continue;
      if (canonicalMain && real === canonicalMain) continue;
      if (!resolved.includes(real)) resolved.push(real);
    } catch { /* Missing or unreadable environment directory cannot grant writes. */ }
  }
  return resolved;
}

async function storedScope(ctx: Context, id: SessionId, signal: AbortSignal) {
  try {
    const data = await ctx.get('sessionData')?.open(id, { mode: 'read', signal });
    if (!data || data.header.id !== id || !Number.isSafeInteger(data.header.createdAt) || data.header.createdAt < 0 ||
        (data.header.origin !== undefined && !['side', 'rewind'].includes(data.header.origin)) || data.header.delegationDepth)
      return denied();
    const read = data.getStates(keys);
    if ('error' in read || !Number.isSafeInteger(read.asOfSeq) || read.asOfSeq < -1 || keys.some(key => {
      const meta = read.meta[key];
      return !Object.hasOwn(read.states, key) || meta?.registered !== true || meta.error !== false || meta.seq !== read.asOfSeq;
    })) return denied();
    const { sandboxMode: mode, workingDirectory: dir, workingDirectoryHost: remote } = read.states;
    if (remote !== null || (mode !== null && mode !== 'workspace-write' && mode !== 'danger-full-access') ||
        (dir !== null && (typeof dir !== 'string' || !isAbsolute(dir))) || (dir === null && data.header.cwd !== undefined))
      return denied();
    let environmentDirs: string[] = [];
    try {
      const envRead = data.getStates(environmentKeys);
      const envMeta = 'error' in envRead ? undefined : envRead.meta.environment;
      if (
        !('error' in envRead) &&
        envMeta?.registered === true &&
        envMeta.error === false &&
        envMeta.seq === read.asOfSeq &&
        Object.hasOwn(envRead.states, 'environment')
      ) {
        environmentDirs = resolveEnvironmentDirectories(ctx, envRead.states.environment, dir as string | null);
      }
    } catch { /* Optional session-environment projection; absence grants no extra directories. */ }
    return { mode, dir, environmentDirs, header: data.header, inherited: data.inheritedEventCount };
  } catch { return denied(); }
}

/** Read-only snapshots own no Session handle. Reopen them at every write boundary.
 * The returned synchronous guard also catches a session transition while another
 * batch member is still being authorized. */
export async function mergeScope(ctx: Context, sessionId: string, signal: AbortSignal, isRoot: (owner: Agent) => boolean) {
  const id = SessionId(sessionId);
  const current = () => {
    const owner = ctx.agents?.get?.(id);
    const registered = ctx.get('sessions')?.get?.(id);
    if (owner && (owner.id !== id || !isRoot(owner) || (registered && registered !== owner.session))) denied();
    const session = owner?.session ?? registered;
    if (session && (session.id !== id || session.header?.id !== id ||
        session.header?.origin === 'subagent' || session.header?.delegationDepth ||
        ctx.get('workingDirectory')?.host?.(session))) denied();
    return { session, owner };
  };
  const initial = current();
  const stored = initial.session ? undefined : await storedScope(ctx, id, signal);
  const check = (paths: string[]) => {
    signal.throwIfAborted();
    const { session, owner } = current();
    if (session !== initial.session || owner !== initial.owner) denied();
    // Only resolve global defaults after all three persisted keys were served.
    // Never construct a synthetic Session or replay an earlier runtime grant.
    const policy = (owner?.ctx ?? ctx).get('sandboxPolicy')?.resolve(session ? { session } : {});
    if (!policy || (policy.sessionId !== undefined && (!session || policy.sessionId !== id))) denied();
    const mode = stored?.mode ?? policy.mode;
    if (mode === 'danger-full-access') return;
    const root = stored ? stored.dir ?? ctx.get('workingDirectory')?.defaultDirectory ?? policy.workspaceRoot : policy.workspaceRoot;
    const roots = [root, ...(stored?.environmentDirs ?? []), ...(policy.additionalWritableRoots ?? [])];
    if (mode !== 'workspace-write' || !paths.every(path => roots.some(candidate =>
      candidate && isAbsolute(candidate) && realpathSync.native(candidate) === candidate && isWithinRoots([path], candidate)))) denied();
  };
  const header = stored?.header ?? initial.session?.header;
  const inherited = stored?.inherited ?? initial.session?.inheritedEventCount;
  return { check, createdAt: header?.createdAt, header, inherited };
}
