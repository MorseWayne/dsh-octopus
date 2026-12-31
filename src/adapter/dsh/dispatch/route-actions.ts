import {
  canClearSettledRun,
  isLocalAgentRunLive,
  pendingPublication,
  type LocalAgentPreviewRequest,
  type LocalAgentStartRequest,
  type SmartCleanupVerdict,
  type WorktreeCleanupRequest,
  type WorktreeCleanupResult,
  type WorktreeStorageSnapshot,
} from '../../../core/local-agent-runs.ts';
import { sessionWorktreeSizes } from '../worktree/storage.ts';
import { effectiveLocalAgentsConfig } from '../../../core/local-agents.ts';
import type { AccountUsageSnapshot } from '../../../core/agy-types.ts';
import { buildAnalyticsSnapshot } from '../../../core/analytics.ts';
import type { OctopusAnalyticsStore } from '../analytics-store.ts';
import type { RoutingConfig } from '../../../core/routing-policy.ts';
import type { ManualMergeRequest, ManualMergeResult } from '../../../core/manual-merge.ts';
import type { AgentAdapterRegistry } from '../../agents/registry.ts';
import { cleanupForgotten, nativeDescriptor } from '../native-cleanup.ts';
import { manageSession } from '../agent-sessions.ts';
import type {
  LocalAgentHandoffRequest,
  LocalAgentQueueRequest,
  LocalAgentResumeOptions,
  LocalAgentRouteActions,
} from '../local-agent-run-routes.ts';
import type { LocalAgentRunTracker } from '../local-agent-tracker.ts';
import {
  getLocalAgentWorktreeDiff,
  getLocalAgentWorktreeFileDiff,
  InvalidDiffPath,
} from '../local-agent-worktree.ts';
import { manualMerge } from '../manual-merge.ts';
import { forceRemoveRunWorktree } from '../worktree/force-remove.ts';

export interface AnalyticsSource {
  store: OctopusAnalyticsStore;
  accountUsage?: () => AccountUsageSnapshot | undefined;
}

export interface RouteActionsHost {
  analytics?: AnalyticsSource;
  delivery: NonNullable<LocalAgentRouteActions['delivery']>;
  readonly tracker: LocalAgentRunTracker;
  readonly adapterRegistry: AgentAdapterRegistry;
  readonly lifetimeSignal: AbortSignal;
  readonly stateDir: string | undefined;
  readonly worktreeBaseDir: string | undefined;
  config(): RoutingConfig;
  withWorktreeWrite<T>(runId: string, fn: () => Promise<T>): Promise<T>;
  withSessionWrites<T>(runIds: string[], fn: (busy: ReadonlySet<string>, keys: ReadonlySet<string>) => Promise<T>): Promise<T>;
  startRunFromUi(req: LocalAgentStartRequest, workbench?: Request): ReturnType<NonNullable<LocalAgentRouteActions['start']>>;
  previewRoute(req: LocalAgentPreviewRequest, signal?: AbortSignal, owner?: undefined, workbench?: Request): ReturnType<NonNullable<LocalAgentRouteActions['preview']>>;
  resumeRunFromUi(runId: string, prompt: string, options?: LocalAgentResumeOptions): ReturnType<NonNullable<LocalAgentRouteActions['resume']>>;
  queueActionFromUi(runId: string, req: LocalAgentQueueRequest): ReturnType<NonNullable<LocalAgentRouteActions['queue']>>;
  handoffRunFromUi(runId: string, req: LocalAgentHandoffRequest, request?: Request): ReturnType<NonNullable<LocalAgentRouteActions['handoff']>>;
  manualHost(baseDir: string, signal?: AbortSignal): Parameters<typeof manualMerge>[0];
  discardWorktreeForRun(runId: string, turn?: number, token?: string, signal?: AbortSignal): ReturnType<NonNullable<LocalAgentRouteActions['discard']>>;
  inspectWorktrees(scope?: 'trees' | 'summary'): Promise<WorktreeStorageSnapshot>;
  recoverCheckouts(runId?: string): Promise<void>;
  reconcileWorktrees(options?: { runId?: string; autoClean?: boolean }): ReturnType<NonNullable<LocalAgentRouteActions['reconcileWorktrees']>>;
  cleanupWorktreesAction(options: WorktreeCleanupRequest, signal?: AbortSignal): Promise<WorktreeCleanupResult & { status?: number }>;
  reviewStorageForCleanup(signal: AbortSignal, language?: 'en' | 'zh'): Promise<{ ok: true; snapshot: WorktreeStorageSnapshot; verdicts: SmartCleanupVerdict[] }>;
}

