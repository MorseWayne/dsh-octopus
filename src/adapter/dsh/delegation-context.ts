import { existsSync, realpathSync } from 'node:fs';
import {
  buildContextReuseGuidance,
  buildDelegatedContextBlock,
  type BuiltDelegatedContext,
  type ContextRunRef,
  type InspectedWorktreeContext,
  type ResolvedBriefContext,
  type ResolvedRunContext,
} from '../../core/delegation-context.ts';
import { PreparationRefused } from '../../core/dispatch-receipt.ts';
import { isLocalAgentRunLive, type LocalAgentWorktreeInfo } from '../../core/local-agent-runs.ts';
import type { LocalAgentRunTracker } from './local-agent-tracker.ts';
import { getLocalAgentWorktreeDiff, verifyManagedWorktree } from './local-agent-worktree.ts';
import type { SessionContextStore } from './session-context-store.ts';

export interface DelegatedContextTurnInput {
  readonly context?: string;
  readonly focusFiles?: readonly string[];
  readonly briefs?: readonly string[];
  readonly contextFromRuns?: readonly ContextRunRef[];
  readonly inspectedWorktree?: InspectedWorktreeContext;
  readonly excludeRunId?: string;
  /** When false (default for warm resume without explicit context), omit the directory index unless explicit context is attached. */
  readonly includeDirectory?: boolean;
}

export interface ResolvedTurnDelegatedContext {
  readonly built?: BuiltDelegatedContext;
  readonly contextGuidance?: string;
  readonly sessionReadRoot?: string;
}

/**
 * Validate and resolve an active managed worktree owned by the current session for strict read-only inspection.
 */
export async function resolveInspectedWorktree(
  sessionId: string | undefined,
  inspectRunId: string,
  tracker: LocalAgentRunTracker,
): Promise<{ worktree: LocalAgentWorktreeInfo; inspected: InspectedWorktreeContext }> {
  if (!sessionId) {
    throw new PreparationRefused('inspect_run_id requires an owning root session.');
  }
  const target = tracker.get(inspectRunId, false);
  if (!target || target.sessionId !== sessionId) {
    throw new PreparationRefused(`Cannot inspect worktree for run "${inspectRunId}": run not found in this session.`);
  }
  const wt = target.worktree;
  if (!wt || wt.status !== 'active' || wt.openCodeEdit || wt.directoryRemovedAt) {
    throw new PreparationRefused(`Run "${inspectRunId}" does not have an active managed worktree to inspect.`);
  }
  if (!existsSync(wt.path)) {
    throw new PreparationRefused(`Worktree directory for run "${inspectRunId}" is missing.`);
  }
  await verifyManagedWorktree(wt);

  let changedFiles: string[] | undefined;
  let truncated = false;
  try {
    const diff = await getLocalAgentWorktreeDiff(inspectRunId, wt, { mode: 'summary' });
    changedFiles = diff.files.slice(0, 64).map(f => f.path);
    truncated = diff.files.length > 64 || diff.truncated;
  } catch {
    if (target.evidence?.changedFiles?.length) {
      changedFiles = target.evidence.changedFiles.slice(0, 64);
      truncated = Boolean(target.evidence.changedFilesTruncated || target.evidence.changedFiles.length > 64);
    }
  }

  return {
    worktree: wt,
    inspected: {
      runId: inspectRunId,
      branch: wt.branch,
      ...(wt.baseBranch ? { baseBranch: wt.baseBranch } : {}),
      ...(target.description ? { description: target.description } : {}),
      ...(changedFiles ? { changedFiles } : {}),
      ...(truncated ? { truncated } : {}),
    },
  };
}

/**
 * Resolve explicit briefs, completed upstream runs, and the session's progressive-disclosure directory
 * strictly within the owning root session (S5 isolation).
 */
