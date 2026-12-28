import type { NativeCleanupSummary } from '../../core/agent-sessions.ts';
import type { LocalAgentRunSnapshot } from '../../core/local-agent-runs.ts';
import type { LocalAgentsConfig, NativeCleanup } from '../../core/local-agents.ts';
import type { AgentAdapterRegistry } from '../agents/registry.ts';
import { resolveLocalAgentCommand } from '../agents/cli.ts';
import type { LocalAgentRunTracker } from './local-agent-tracker.ts';

export function nativeDescriptor(run: LocalAgentRunSnapshot) {
  const { runId, agent, accountId, threadId, cwd, evidence } = run;
  const nativeStorage = run.nativeStorage ?? 'shared';
  const trusted = (!evidence?.threadId || evidence.threadId === threadId) &&
    (evidence?.accountId === undefined || evidence.accountId === accountId) &&
    (nativeStorage === 'shared' || nativeStorage === 'isolated');
  return { runId, agent, accountId, nativeStorage, threadId: trusted ? threadId : undefined, cwd };
}
export type NativeDescriptor = ReturnType<typeof nativeDescriptor>;

function key(row: {
  agent?: string | undefined; accountId?: string | undefined; threadId?: string | undefined;
  nativeStorage?: NativeDescriptor['nativeStorage'];
}) {
  const storage = row.agent === 'codex' && row.accountId ? 'managed' : row.nativeStorage ?? 'shared';
  return JSON.stringify([row.agent, row.accountId, storage, row.threadId]);
}

// Share the limit across concurrent Workbench and Sessions requests on this host.
const queues = new WeakMap<AgentAdapterRegistry, { active: number; waiting: Array<() => void> }>();
async function limited<T>(registry: AgentAdapterRegistry, work: () => Promise<T>) {
  let queue = queues.get(registry);
  if (!queue) {
    queue = { active: 0, waiting: [] };
    queues.set(registry, queue);
  }
  if (queue.active < 4) queue.active++;
  else await new Promise<void>(resolve => queue.waiting.push(resolve));
  try { return await work(); }
  finally {
    const next = queue.waiting.shift();
    if (next) next();
    else queue.active--;
  }
}

export async function cleanupForgotten(rows: NativeDescriptor[], tracker: LocalAgentRunTracker,
  registry: AgentAdapterRegistry, config: LocalAgentsConfig, signal: AbortSignal,
  mode: NativeCleanup = config.nativeCleanupOnForget ?? 'archive', stateDir?: string, completed?: Set<string>, authorized?: () => boolean): Promise<NativeCleanupSummary | undefined> {
  const summary = { archived: 0, deleted: 0, skipped: 0, unsupported: 0, failed: 0 };
  const seen = new Set<string>();
  const pending: Promise<void>[] = [];
  const retained = new Set(tracker.sessions().map(key));
  for (const row of rows) {
    const { agent, accountId, threadId, nativeStorage, cwd } = row;
    if (!agent || !threadId) continue;
    const id = key(row);
    if (mode === 'none' || retained.has(id) || seen.has(id)) {
      completed?.add(row.runId);
      summary.skipped++;
      continue;
    }
    seen.add(id);
    pending.push(limited(registry, async () => {
      let timer: NodeJS.Timeout | undefined;
      try {
        if (signal.aborted || (authorized && !authorized()) || tracker.hasNativeThread(other => key(other) === id)) { summary.skipped++; return; }
        if (!registry.manifest(agent)) { summary.unsupported++; return; }
        const adapter = registry.get(agent);
        if (!adapter.manageSession) { summary.unsupported++; return; }
        const command = agent === 'agy' || adapter.requiresExecutable === false ? ''
          : resolveLocalAgentCommand(agent, config.agents[agent]?.command).command;
        if (command === undefined) { summary.failed++; return; }
        const action = mode === 'archive' && agent === 'codex' ? 'archive' : 'delete';
        const deadline = new AbortController();
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => { deadline.abort(); reject(new Error('Native cleanup timed out')); }, 5000);
        });
        const { status } = await Promise.race([timeout, adapter.manageSession({
          action, threadId, command, nativeStorage, signal: AbortSignal.any([signal, deadline.signal]),
          ...(stateDir && { stateDir }), ...(accountId !== undefined && { accountId }), ...(cwd && { cwd }),
        })]);
        if (status === 'busy' || status === 'skipped') summary.skipped++;
        else if (status === 'unsupported' || status === 'failed') summary[status]++;
        else {
          completed?.add(row.runId);
          if (action === 'archive') summary.archived++;
          else summary.deleted++;
        }
      } catch { summary.failed++; }
      finally { clearTimeout(timer); }
    }));
  }
  await Promise.all(pending);
  return seen.size || summary.skipped ? summary : undefined;
}