function cancelAndWait(tracker: LocalAgentRunTracker, runId: string, turn?: number) {
  // Cancellation signals the producer; wait for its terminal snapshot before
  // removing its worktree or the record that makes it visible to the user.
  return new Promise<boolean>(resolve => {
    let done = false;
    const finish = (value: boolean) => { if (done) return; done = true; clearTimeout(timer); unsubscribe(); resolve(value); };
    const check = () => { const current = tracker.get(runId, false); if (!current || !isLocalAgentRunLive(current.phase)) finish(true); };
    const unsubscribe = tracker.subscribe(change => { if (change.runId === runId) check(); });
    const timer = setTimeout(() => finish(false), 10_000);
    const outcome = tracker.cancel(runId, 'Deleted from UI', turn);
    check();
    if (outcome !== 'requested' && !done) finish(false);
  });
}

function analyticsAction(host: RouteActionsHost, source: AnalyticsSource): NonNullable<LocalAgentRouteActions['analytics']> {
  let inspection: Promise<WorktreeStorageSnapshot | undefined> | undefined;
  let expires = 0;
  return async query => {
    if (!inspection || Date.now() >= expires) {
      inspection = Promise.resolve().then(() => host.inspectWorktrees('summary')).catch(() => undefined);
      expires = Date.now() + 15000;
    }
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 750); });
    const trees = await Promise.race([inspection, timeout]).finally(() => clearTimeout(timer));
    const sessions = host.tracker.sessions();
    let accountUsage: AccountUsageSnapshot | undefined;
    try { accountUsage = source.accountUsage?.(); } catch { /* AGY may be shutting down. */ }
    return buildAnalyticsSnapshot({
      query, now: Date.now(), records: source.store.getMergedRecords(host.tracker),
      ...(accountUsage && { accountUsage }),
      workspace: {
        ...(trees && { scannedAt: trees.scannedAt }),
        worktreesAvailable: !!trees, worktreeCount: trees?.totalCount ?? 0, worktreeBytes: trees?.totalBytes ?? 0,
        pendingCount: trees?.pendingCount ?? 0, orphanCount: trees?.orphanCount ?? 0, safeCleanBytes: trees?.safeCleanBytes ?? 0,
        sessionCount: sessions.length, sessionBytes: sessions.reduce((sum, row) => sum + (row.storageBytes ?? 0), 0),
      },
    });
  };
}

