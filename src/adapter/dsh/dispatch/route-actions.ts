import {
  isLocalAgentRunLive,
  pendingPublication,
  type LocalAgentPreviewRequest,
  type LocalAgentStartRequest,
  type SmartCleanupVerdict,
  type WorktreeCleanupRequest,
  type WorktreeCleanupResult,
  type WorktreeStorageSnapshot,
} from '../../../core/local-agent-runs.ts';
import { effectiveLocalAgentsConfig } from '../../../core/local-agents.ts';
import { loginModel } from '../../../core/opencode-login.ts';
import type { RoutingConfig } from '../../../core/routing-policy.ts';
import type { ManualMergeRequest, ManualMergeResult } from '../../../core/manual-merge.ts';
import type { AgentAdapterRegistry } from '../../agents/registry.ts';
import { cleanupForgotten, nativeDescriptor } from '../native-cleanup.ts';
import { manageSession } from '../agent-sessions.ts';
import { EDIT_ONLY_WORKTREE_ERROR as editOnly } from '../local-agent-inputs.ts';
import type {
  LocalAgentHandoffRequest,
  LocalAgentQueueRequest,
  LocalAgentResumeOptions,
  LocalAgentRouteActions,
} from '../local-agent-run-routes.ts';
import type { LocalAgentRunTracker } from '../local-agent-tracker.ts';
import {
  discardLocalAgentWorktree,
  getLocalAgentWorktreeDiff,
  getLocalAgentWorktreeFileDiff,
  InvalidDiffPath,
  verifyManagedWorktree,
} from '../local-agent-worktree.ts';
import { manualMerge } from '../manual-merge.ts';
import { sameOriginLoginWorkbench } from '../opencode-account-route.ts';
import { forceRemoveRunWorktree } from '../worktree/force-remove.ts';
import { reviewEdit } from '../opencode-worktree.ts';

export interface RouteActionsHost {
  readonly tracker: LocalAgentRunTracker;
  readonly adapterRegistry: AgentAdapterRegistry;
  readonly lifetimeSignal: AbortSignal;
  readonly stateDir: string | undefined;
  readonly worktreeBaseDir: string | undefined;
  config(): RoutingConfig;
  withWorktreeWrite<T>(runId: string, fn: () => Promise<T>): Promise<T>;
  withSessionWrites<T>(runIds: string[], fn: (busy: ReadonlySet<string>) => Promise<T>): Promise<T>;
  startRunFromUi(req: LocalAgentStartRequest, workbench?: Request): ReturnType<NonNullable<LocalAgentRouteActions['start']>>;
  previewRoute(req: LocalAgentPreviewRequest, signal?: AbortSignal, owner?: undefined, workbench?: Request): ReturnType<NonNullable<LocalAgentRouteActions['preview']>>;
  resumeRunFromUi(runId: string, prompt: string, options?: LocalAgentResumeOptions): ReturnType<NonNullable<LocalAgentRouteActions['resume']>>;
  queueActionFromUi(runId: string, req: LocalAgentQueueRequest): ReturnType<NonNullable<LocalAgentRouteActions['queue']>>;
  handoffRunFromUi(runId: string, req: LocalAgentHandoffRequest, request?: Request): ReturnType<NonNullable<LocalAgentRouteActions['handoff']>>;
  manualHost(baseDir: string, signal?: AbortSignal): Parameters<typeof manualMerge>[0];
  discardWorktreeForRun(runId: string): ReturnType<NonNullable<LocalAgentRouteActions['discard']>>;
  inspectWorktrees(): Promise<WorktreeStorageSnapshot>;
  recoverCheckouts(runId?: string): Promise<void>;
  reconcileWorktrees(options?: { runId?: string; autoClean?: boolean }): ReturnType<NonNullable<LocalAgentRouteActions['reconcileWorktrees']>>;
  cleanupWorktreesAction(options: WorktreeCleanupRequest): Promise<WorktreeCleanupResult & { status?: number }>;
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

export function buildLocalAgentRouteActions(host: RouteActionsHost): LocalAgentRouteActions {
  return {
    sessions: async (input, signal) => {
      if (input.action === 'list') return { sessions: host.tracker.sessions() };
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
      return 'targets' in input ? host.withSessionWrites(input.targets.map(target => target.runId), manage)
        : input.action === 'forget' ? host.withSessionWrites([input.runId], manage)
        : host.withWorktreeWrite(input.runId, () => manage());
    },
    allowFollowUp: (runId, request, path) => {
      const run = host.tracker.get(runId, false);
      // A queued follow-up can arrive before the first prompt has supplied
      // evidence, or while a later turn has replaced that evidence.
      if (run?.agent !== 'opencode' || run.accountId !== undefined) return true;
      const native = loginModel(run.cliModel ?? run.model) || run.evidence?.openCodeGrant?.nativeLogin ||
        host.tracker.turnResult(runId, 1)?.evidence?.openCodeGrant?.nativeLogin;
      return !native || sameOriginLoginWorkbench(request, path);
    },
    start: (req, request) => host.startRunFromUi(req, request),
    preview: (req, request) => host.previewRoute(req, host.lifetimeSignal, undefined, request),
    resume: (runId, prompt, options) => host.resumeRunFromUi(runId, prompt, options),
    queue: (runId, req) => host.queueActionFromUi(runId, req),
    handoff: (runId, req, request) => host.handoffRunFromUi(runId, req, request),
    delete: async (runId, options) => {
      let run = host.tracker.get(runId, false);
      if (!run) return { ok: false as const, status: 404, error: 'Run not found' };
      if (options?.onlySettled && (isLocalAgentRunLive(run.phase) || run.worktree?.status === 'active'))
        return { ok: false as const, status: 409, error: 'Run is active or has an unmerged worktree' };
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
            (options?.onlySettled && current.worktree?.status === 'active'))
          return { ok: false as const, status: 409, error: 'The task changed before deletion' };
        if (current.worktree && pendingPublication(current.worktree)) return { ok: false as const, status: 409, error: 'publication_pending' };
        if (current.worktree?.openCodeEdit && current.worktree.status === 'active') return editOnly;
        if (options?.discardWorktree === true && current.worktree?.status === 'active') {
          try {
            await verifyManagedWorktree(current.worktree);
            await discardLocalAgentWorktree(current.worktree);
          } catch (err) {
            return { ok: false as const, status: 500, error: err instanceof Error ? err.message : String(err) };
          }
        }
        const descriptor = nativeDescriptor(current);
        if (!host.tracker.delete(runId)) return { ok: false as const, status: 409, error: 'Run is in use' };
        if (!descriptor.agent) return { ok: true as const, runId };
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
        if (run.worktree.openCodeEdit) {
          if (!host.stateDir || path !== run.worktree.openCodeEdit.file || run.phase !== 'completed') return editOnly;
          const result = reviewEdit(host.stateDir, runId, run.worktree);
          return { ok: true, diff: { runId, ...result.files[0]!, binary: false, truncated: false, diff: result.diff } };
        }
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
        if (run.worktree.openCodeEdit) {
          if (!host.stateDir || run.phase !== 'completed') return editOnly;
          return { ok: true, diff: reviewEdit(host.stateDir, runId, run.worktree, options?.mode) };
        }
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
    discard: runId => host.withWorktreeWrite(runId, () => host.discardWorktreeForRun(runId)),
    worktrees: async () => {
      try {
        return { ok: true, snapshot: await host.inspectWorktrees() };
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
    cleanupWorktrees: options => host.cleanupWorktreesAction(options),
    smartCleanup: (signal, language) => host.reviewStorageForCleanup(signal, language),
  };
}
