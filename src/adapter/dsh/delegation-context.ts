import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { isSessionContextPath, isWithinAdditionalReadRoots, sanitizeAdditionalReadRoots } from '../sandbox/path-policy.ts';
import { isWithinDirectory, sessionContextRoots, type ProtectedRootOptions } from '../sandbox/paths.ts';
import {
  buildContextReuseGuidance,
  buildDelegatedContextBlock,
  formatParentSessionInlineDigest,
  formatParentSessionProjectionMarkdown,
  formatPriorRunProjectionMarkdown,
  SESSION_OVERVIEW_FILENAME,
  redactDelegatedText,
  type ActiveSiblingRunSummary,
  type BuildDelegatedContextInput,
  type BuiltDelegatedContext,
  type ContextRunRef,
  type InspectedWorktreeContext,
  type ParentSessionMessageEntry,
  type ResolvedBriefContext,
  type ResolvedRunContext,
} from '../../core/delegation-context.ts';
import { PreparationRefused } from '../../core/dispatch-receipt.ts';
import { isLocalAgentRunLive, type LocalAgentWorktreeInfo } from '../../core/local-agent-runs.ts';
import type { LocalAgentRunTracker } from './local-agent-tracker.ts';
import { getLocalAgentWorktreeDiff, verifyManagedWorktree } from './local-agent-worktree.ts';
import { completedRunContext, type SessionContextStore, type TurnContextView } from './session-context-store.ts';

export interface ParentSessionReaderLike {
  readonly session?: {
    deriveMessages?(): readonly unknown[];
  };
}

export interface DelegatedContextTurnInput {
  readonly context?: string;
  readonly focusFiles?: readonly string[];
  readonly briefs?: readonly string[];
  readonly contextFromRuns?: readonly ContextRunRef[];
  readonly inspectedWorktree?: InspectedWorktreeContext;
  readonly excludeRunId?: string;
  /** Owning main DSH agent, used to auto-project recent main-session conversation context. */
  readonly owner?: ParentSessionReaderLike;
  /** When false (e.g. warm resume on an existing thread), skip re-injecting parent session digest. */
  readonly includeParentSession?: boolean;
  /** When false (default for warm resume without explicit context), omit the directory index unless explicit context is attached. */
  readonly includeDirectory?: boolean;
}

const MAX_EXTRACTED_SESSION_MESSAGES = 12;
const MAX_TURN_READ_ROOTS = 80;

type SessionMessage = ParentSessionMessageEntry & { sourceKind?: 'user' | 'compact-checkpoint' };
type BoundRun = ResolvedRunContext & { changedFilesTruncated?: boolean };

export function extractParentSessionMessages(owner: ParentSessionReaderLike | undefined): SessionMessage[] {
  const derive = owner?.session?.deriveMessages;
  if (typeof derive !== 'function') return [];
  let rawMessages: readonly unknown[];
  try {
    rawMessages = derive.call(owner!.session);
  } catch {
    return [];
  }
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) return [];

  const collected: SessionMessage[] = [];
  for (const item of rawMessages) {
    if (!item || typeof item !== 'object') continue;
    const msg = item as {
      role?: unknown;
      source?: { kind?: unknown } | null;
      content?: unknown;
    };
    const role = msg.role;
    if (role !== 'user' && role !== 'assistant') continue;
    const sourceKind = role === 'user' ? msg.source?.kind : undefined;
    if (role === 'user' && sourceKind !== 'user' && sourceKind !== 'compact-checkpoint') continue;
    if (!Array.isArray(msg.content)) continue;
    const parts: string[] = [];
    for (const block of msg.content) {
      if (!block || typeof block !== 'object') continue;
      const rec = block as { type?: unknown; text?: unknown };
      if (rec.type === 'text' && typeof rec.text === 'string' && rec.text.trim()) {
        parts.push(rec.text.trim());
      }
    }
    if (parts.length === 0) continue;
    const cleaned = redactDelegatedText(parts.join('\n')).trim();
    if (!cleaned) continue;
    collected.push(role === 'assistant' ? { role, text: cleaned }
      : { role, text: cleaned, sourceKind: sourceKind === 'user' ? 'user' : 'compact-checkpoint' });
  }

  if (collected.length <= MAX_EXTRACTED_SESSION_MESSAGES) return collected;
  const firstUser = collected.find(entry => entry.sourceKind === 'user');
  const latestUser = collected.findLast(entry => entry.sourceKind === 'user');
  const keep = new Set([firstUser, latestUser].filter((entry): entry is SessionMessage => !!entry));
  for (let i = collected.length - 1; i >= 0 && keep.size < MAX_EXTRACTED_SESSION_MESSAGES; i--) keep.add(collected[i]!);
  return collected.filter(entry => keep.has(entry));
}