export function buildLocalAgentRouteActions(host: RouteActionsHost): LocalAgentRouteActions {
  return {
    ...(host.analytics && { analytics: analyticsAction(host, host.analytics) }),
    sessions: async (input, signal) => {
      if (input.action === 'list') {
        const pendingNative = host.tracker.pendingNative();
        return { sessions: host.tracker.sessions(), ...(pendingNative.length && { pendingNative }) };
      }
      if (input.action === 'previewForceDelete' || input.action === 'confirmForceDelete') {
        const base = host.worktreeBaseDir;
        const scope = base ? host.manualHost(base, AbortSignal.any([signal, host.lifetimeSignal])) : undefined;
        return host.withSessionWrites(input.targets.map(t => t.runId), (busy, keys) =>
          host.tracker.forceDeleteSessions(input, scope, busy, keys));
      }
      const manage = (busy?: ReadonlySet<string>) => manageSession(
        input,
        host.tracker,
        host.adapterRegistry,
        effectiveLocalAgentsConfig(host.config().localAgents),
        AbortSignal.any([signal, host.lifetimeSignal]),
        busy,
        {
          cancelAndWait: (id, turn) => cancelAndWait(host.tracker, id, turn),
          removeWorktree: (run, forgotten) => forceRemoveRunWorktree(host, run, forgotten),
        },
        host.stateDir,
      );
      if (input.action === 'stop' || 'id' in input) return manage();
      return 'targets' in input ? host.withSessionWrites(input.targets.map(target => target.runId), manage)
        : input.action === 'forget' ? host.withSessionWrites([input.runId], manage)
        : host.withWorktreeWrite(input.runId, () => manage());
    },
    delivery: host.delivery,
    allowFollowUp: () => true,
    start: (req, request) => host.startRunFromUi(req, request),
    preview: (req, request) => host.previewRoute(req, host.lifetimeSignal, undefined, request),
    resume: (runId, prompt, options) => host.resumeRunFromUi(runId, prompt, options),
    queue: (runId, req) => host.queueActionFromUi(runId, req),
    handoff: (runId, req, request) => host.handoffRunFromUi(runId, req, request),
    delete: async (runId, options) => {
      let run = host.tracker.get(runId, false);
      if (!run) return { ok: false as const, status: 404, error: 'Run not found' };
      if (options?.localOnly && !options.discardWorktree) {
        const { batch } = await host.withSessionWrites([runId], busy => host.tracker.batchEditSessions('batchForget',
          [{ runId, turn: run!.turns ?? 1 }], busy, undefined, !!options.onlySettled));
        return batch.skipped.length ? { ok: false as const, status: 409, error: batch.skipped[0]!.reason } :
          { ok: true as const, runId };
      }
      if (options?.localOnly && isLocalAgentRunLive(run.phase))
        return { ok: false as const, status: 409, error: 'live' };
      if (options?.onlySettled && !canClearSettledRun(run))
        return { ok: false as const, status: 409, error: 'Run is archived or still needs attention' };
      if (isLocalAgentRunLive(run.phase)) {
        const stopped = await cancelAndWait(host.tracker, runId, run.turns);
        if (!stopped) return { ok: false as const, status: 409, error: 'Could not stop the running agent; the task was preserved' };
        run = host.tracker.get(runId, false);
        if (!run) return { ok: false as const, status: 404, error: 'Run not found' };
        if (isLocalAgentRunLive(run.phase)) return { ok: false as const, status: 409, error: 'The task resumed; deletion was cancelled' };
      }
      const expectedTurn = run.turns;
      return host.withWorktreeWrite(runId, async () => {
        const current = host.tracker.get(runId, false);
        if (!current || current.turns !== expectedTurn || isLocalAgentRunLive(current.phase) ||
            (options?.onlySettled && !canClearSettledRun(current)))
          return { ok: false as const, status: 409, error: 'The task changed before deletion' };
        if (current.worktree && pendingPublication(current.worktree)) return { ok: false as const, status: 409, error: 'publication_pending' };
        if (options?.discardWorktree) {
          if (!options.pin) return { ok: false as const, status: 409, error: 'selection_stale' };
          const result = await host.discardWorktreeForRun(runId, options.pin.turn, options.pin.token);
          if (!result.ok) return result;
        }
        const descriptor = nativeDescriptor(current);
        if (!host.tracker.delete(runId)) return { ok: false as const, status: 409, error: 'Run is in use' };
        if (options?.localOnly || !descriptor.agent) return { ok: true as const, runId };
        try {
          const nativeCleanup = await cleanupForgotten([descriptor], host.tracker, host.adapterRegistry,
            effectiveLocalAgentsConfig(host.config().localAgents), host.lifetimeSignal, undefined, host.stateDir);
          return { ok: true as const, runId, ...(nativeCleanup && { nativeCleanup }) };
        } catch { return { ok: true as const, runId }; }
      });
    },
    fileDiff: async (runId, path, options) => {
      const run = host.tracker.get(runId, false);
      if (!run) return { ok: false, status: 404, error: 'Run not found' };
      if (!run.worktree) return { ok: false, status: 400, error: 'Run does not use an isolated worktree' };
      try {
        return { ok: true, diff: await getLocalAgentWorktreeFileDiff(runId, run.worktree, path, options) };
      } catch (err) {
        return { ok: false, status: err instanceof InvalidDiffPath ? 400 : 500, error: err instanceof Error ? err.message : String(err) };
      }
    },
    diff: async (runId, options) => {
      const run = host.tracker.get(runId, false);
      if (!run) return { ok: false, status: 404, error: 'Run not found' };
      if (!run.worktree) return { ok: false, status: 400, error: 'Run does not use an isolated worktree' };
      try {
        const diff = await getLocalAgentWorktreeDiff(runId, run.worktree, options);
        return { ok: true, diff };
      } catch (err) {
        return { ok: false, status: 500, error: err instanceof Error ? err.message : String(err) };
      }
    },
    manualMerge: (input: ManualMergeRequest, signal?: AbortSignal): Promise<ManualMergeResult> =>
      host.worktreeBaseDir
        ? manualMerge(host.manualHost(host.worktreeBaseDir, signal), input)
        : Promise.resolve({ ok: false, error: 'storage_unavailable' }),
    discard: (runId, turn, token, signal) => host.withWorktreeWrite(runId, () => host.discardWorktreeForRun(runId, turn, token, signal)),
    worktreeSizes: () => sessionWorktreeSizes(host.worktreeBaseDir ?? '', host.tracker.sessions()),
    worktrees: async scope => {
      try {
        return { ok: true, snapshot: await host.inspectWorktrees(scope) };
      } catch (err) {
        return { ok: false, status: 500, error: err instanceof Error ? err.message : String(err) };
      }
    },
    reconcileWorktrees: async options => {
      // Explicit Refresh is a bounded opportunity to finish a witnessed sync.
      // A GET, periodic sweep or model action must never retry a publication.
      if (!options?.autoClean) await host.recoverCheckouts(options?.runId);
      return host.reconcileWorktrees(options);
    },
    cleanupWorktrees: (options, signal) => host.cleanupWorktreesAction(options, signal ?? host.lifetimeSignal),
    smartCleanup: (signal, language) => host.reviewStorageForCleanup(signal, language),
  };
}
