import { cleanupForgotten, nativeDescriptor, type NativeDescriptor } from './native-cleanup.ts';
import { z } from 'zod';
import { SESSION_PATH, cleanTitle, nativeTitle, DEFAULT_TITLE_PREFIX, type SessionAction, type SessionResult } from '../../core/agent-sessions.ts';
import { localAgentEnabled, type LocalAgentsConfig } from '../../core/local-agents.ts';
import type { AgentAdapterRegistry } from '../agents/registry.ts';
import { resolveLocalAgentCommand } from '../agents/cli.ts';
import { accountReply, accountRoute } from './account-route.ts';
import type { ForceForget, LocalAgentRunTracker } from './local-agent-tracker.ts';

const target = { runId: z.string().regex(/^lar-[a-f0-9]{12}$/), turn: z.number().int().positive() };
const targets = z.array(z.strictObject(target)).min(1).max(500);
const force = z.boolean().optional().default(false);
const nativeCleanup = z.enum(['none', 'archive', 'delete']).optional();
const actions = z.union([
  z.strictObject({ action: z.literal('list') }),
  z.strictObject({ action: z.enum(['batchArchive', 'batchRestore']), targets }),
  z.strictObject({ action: z.literal('batchForget'), targets, force, nativeCleanup }),
  z.strictObject({ ...target, action: z.literal('forget'), force, nativeCleanup }),
  z.strictObject({ ...target, action: z.enum(['open', 'archive', 'restore', 'sync', 'nativeArchive', 'nativeRestore']) }),
  z.strictObject({ ...target, action: z.literal('rename'), native: z.boolean(),
    title: z.string().max(200).transform(cleanTitle).pipe(z.string().min(1)) }),
]);

export type ManageSessions = (input: SessionAction, signal: AbortSignal) => Promise<SessionResult>;
export function sessionsRoute(manage: ManageSessions) {
  return accountRoute('/' + SESSION_PATH, actions, async (action, request) => {
    try { return await manage(action, request.signal); }
    catch (error) {
      const code = error instanceof Error ? error.message : '';
      return accountReply({ error: code === 'native_unavailable' || code === 'worktree_failed' ||
        (action.action === 'forget' && action.force && ['live', 'busy', 'missing', 'stale'].includes(code))
        ? code : 'session_unavailable' }, 409);
    }
  }, { limit: 65536, allow: input => input.action === 'rename' || 'targets' in input });
}

// Only a tracked run can supply an account, workspace or native thread ID.
export async function manageSession(input: Exclude<SessionAction, { action: 'list' }>,
  tracker: LocalAgentRunTracker, registry: AgentAdapterRegistry, config: LocalAgentsConfig,
  signal: AbortSignal, busy?: ReadonlySet<string>, cleanup?: ForceForget, stateDir?: string): Promise<SessionResult> {
  signal.throwIfAborted();
  if ('targets' in input || (input.action === 'forget' && input.force)) {
    const forced = (input.action === 'forget' || input.action === 'batchForget') && input.force === true;
    if (forced && !cleanup) throw new Error('worktree_failed');
    const { batch, forgotten } = await tracker.batchEditSessions(
      input.action === 'forget' ? 'batchForget' : input.action,
      'targets' in input ? input.targets : [input], busy, forced ? cleanup : undefined);
    if (input.action === 'forget' && batch.skipped.length) throw new Error(batch.skipped[0]!.reason);
    const summary = forgotten && await cleanupForgotten(forgotten, tracker, registry, config, signal,
      'nativeCleanup' in input ? input.nativeCleanup : undefined, stateDir);
    if (summary) batch.nativeCleanup = summary;
    if (input.action === 'forget') return { sessions: tracker.sessions(), ...(summary && { nativeCleanup: summary }),
      ...(batch.freedWorktrees && { freedWorktree: true }) };
    return { sessions: tracker.sessions(), batch, ...(summary && { nativeCleanup: summary }) };
  }
  const { runId, turn, action } = input;
  if (busy?.has(runId)) throw new Error('session_busy');
  if (action === 'open') {
    const run = tracker.openSession(runId);
    if (!run || (run.turns ?? 1) !== turn) throw new Error('session_unavailable');
    return { sessions: tracker.sessions() };
  }
  let forgotten: NativeDescriptor | undefined;
  const native = await tracker.editSession<SessionResult['native']>(runId, turn, async run => {
    if (action === 'forget') {
      forgotten = nativeDescriptor(run);
      return { forget: true, result: undefined };
    }
    if (action === 'archive' || action === 'restore') return { archived: action === 'archive', result: undefined };
    if (input.action === 'rename' && !input.native) return { title: input.title, result: undefined };
    try {
      if (!run.agent || !run.threadId || !nativeDescriptor(run).threadId) throw new Error();
      const adapter = registry.get(run.agent);
      if (!adapter.manageSession || !localAgentEnabled(config, run.agent, adapter.manifest)) throw new Error();
      const command = resolveLocalAgentCommand(run.agent, config.agents[run.agent]?.command).command;
      if (!command) throw new Error();
      const prefix = config.codexTitlePrefix ?? DEFAULT_TITLE_PREFIX;
      const title = input.action === 'rename' ? input.title : run.sessionTitle || run.description;
      const result = await adapter.manageSession({
        command, signal, nativeStorage: run.nativeStorage ?? 'shared', ...(stateDir && { stateDir }),
        ...(run.cwd && { cwd: run.cwd }), threadId: run.threadId, ...(run.accountId && { accountId: run.accountId }),
        action: action === 'nativeArchive' ? 'archive' : action === 'nativeRestore' ? 'restore' :
          action === 'sync' ? 'sync' : 'rename', name: nativeTitle(title, prefix),
      });
      if (result.status && result.status !== 'archived' && !(action === 'nativeArchive' && result.status === 'already_missing'))
        throw new Error('native_unavailable');
      if (action === 'nativeArchive') return { archived: true, result: 'archived' };
      if (action === 'nativeRestore') return { archived: false, result: 'restored' };
      if (result.name) {
        const name = prefix && result.name.startsWith(prefix + ' ') ? result.name.slice(prefix.length + 1) : result.name;
        return { title: cleanTitle(name), result: 'imported' };
      }
      return { title, result: 'named' };
    } catch { throw new Error('native_unavailable'); }
  });
  const summary = forgotten && input.action === 'forget' &&
    await cleanupForgotten([forgotten], tracker, registry, config, signal, input.nativeCleanup, stateDir);
  return { sessions: tracker.sessions(), ...(summary && { nativeCleanup: summary }), ...(native && { native }) };
}