export interface ResolvedTurnDelegatedContext {
  readonly built?: BuiltDelegatedContext;
  readonly contextGuidance?: string;
  readonly sessionReadRoot?: string;
  readonly release?: () => void;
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
  if (!wt || wt.status !== 'active' || wt.directoryRemovedAt) {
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

export interface BoundTurnContext extends Omit<BuildDelegatedContextInput, 'parentSession'> {
  readonly messages: readonly SessionMessage[];
  readonly activeSiblingRuns: readonly ActiveSiblingRunSummary[];
  readonly briefs: readonly ResolvedBriefContext[];
  readonly runs: readonly BoundRun[];
}

/** Resolve once before async preparation. Keep the directory read-only and skip already bound runs. */
export function bindTurnDelegatedContext(
  sessionId: string | undefined,
  tracker: LocalAgentRunTracker,
  store: SessionContextStore,
  input: DelegatedContextTurnInput,
): BoundTurnContext {
  if (!sessionId && (input.briefs?.length || input.contextFromRuns?.length)) {
    throw new PreparationRefused('briefs and context_from_runs require an owning root session.');
  }
  const briefs: ResolvedBriefContext[] = [];
  const runs: BoundRun[] = [];
  const attached = new Set<string>();
  if (sessionId) {
    for (const name of input.briefs ?? []) {
      const record = store.readBrief(sessionId, name);
      if (!record) throw new PreparationRefused(
        `Session brief "${name}" was not found. Call local_agent_brief(action: "list") to view available briefs.`,
      );
      if (record.incomplete) throw new PreparationRefused(
        `Approved plan "${name}" is incomplete (28 KiB limit). Split it into smaller briefs before delegation.`,
      );
      briefs.push({ ...record });
    }

    type Lookup = ReturnType<LocalAgentRunTracker['getForSession']>;
    const snapshots = new Map<string, Lookup>();
    const results = new Map<string, ReturnType<LocalAgentRunTracker['turnResultForSession']>>();
    for (const { runId, turn } of input.contextFromRuns ?? []) {
      const found: Lookup = snapshots.get(runId) ?? tracker.getForSession(sessionId, runId, true);
      if (!found || found.snapshot.sessionId !== sessionId || found.snapshot.runId !== runId) {
        throw new PreparationRefused(`Cannot attach context from run "${runId}": run not found in this session.`);
      }
      snapshots.set(runId, found);
      const snap = found.snapshot;
      const last = turn ?? Math.max(1, snap.turns ?? 1);
      let completed: ReturnType<typeof completedRunContext> | undefined;
      for (let t = last; t >= (turn ?? 1); t--) {
        const key = `${runId}:${t}`;
        if (!results.has(key)) results.set(key, tracker.turnResultForSession(sessionId, runId, t, true));
        const result = results.get(key)?.result;
        if (result?.status === 'completed' && result.turn === t) {
          if (result.persistenceWarning && !result.response && !result.taskReport && !result.evidence?.changedFiles) {
            throw new PreparationRefused(`Run "${runId}" turn ${t} has no saved result body to attach.`);
          }
          completed = completedRunContext(snap, result);
          break;
        }
      }
      if (!completed) {
        const suffix = turn !== undefined ? ` turn ${turn}` : '';
        if (!found.archived && isLocalAgentRunLive(snap.phase)) {
          throw new PreparationRefused(`Run "${runId}" has not completed${suffix} yet; wait for completion before referencing it.`);
        }
        throw new PreparationRefused(`Run "${runId}"${suffix} has no completed result to attach.`);
      }
      const resolvedTurn = completed.turn;
      if (runs.some(run => run.runId === runId && run.turn === resolvedTurn)) continue;
      attached.add(runId);
      const sameWorkspace = input.inspectedWorktree?.runId === runId || input.excludeRunId === runId;
      runs.push({
        ...completed,
        ...(snap.worktree?.branch && { worktreeBranch: snap.worktree.branch }),
        ...(snap.worktree?.status === 'active' && !sameWorkspace && { worktreeIsolated: true }),
      });
    }
  }

  const sessionRuns = sessionId ? tracker.list(sessionId) : [];
  const includeParent = sessionId && input.includeParentSession !== false;
  const messages = includeParent ? extractParentSessionMessages(input.owner) : [];
  const activeSiblingRuns: ActiveSiblingRunSummary[] = includeParent ? sessionRuns
    .filter(run => run.sessionId === sessionId && run.runId !== input.excludeRunId && isLocalAgentRunLive(run.phase))
    .slice(0, 6)
    .map(run => ({
      runId: run.runId, category: run.category, description: run.description,
      ...(run.worktree?.branch && { worktreeBranch: run.worktree.branch }),
    })) : [];
  const directory = sessionId && input.includeDirectory !== false
    ? store.buildDirectory(sessionId, tracker, { sessionRuns, attached, ...(input.excludeRunId && { excludeRunId: input.excludeRunId }) })
    : undefined;
  return {
    messages, activeSiblingRuns, briefs, runs,
    ...(input.context && { inlineContext: input.context }),
    ...(input.focusFiles?.length && { focusFiles: [...input.focusFiles] }),
    ...(input.inspectedWorktree && { inspectedWorktree: input.inspectedWorktree }),
    ...(directory && { directory }),
  };
}

function projectTurn(store: SessionContextStore, bound: BoundTurnContext): TurnContextView | undefined {
  const files = new Map<string, string>();
  for (const brief of bound.briefs) files.set(join('briefs', brief.name), brief.content);
  for (const { worktreeBranch: _branch, worktreeIsolated: _isolated, ...run } of bound.runs) {
    files.set(join('runs', `${run.runId}-t${run.turn}.md`), formatPriorRunProjectionMarkdown(run));
  }
  if (bound.messages.length || bound.activeSiblingRuns.length) files.set(SESSION_OVERVIEW_FILENAME,
    formatParentSessionProjectionMarkdown(bound.messages, bound.activeSiblingRuns));
  return store.createTurnView(files);
}

function renderTurn(bound: BoundTurnContext, root?: string): ResolvedTurnDelegatedContext {
  const { messages, activeSiblingRuns, briefs, runs, ...input } = bound;
  const mounted = (file: string) => root ? { mountedPath: join(root, file) } : {};
  const built = buildDelegatedContextBlock({
    ...input,
    briefs: briefs.map(brief => ({ ...brief, ...mounted(join('briefs', brief.name)) })),
    runs: runs.map(run => ({ ...run, ...mounted(join('runs', `${run.runId}-t${run.turn}.md`)) })),
    ...(messages.length || activeSiblingRuns.length ? {
      parentSession: {
        excerpt: formatParentSessionInlineDigest(messages),
        turnCount: messages.length,
        activeSiblingRuns,
        ...mounted(SESSION_OVERVIEW_FILENAME),
      },
    } : {}),
  });
  if (!built) return {};
  const contextGuidance = [
    buildContextReuseGuidance(built.hasAttachedContext, built.hasDirectory),
    built.hasDirectory && 'Directory entries are for discovery only. Ask the coordinator to attach any missing brief or run result.',
  ].filter(Boolean).join(' ');
  return { built, ...(contextGuidance && { contextGuidance }) };
}

/** Explicit grants are mandatory. Task material takes priority over optional skill directories. */
export function openTurnContext(
  store: SessionContextStore, bound: BoundTurnContext | undefined, mountable: boolean,
  cwd: string, explicit: readonly string[], skills: readonly string[], policy: ProtectedRootOptions,
) {
  let view: TurnContextView | undefined;
  if (bound && mountable) {
    try { view = projectTurn(store, bound); } catch { /* Core must inline or refuse. */ }
  }
  try {
    const containers = sessionContextRoots(policy.stateDir, policy.hostHome);
    const outsideContext = (path: string) => !isSessionContextPath(path, policy.stateDir) &&
      !containers.some(container => isWithinDirectory(container, path));
    const reserved = sanitizeAdditionalReadRoots([...explicit, ...(view ? [view.root] : [])], cwd, MAX_TURN_READ_ROOTS, policy);
    if (explicit.some((path, i) => path !== reserved[i] || !outsideContext(path))) {
      throw new PreparationRefused('Additional read paths changed during preflight.');
    }
    if (view) {
      const { root, files } = view;
      if (!reserved.includes(root) || !files.every(file => isWithinAdditionalReadRoots(file, cwd, [root], policy))) {
        view.release();
        view = undefined;
        reserved.length = explicit.length;
      }
    }
    const skillRoots = sanitizeAdditionalReadRoots(skills, cwd, 64, policy).filter(outsideContext);
    const roots = [...new Set([...reserved, ...skillRoots])].slice(0, MAX_TURN_READ_ROOTS);
    const resolved = bound ? renderTurn(bound, view?.root) : {};
    return {
      additionalReadRoots: roots,
      hasSkillRoots: skills.length > 0 && skills.every(path => roots.includes(path)),
      ...resolved,
      ...(view && { sessionReadRoot: view.root, release: view.release }),
    };
  } catch (error) {
    view?.release();
    throw error;
  }
}

/** Standalone entry for callers without a bridge. The caller owns any returned view. */
export function resolveTurnDelegatedContext(
  sessionId: string | undefined, tracker: LocalAgentRunTracker, store: SessionContextStore,
  input: DelegatedContextTurnInput, mountable: boolean,
): ResolvedTurnDelegatedContext {
  const bound = bindTurnDelegatedContext(sessionId, tracker, store, input);
  return openTurnContext(store, bound, mountable, process.cwd(), [], [], {});
}