export function resolveTurnDelegatedContext(
  sessionId: string | undefined,
  tracker: LocalAgentRunTracker,
  sessionContext: SessionContextStore,
  input: DelegatedContextTurnInput,
  mountable: boolean,
): ResolvedTurnDelegatedContext {
  const hasExplicitRefs = Boolean(input.briefs?.length || input.contextFromRuns?.length);
  if (hasExplicitRefs && !sessionId) {
    throw new PreparationRefused('briefs and context_from_runs require an owning root session.');
  }

  const resolvedBriefs: ResolvedBriefContext[] = [];
  if (sessionId && input.briefs?.length) {
    for (const name of input.briefs) {
      const rec = sessionContext.readBrief(sessionId, name);
      if (!rec) {
        throw new PreparationRefused(
          `Session brief "${name}" was not found. Call local_agent_brief(action: "list") to view available briefs.`,
        );
      }
      const mountedPath = mountable ? sessionContext.briefFilePath(sessionId, name) : undefined;
      resolvedBriefs.push({
        name: rec.name,
        title: rec.title,
        version: rec.version,
        content: rec.content,
        ...(mountedPath ? { mountedPath } : {}),
      });
    }
  }

  const resolvedRuns: ResolvedRunContext[] = [];
  let projectedAnyFile = false;
  if (sessionId && input.contextFromRuns?.length) {
    for (const ref of input.contextFromRuns) {
      const found = tracker.getForSession(sessionId, ref.runId, true);
      if (!found || found.snapshot.sessionId !== sessionId) {
        throw new PreparationRefused(
          `Cannot attach context from run "${ref.runId}": run not found in this session.`,
        );
      }
      const snap = found.snapshot;
      let resolvedTurn: number | undefined;
      let savedResult: ReturnType<LocalAgentRunTracker['turnResultForSession']>;
      if (ref.turn !== undefined) {
        resolvedTurn = ref.turn;
        savedResult = tracker.turnResultForSession(sessionId, ref.runId, ref.turn, true);
      } else {
        const maxTurn = Math.max(1, snap.turns ?? 1);
        for (let t = maxTurn; t >= 1; t--) {
          const candidate = tracker.turnResultForSession(sessionId, ref.runId, t, true);
          if (candidate && candidate.result.status === 'completed') {
            resolvedTurn = t;
            savedResult = candidate;
            break;
          }
        }
      }
      if (!savedResult || resolvedTurn === undefined || savedResult.result.status !== 'completed') {
        if (!found.archived && isLocalAgentRunLive(snap.phase)) {
          throw new PreparationRefused(
            `Run "${ref.runId}" has not completed${ref.turn !== undefined ? ` turn ${ref.turn}` : ''} yet; wait for completion before referencing it.`,
          );
        }
        throw new PreparationRefused(
          `Run "${ref.runId}"${ref.turn !== undefined ? ` turn ${ref.turn}` : ''} has no completed result to attach.`,
        );
      }

      const projection = sessionContext.ensureRunProjection(sessionId, snap, resolvedTurn, savedResult.result);
      if (projection.path) projectedAnyFile = true;
      const changedFiles = savedResult.result.evidence?.changedFiles?.length
        ? savedResult.result.evidence.changedFiles
        : snap.evidence?.changedFiles;
      const isActiveWorktree = snap.worktree?.status === 'active';
      const sameWorkspaceAsTarget =
        (input.inspectedWorktree && input.inspectedWorktree.runId === snap.runId) ||
        (input.excludeRunId && input.excludeRunId === snap.runId);

      resolvedRuns.push({
        runId: snap.runId,
        turn: resolvedTurn,
        category: snap.category,
        description: snap.description,
        response: savedResult.result.response ?? '',
        ...(savedResult.result.taskReport ? { taskReport: savedResult.result.taskReport } : {}),
        ...(changedFiles?.length ? { changedFiles } : {}),
        ...(snap.worktree?.branch ? { worktreeBranch: snap.worktree.branch } : {}),
        ...(isActiveWorktree && !sameWorkspaceAsTarget ? { worktreeIsolated: true } : {}),
        ...(mountable && projection.path ? { mountedPath: projection.path } : {}),
      });
    }
  }

  const directory = sessionId
    ? sessionContext.buildDirectory(sessionId, tracker, {
        mountable,
        ...(input.excludeRunId ? { excludeRunId: input.excludeRunId } : {}),
      })
    : undefined;

  let sessionReadRoot = mountable ? directory?.mountedRoot : undefined;
  if (!sessionReadRoot && mountable && projectedAnyFile && sessionId) {
    const candidate = sessionContext.sessionRootPath(sessionId);
    if (candidate && existsSync(candidate)) {
      try { sessionReadRoot = realpathSync.native(candidate); } catch { /* ignore */ }
    }
  }

  const includeDirectory = input.includeDirectory !== false;
  const built = buildDelegatedContextBlock({
    ...(input.context ? { inlineContext: input.context } : {}),
    ...(input.focusFiles?.length ? { focusFiles: input.focusFiles } : {}),
    ...(resolvedBriefs.length ? { briefs: resolvedBriefs } : {}),
    ...(resolvedRuns.length ? { runs: resolvedRuns } : {}),
    ...(input.inspectedWorktree ? { inspectedWorktree: input.inspectedWorktree } : {}),
    ...(includeDirectory && directory ? { directory } : {}),
  });

  if (!built) {
    return sessionReadRoot ? { sessionReadRoot } : {};
  }

  const contextGuidance = buildContextReuseGuidance(built.hasAttachedContext, built.hasDirectory);
  return {
    built,
    ...(contextGuidance ? { contextGuidance } : {}),
    ...(sessionReadRoot ? { sessionReadRoot } : {}),
  };
}
