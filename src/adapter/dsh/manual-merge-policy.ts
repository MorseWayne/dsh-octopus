import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { SessionId } from '@deepseek-ai/dsh-session';
import type {} from '@deepseek-ai/dsh-session-data';
import { realpathSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { isWithinRoots } from '../engines/agy/runtime/permission-manager.ts';

const keys = ['sandboxMode', 'workingDirectory', 'workingDirectoryHost'] as const;
function denied(): never { throw new Error('target_write_denied'); }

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
    return { mode, dir, createdAt: data.header.createdAt };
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
    const roots = [root, ...(policy.additionalWritableRoots ?? [])];
    if (mode !== 'workspace-write' || !paths.every(path => roots.some(candidate =>
      candidate && isAbsolute(candidate) && realpathSync.native(candidate) === candidate && isWithinRoots([path], candidate)))) denied();
  };
  return { check, createdAt: stored?.createdAt ?? initial.session?.header?.createdAt };
}
