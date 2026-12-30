import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { defineTool, type ToolDefinition, type ToolStep } from '@deepseek-ai/dsh-tools';
import { AgentToolRegistry } from '@deepseek-ai/dsh-tools/pipeline';
import { resolveActiveRegistry, resolveDefaultCategoryId } from '../../../core/active-registry.ts';
import { DELEGATED_APPROVAL_POLICIES, isDelegatedApprovalPolicy, type DelegatedApprovalPolicy } from '../../../core/agent-adapter.ts';
import {
  parseBriefRefs,
  parseContextFromRuns,
  parseFocusFiles,
  parseInlineContext,
  parseInspectRunId,
  type ContextRunRef,
} from '../../../core/delegation-context.ts';
import { deriveDelegateDescription, validateDelegateArgs } from '../../../core/delegation.ts';
import { PreparationRefused } from '../../../core/dispatch-receipt.ts';
import {
  AGY_RESULT_PAGE_BYTES,
  AGY_WORKTREE_PAGE_BYTES,
  COORDINATOR_RESULT_PAGE_BYTES,
  COORDINATOR_WORKTREE_PAGE_BYTES,
  DIRECT_RESULT_PAGE_BYTES,
  DIRECT_WORKTREE_PAGE_BYTES,
  MAX_CANCEL_BATCH,
  MAX_RESULT_BATCH,
  MAX_WORKTREE_FILE_DIFF_BATCH,
} from '../../../core/local-agent-delivery.ts';
import { isLocalAgentRunLive, truncateRunText, type LocalAgentImageAttachment, type LocalAgentRunSnapshot } from '../../../core/local-agent-runs.ts';
import {
  effectiveLocalAgentsConfig,
  executorInputRefusal,
  formatLocalAgentLabel,
  isLocalAgentId,
  type LocalAgentId,
} from '../../../core/local-agents.ts';
import { operationParameters, turnInputRequirements } from '../../../core/local-task-capabilities.ts';
import type { RouteDecision } from '../../../core/route-decision.ts';
import { type RoutingConfig } from '../../../core/routing-policy.ts';
import { DEFAULT_EFFORT_PROFILE, scenarioRule } from '../../../core/scenario-routing.ts';
import type { AgentAdapterRegistry } from '../../agents/registry.ts';
import type { ProtectedRootOptions } from '../../sandbox/paths.ts';
import {
  capForegroundReply,
  coordinatorWorktreeActions,
  formatBriefPage,
  formatLiveResult,
  formatResultPage,
  localTurnProgress,
  pageItems,
  type LocalResultView,
} from '../coordinator-delivery.ts';
import { coordinatorPlanning } from '../coordinator-preset.ts';
import { delegationInput } from '../delegation-input.ts';
import type { LocalAgentDiscovery } from '../local-agent-discovery.ts';
import { loadImagePathsAsAttachments, parseExplicitReadPaths, resolveWorkingDirectory } from '../local-agent-inputs.ts';
import {
  presentLocalAgentBriefCall,
  presentLocalAgentBriefResult,
  presentLocalAgentCancelCall,
  presentLocalAgentCancelResult,
  presentLocalAgentDelegateCall,
  presentLocalAgentDelegateResult,
  presentLocalAgentResultCall,
  presentLocalAgentResultResult,
  presentLocalAgentStatusCall,
  presentLocalAgentStatusResult,
  presentLocalAgentWorktreeCall,
  presentLocalAgentWorktreeResult,
} from '../local-agent-presenters.ts';
import { UNKNOWN_DELIVERY } from '../local-agent-delivery.ts';
import { queueToolCallId, type ToolQueueRequest } from './handoff-queue.ts';
import type { LocalAgentResumeOptions } from '../local-agent-run-routes.ts';
import type { LocalAgentRunTracker } from '../local-agent-tracker.ts';
import type { CompletedLocalTurn, LocalAgentTurnDriver } from '../local-agent-turn-driver.ts';
import type { LocalAgentWorktreeMaintenance } from '../local-agent-worktree-maintenance.ts';
import type { HostToolCoverage } from '../reviewed-coverage.ts';
import type { SessionContextStore } from '../session-context-store.ts';

export const LOCAL_AGENT_DELEGATE_TOOL = 'local_agent_delegate';
export const LOCAL_AGENT_STATUS_TOOL = 'local_agent_status';
export const LOCAL_AGENT_RESULT_TOOL = 'local_agent_result';
export const LOCAL_AGENT_CANCEL_TOOL = 'local_agent_cancel';
export const LOCAL_AGENT_WORKTREE_TOOL = 'local_agent_worktree';
export const LOCAL_AGENT_BRIEF_TOOL = 'local_agent_brief';

const RESULT_VIEWS = ['full', 'summary', 'content', 'tail'] as const;

// Preserve definition identity for step capture, MCP authorization and replay.
// Do not resolve the host ToolsService recursively from an included registry.
export class LocalToolRegistry extends AgentToolRegistry {
  readonly coordinators = new WeakSet<object>();
  readonly variants = new Map<string, ToolDefinition>();

  override get(name: string, scope?: object) {
    const def = super.get(name, scope);
    return def && scope && this.coordinators.has(scope) ? this.variants.get(name) ?? def : def;
  }
  override getAll(scope?: object) {
    const tools = super.getAll(scope);
    return scope && this.coordinators.has(scope) ? tools.map(t => this.variants.get(t.name) ?? t) : tools;
  }
}

export interface ToolRegistrationHost {
  readonly ctx: Context;
  readonly registry: LocalToolRegistry;
  readonly adapterRegistry: AgentAdapterRegistry;
  readonly discovery: LocalAgentDiscovery;
  readonly tracker: LocalAgentRunTracker;
  readonly sessionContext: SessionContextStore;
  readonly driver: LocalAgentTurnDriver;
  readonly maintenance: LocalAgentWorktreeMaintenance;
  readonly coverage: HostToolCoverage | undefined;
  readonly stateDir: string | undefined;
  readonly protectedRoots?: ((owner?: Agent) => ProtectedRootOptions) | undefined;
  readonly lifetime: AbortController;
  dispose(): Promise<void>;
  config(): RoutingConfig;
  root(agent: Agent): boolean;
  coordinator(owner?: Agent): boolean;
  isAgy(owner?: Agent): boolean;
  stopMaintenanceTimers(): void;
  refreshVisibility(reason: 'startup' | 'config' | 'registration'): void;
  matchesAccount(run: LocalAgentRunSnapshot, requested: string | undefined): boolean;
  reviewWorktrees(
    owner: Agent,
    action: string,
    members: { runId: string; turn?: number; snapshot?: string }[],
    options?: {
      path?: string;
      paths?: string[];
      includeDiff?: boolean;
      offset?: number;
      budgetBytes?: number;
      targetBranch?: string;
      commitMessage?: string;
      signal?: AbortSignal;
    },
  ): Promise<Record<string, unknown>>;
  queueActionFromTool(
    runId: string,
    req: ToolQueueRequest,
    notify?: boolean,
  ): Promise<{ ok: true; runId: string; queued?: number; steered?: boolean; turn?: number } | { ok: false; status: number; error: string }>;
  startResumedTurn(
    runId: string,
    owner: Agent | undefined,
    prompt: string,
    options?: LocalAgentResumeOptions,
    delivery?: {
      callId?: string;
      notify?: boolean;
      foreground?: AbortSignal;
      originatingStep?: ToolStep;
    },
  ): Promise<
    | { ok: true; turn: number; snapshot: LocalAgentRunSnapshot; evidence: unknown; done: Promise<CompletedLocalTurn> }
    | { ok: false; status: number; error: string }
  >;
  startPreparedTurn(
    source: Exclude<RouteDecision['source'], 'handoff'>,
    args: Record<string, unknown> & {
      category: string;
      prompt: string;
      description: string;
      readPaths?: string[];
      images?: LocalAgentImageAttachment[];
      agent?: LocalAgentId;
      approvalPolicy?: DelegatedApprovalPolicy;
      accountId?: string;
      context?: string;
      focusFiles?: string[];
      briefs?: string[];
      contextFromRuns?: ContextRunRef[];
      inspectRunId?: string;
    },
    caller: Agent | undefined,
    callId: string | undefined,
    runInBackground: boolean,
    signal: AbortSignal,
    originatingStep?: ToolStep,
  ): Promise<Record<string, unknown>>;
}

export function installLocalAgentTools(host: ToolRegistrationHost): void {
  host.stopMaintenanceTimers();
  host.maintenance.startMaintenanceTimers();

  host.ctx.effect(() => () => host.dispose(), 'octopus.localAgentsLifetime');

  const jsonOutput = {
    schema: { type: 'json' } as const,
    render: (_args: unknown, value: unknown) => [{ type: 'text' as const, text: JSON.stringify(value) }],
  };

  const requireRoot = (agent: Agent | undefined): Agent => {
    if (!agent || !host.root(agent)) throw new PreparationRefused('A live root assistant is required');
    return agent;
  };

  const resultBudgetBytes = (owner?: Agent): number =>
    host.isAgy(owner)
      ? AGY_RESULT_PAGE_BYTES
      : host.coordinator(owner)
        ? COORDINATOR_RESULT_PAGE_BYTES
        : DIRECT_RESULT_PAGE_BYTES;

  const worktreeBudgetBytes = (owner?: Agent): number =>
    host.isAgy(owner)
      ? AGY_WORKTREE_PAGE_BYTES
      : host.coordinator(owner)
        ? COORDINATOR_WORKTREE_PAGE_BYTES
        : DIRECT_WORKTREE_PAGE_BYTES;

  const boundStubRunId = (raw: string, maxJsonBytes = 128): string => {
    if (typeof raw !== 'string') return '';
    if (Buffer.byteLength(JSON.stringify(raw), 'utf8') <= maxJsonBytes) return raw;
    let lo = 0;
    let hi = Math.min(raw.length, maxJsonBytes);
    let best = '';
    while (lo <= hi) {
      const mid = Math.floor((lo + hi) / 2);
      const candidate = truncateRunText(raw, Math.max(1, mid));
      if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= maxJsonBytes) {
        best = candidate;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return best;
  };

  const readSingleResult = (
    sessionId: string,
    runId: string,
    turn: number | undefined,
    options: { budgetBytes: number; view?: LocalResultView | undefined; offset?: number | undefined; limit?: number | undefined },
  ): Record<string, unknown> => {
    if (typeof runId !== 'string' || !runId.trim()) {
      throw new PreparationRefused('Expected a non-empty run_id');
    }
    if (turn !== undefined && (!Number.isSafeInteger(turn) || turn < 1)) {
      throw new PreparationRefused('Expected a positive turn number');
    }
    const found = host.tracker.sessionResults(sessionId, runId);
    if (!found) throw new PreparationRefused('Local agent run not found in this session');
    const effectiveTurn = turn ?? (found.snapshot.turns ?? 1);
    const saved = found.read(effectiveTurn);
    if (saved) {
      const page = formatResultPage(saved, options.offset ?? 0, {
        budgetBytes: found.archived ? Math.max(1, options.budgetBytes - 16) : options.budgetBytes,
        ...(options.view ? { view: options.view } : {}),
        ...(options.limit !== undefined ? { limit: options.limit } : {}),
      });
      return found.archived ? { ...page, archived: true } : page;
    }
    if (!found.archived && (found.snapshot.turns ?? 1) === effectiveTurn && isLocalAgentRunLive(found.snapshot.phase)) {
      return formatLiveResult(found.snapshot, runId, effectiveTurn, options.budgetBytes);
    }
    throw new PreparationRefused('No retained result for that turn (unknown, legacy, or expired)');
  };

  host.registry.register(defineTool({
    name: LOCAL_AGENT_RESULT_TOOL,
    description: 'Read-only. Rely on background notifications. Do not poll. Use run_id or batch runs for missing evidence. Empty arguments list only active or unresolved runs in this session. List history only on explicit request.',
    parameters: {
      run_id: { type: 'string', description: 'Read a specific run, including archived or cold-stored results.' },
      turn: { type: 'integer', description: 'Optional positive turn number (defaults to the run’s latest turn).' },
      runs: {
        type: 'array',
        description: `Batch read up to ${MAX_RESULT_BATCH} runs in one call.`,
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            run_id: { type: 'string', required: true },
            turn: { type: 'integer' },
            view: { type: 'string', enum: [...RESULT_VIEWS] },
            offset: { type: 'integer' },
            limit: { type: 'integer' },
          },
        },
      },
      view: { type: 'string', enum: [...RESULT_VIEWS], description: 'Result view mode (default full). Use summary for metadata+preview, content for body-only, tail for the end of long output.' },
      offset: { type: 'integer', description: 'Pass nextOffset from the previous page for a long answer or run list.' },
      limit: { type: 'integer', description: 'Optional maximum characters to return in this page.' },
      include_history: { type: 'boolean', description: 'List all retained runs except manually archived ones, including cold storage.' },
      include_archived: { type: 'boolean', description: 'List all retained runs including manual archives and cold storage. Overrides include_history.' },
    },
    output: jsonOutput,
    isConcurrencySafe: () => true,
    presentCall: presentLocalAgentResultCall,
    presentResult: presentLocalAgentResultResult,
    execute: async ({ run_id, turn, runs, view, offset, limit, include_history, include_archived }, exec) => {
      const owner = requireRoot(exec.agent);
      const sessionId = String(owner.id);
      const budgetBytes = resultBudgetBytes(owner);

      if (run_id !== undefined && runs !== undefined) {
        throw new PreparationRefused('Specify either run_id or runs, not both.');
      }

      if (run_id === undefined && runs === undefined) {
        // Only explicit history requests may enumerate the cold index. Storage tier
        // and manual archive state are independent for both hot and cold records.
        const includeArchived = include_archived === true;
        const history = includeArchived || include_history === true
          ? host.tracker.listSessionRuns(sessionId, true)
          : undefined;
        const hot = history
          ? history.hot.filter(run => includeArchived || !run.sessionArchived)
          : host.tracker.listWorkingSet(sessionId);
        const cold = history?.archived.filter(row => includeArchived || !row.archived) ?? [];
        const activeCount = hot.filter(run => isLocalAgentRunLive(run.phase)).length;
        const rows: Record<string, unknown>[] = [
          ...hot.map(run => {
            const live = isLocalAgentRunLive(run.phase);
            return {
              runId: run.runId,
              turn: run.turns ?? 1,
              phase: run.phase,
              live,
              ...(run.sessionArchived && { archived: true, sessionArchived: true }),
              background: run.background,
              category: run.category,
              description: run.description,
              ...(run.agent ? { agent: run.agent } : {}),
              ...(run.model ? { model: run.model } : {}),
              startedAt: run.startedAt,
              updatedAt: run.updatedAt,
              ...(run.finishedAt ? { finishedAt: run.finishedAt } : {}),
              ...(run.deliveryGroup && { deliveryGroup: run.deliveryGroup }),
              ...(run.handoffFromRunId && { handoffFrom: run.handoffFromRunId }),
              ...(run.worktree ? { worktreeStatus: run.worktree.status, canResume: run.canResume,
                ...(run.worktree.handedOffToRunId && { ownerRunId: run.worktree.handedOffToRunId }) } : {}),
              ...(run.queuedPrompts?.length ? { queuedPromptsCount: run.queuedPrompts.length } : {}),
              ...(run.pendingQuestion && { needsCoordinatorReply: true }),
              ...(run.resultPendingTurn === (run.turns ?? 1) && { resultPending: true }),
              ...(live ? { progress: localTurnProgress(run) } : (run.receipt ? { receipt: run.receipt } : {})),
            };
          }),
          ...cold.map(row => ({
            runId: row.runId,
            turn: row.turns,
            phase: row.phase,
            live: false,
            // Keep the legacy cold lookup flag separate from manual archiving.
            archived: true,
            sessionArchived: row.archived,
            description: row.title,
            ...(row.agent ? { agent: row.agent } : {}),
            ...(row.model ? { model: row.model } : {}),
            updatedAt: row.updatedAt,
            ...(row.worktreeStatus ? { worktreeStatus: row.worktreeStatus } : {}),
          })),
        ];
        const listBase = {
          mode: 'list',
          activeCount,
          maxConcurrent: host.driver.maxConcurrentPerSession,
          totalRuns: rows.length,
          ...(includeArchived && { archivedCount: cold.length + hot.filter(run => run.sessionArchived).length }),
        };
        const listOverhead = Buffer.byteLength(JSON.stringify(listBase), 'utf8');
        const itemsBudget = Math.max(0, budgetBytes - listOverhead);
        return JSON.parse(JSON.stringify({
          ...listBase,
          ...pageItems(rows, offset ?? 0, itemsBudget),
        }));
      }

      // Batch mode: read up to MAX_RESULT_BATCH runs inside one strict shared byte budget.
      if (runs !== undefined) {
        if (!Array.isArray(runs) || runs.length === 0 || runs.length > MAX_RESULT_BATCH) {
          throw new PreparationRefused(`Select 1–${MAX_RESULT_BATCH} runs for batch reading.`);
        }
        const makeDeferredStub = (item: { run_id: string; turn?: number }): Record<string, unknown> => ({
          runId: boundStubRunId(item.run_id),
          ...(item.turn !== undefined ? { turn: item.turn } : {}),
          deferred: true,
          reason: 'batch_budget_exhausted',
        });
        const stubSizes = runs.map(item => Buffer.byteLength(JSON.stringify(makeDeferredStub(item)), 'utf8'));
        const suffixReserve = new Array<number>(runs.length).fill(0);
        for (let i = runs.length - 2; i >= 0; i--) {
          suffixReserve[i] = suffixReserve[i + 1]! + 1 + stubSizes[i + 1]!;
        }
        let currentEnvelopeBytes = Buffer.byteLength(
          JSON.stringify({ mode: 'batch', count: runs.length, results: [] }),
          'utf8',
        );
        const minTotalBytes = currentEnvelopeBytes + stubSizes[0]! + suffixReserve[0]!;
        if (minTotalBytes > budgetBytes) {
          throw new PreparationRefused('Batch request exceeds the inline budget.');
        }
        const results: Record<string, unknown>[] = [];
        for (let i = 0; i < runs.length; i++) {
          const item = runs[i]!;
          const commaBytes = i > 0 ? 1 : 0;
          const remainingCount = runs.length - i;
          const maxEntryBytes = budgetBytes - currentEnvelopeBytes - commaBytes - suffixReserve[i]!;
          const availableForRemaining = budgetBytes - currentEnvelopeBytes - commaBytes - (remainingCount - 1);
          const fairShare = Math.floor(availableForRemaining / remainingCount);
          const entryBudget = Math.min(maxEntryBytes, fairShare);

          let entry: Record<string, unknown>;
          if (entryBudget <= 0) {
            entry = makeDeferredStub(item);
          } else {
            const readOpts = {
              view: (item.view ?? view) as LocalResultView | undefined,
              offset: item.offset,
              limit: item.limit ?? limit,
            };
            try {
              entry = readSingleResult(sessionId, item.run_id, item.turn, {
                budgetBytes: entryBudget,
                ...readOpts,
              });
            } catch (err) {
              const isBudgetErr = err instanceof PreparationRefused && /exceeds the inline budget/i.test(err.message);
              if (isBudgetErr) {
                const retryBudget = Math.min(maxEntryBytes, Math.max(entryBudget * 2, 1_536));
                if (retryBudget > entryBudget) {
                  try {
                    entry = readSingleResult(sessionId, item.run_id, item.turn, {
                      budgetBytes: retryBudget,
                      ...readOpts,
                    });
                  } catch {
                    entry = makeDeferredStub(item);
                  }
                } else {
                  entry = makeDeferredStub(item);
                }
              } else {
                const rawError = err instanceof Error ? err.message : String(err);
                entry = {
                  runId: boundStubRunId(item.run_id),
                  ...(item.turn !== undefined ? { turn: item.turn } : {}),
                  ok: false,
                  error: truncateRunText(rawError, 240),
                };
              }
            }
          }

          let entryBytes = Buffer.byteLength(JSON.stringify(entry), 'utf8');
          if (entryBytes > maxEntryBytes) {
            entry = makeDeferredStub(item);
            entryBytes = stubSizes[i]!;
          }
          results.push(entry);
          currentEnvelopeBytes += commaBytes + entryBytes;
        }
        return JSON.parse(JSON.stringify({ mode: 'batch', count: results.length, results }));
      }

      // Single-run mode.
      return JSON.parse(JSON.stringify(readSingleResult(sessionId, run_id!, turn, {
        budgetBytes,
        view: view as LocalResultView | undefined,
        offset,
        limit,
      })));
    },
  }));

  host.registry.register(defineTool({
    name: LOCAL_AGENT_CANCEL_TOOL,
    description: 'Safe local run control (only cancels in-session child turns owned by this session): stop one or more active local agent turns. Defaults turn to the run’s current turn when omitted.',
    parameters: {
      run_id: { type: 'string', description: 'Local run ID to stop. Use runs for batch cancellation.' },
      turn: { type: 'integer', description: 'Optional exact turn guard; defaults to the run’s current turn.' },
      runs: {
        type: 'array',
        description: `Batch stop up to ${MAX_CANCEL_BATCH} runs in one call.`,
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            run_id: { type: 'string', required: true },
            turn: { type: 'integer' },
          },
        },
      },
      reason: { type: 'string', description: 'Optional short cancellation reason.' },
    },
    output: jsonOutput,
    isConcurrencySafe: () => true,
    presentCall: presentLocalAgentCancelCall,
    presentResult: presentLocalAgentCancelResult,
    execute: async ({ run_id, turn, runs, reason }, exec) => {
      const owner = requireRoot(exec.agent);
      const sessionId = String(owner.id);
      if ((run_id === undefined && runs === undefined) || (run_id !== undefined && runs !== undefined)) {
        throw new PreparationRefused('Specify either run_id or runs.');
      }
      const cancelReason = typeof reason === 'string' && reason.trim()
        ? truncateRunText(reason.trim(), 120)
        : 'Stopped by the owning agent';

      const cancelOne = (id: string, expectedTurn?: number, strict = true) => {
        if (typeof id !== 'string' || !id.trim()) {
          if (strict) throw new PreparationRefused('Expected a non-empty run_id');
          return { runId: id, status: 'not-found' as const };
        }
        if (expectedTurn !== undefined && (!Number.isSafeInteger(expectedTurn) || expectedTurn < 1)) {
          if (strict) throw new PreparationRefused('Expected a positive turn number');
          return { runId: id, turn: expectedTurn, status: 'turn-mismatch' as const };
        }
        const run = host.tracker.get(id, false);
        if (!run || run.resumeBlocked || run.sessionId !== sessionId) {
          if (strict) throw new PreparationRefused('Local agent run not found in this session');
          return { runId: id, ...(expectedTurn !== undefined ? { turn: expectedTurn } : {}), status: 'not-found' as const };
        }
        const currentTurn = run.turns ?? 1;
        if (expectedTurn !== undefined && expectedTurn !== currentTurn) {
          if (strict) throw new PreparationRefused('Not the current turn; no turn was stopped');
          return { runId: id, turn: expectedTurn, status: 'turn-mismatch' as const };
        }
        const effectiveTurn = expectedTurn ?? currentTurn;
        const status = host.tracker.cancel(id, cancelReason, effectiveTurn);
        const after = host.tracker.get(id, false);
        const queuedCount = after?.queuedPrompts?.length ?? 0;
        return {
          runId: id,
          turn: effectiveTurn,
          status,
          ...(queuedCount > 0 ? { queuedPromptsCount: queuedCount, queuePaused: Boolean(after?.queuePaused) } : {}),
        };
      };

      if (runs !== undefined) {
        if (!Array.isArray(runs) || runs.length === 0 || runs.length > MAX_CANCEL_BATCH) {
          throw new PreparationRefused(`Select 1–${MAX_CANCEL_BATCH} runs to cancel.`);
        }
        if (new Set(runs.map(item => item.run_id)).size !== runs.length) {
          throw new PreparationRefused('Select distinct run IDs to cancel.');
        }
        const results = runs.map(item => cancelOne(item.run_id, item.turn, false));
        return { count: results.length, results };
      }

      return cancelOne(run_id!, turn, true);
    },
  }));

  const worktreeTool = (coordinator: boolean) => defineTool({
    name: LOCAL_AGENT_WORKTREE_TOOL,
    description: 'Inspect, review diffs, preflight a batch without publishing, merge (atomic squash into target branch + checkout sync), or discard isolated Git worktree runs. Read-only for pending/inspect/diff/file_diff/status; inspect before merge. Discard requires explicit user consent and two calls: preview then repeat with returned members.',
    parameters: {
      action: { type: 'string', required: true, enum: [...coordinatorWorktreeActions] },
      run_id: { type: 'string', description: 'Single run ID shorthand for inspect, diff, file_diff, status, merge, or discard.' },
      turn: { type: 'integer', description: 'Optional turn number (defaults to the run’s latest turn).' },
      snapshot: { type: 'string', description: 'Use inspect pins for diff/file_diff. Only use discard preview pins for confirmed deletion.' },
      members: {
        type: 'array',
        description: 'Alternative member list (for multi-run status, batch merge, or explicit member tuples).',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            run_id: { type: 'string', required: true },
            turn: { type: 'integer' },
            snapshot: { type: 'string' },
          },
        },
      },
      path: { type: 'string', description: 'Literal changed path for paginated single-file file_diff.' },
      paths: { type: 'array', items: { type: 'string' }, description: `Up to ${MAX_WORKTREE_FILE_DIFF_BATCH} literal changed paths for batch file_diff.` },
      include_diff: { type: 'boolean', description: coordinator
        ? 'Inspect defaults to a pinned file summary. Set true for request, report and small patches.'
        : 'For inspect: set false to omit auto-inlined small diffs (default true).' },
      target_branch: { type: 'string', description: 'For merge: optional target branch name (defaults to the repository preferred/base branch).' },
      commit_message: { type: 'string', description: 'For merge: optional squash commit message.' },
      offset: { type: 'integer', description: 'Use nextOffset for subsequent pages.' },
    },
    output: jsonOutput,
    isConcurrencySafe: args => {
      const act = typeof args === 'object' && args !== null ? (args as { action?: unknown }).action : undefined;
      return act !== 'merge' && act !== 'discard';
    },
    presentCall: presentLocalAgentWorktreeCall,
    presentResult: presentLocalAgentWorktreeResult,
    execute: async ({ action, run_id, turn, snapshot, members, path, paths, include_diff, target_branch, commit_message, offset }, exec) => {
      if (!exec.agent || coordinator !== host.coordinator(exec.agent)) throw new PreparationRefused('Session mode changed.');
      if (run_id !== undefined && members?.length) {
        throw new PreparationRefused('Specify either top-level run_id or members, not both.');
      }
      if (path !== undefined && paths !== undefined) {
        throw new PreparationRefused('Specify either path or paths for file_diff, not both.');
      }
      const normalizedMembers = run_id !== undefined
        ? [{ runId: run_id, ...(turn !== undefined ? { turn } : {}), ...(snapshot !== undefined ? { snapshot } : {}) }]
        : (members ?? []).map(m => ({
            runId: m.run_id,
            ...(m.turn !== undefined ? { turn: m.turn } : {}),
            ...(m.snapshot !== undefined ? { snapshot: m.snapshot } : {}),
          }));
      const budgetBytes = worktreeBudgetBytes(exec.agent);
      const result = await host.reviewWorktrees(exec.agent, action, normalizedMembers, {
        ...(path !== undefined && { path }),
        ...(paths !== undefined && { paths }),
        ...(include_diff !== undefined && { includeDiff: include_diff }),
        ...(target_branch !== undefined && { targetBranch: target_branch }),
        ...(commit_message !== undefined && { commitMessage: commit_message }),
        ...(offset !== undefined && { offset }),
        signal: exec.signal,
        budgetBytes,
      });
      return JSON.parse(JSON.stringify({ ok: result.merged !== false, action, ...result }));
    },
  });
  host.registry.register(worktreeTool(false));
  host.registry.variants.set(LOCAL_AGENT_WORKTREE_TOOL, worktreeTool(true));

  host.registry.register(defineTool({
    name: LOCAL_AGENT_BRIEF_TOOL,
    description: 'Session-local scratchpad (isolated from the Git repo and host filesystem): manage session-scoped shared task specs/briefs (write/read/list/delete) for delegated local agents. Safe in plan and read-only modes.',
    parameters: {
      action: { type: 'string', required: true, enum: ['write', 'read', 'list', 'delete'], description: 'Operation.' },
      name: { type: 'string', description: 'Brief filename (e.g. "auth-spec.md", "approved-plan.md"). Required for write/read/delete.' },
      title: { type: 'string', description: 'Optional 1-line title for the session directory index.' },
      content: { type: 'string', description: 'Markdown/text content for write (<=28 KiB).' },
      offset: { type: 'integer', description: 'For read: pass nextOffset from the previous page.' },
      limit: { type: 'integer', description: 'For read: optional max characters per page.' },
    },
    output: jsonOutput,
    isConcurrencySafe: () => false,
    presentCall: presentLocalAgentBriefCall,
    presentResult: presentLocalAgentBriefResult,
    execute: async ({ action, name, title, content, offset, limit }, exec) => {
      const owner = requireRoot(exec.agent);
      const sessionId = String(owner.id);
      if (action === 'list') {
        const briefs = host.sessionContext.listBriefs(sessionId);
        const dir = host.sessionContext.buildDirectory(sessionId, host.tracker);
        return JSON.parse(JSON.stringify({
          ok: true,
          action,
          briefs,
          completedRuns: (dir?.runs ?? []).map(({ mountedPath: _m, ...row }) => row),
        }));
      }
      if (action === 'write') {
        if (typeof name !== 'string' || !name.trim()) {
          throw new PreparationRefused('local_agent_brief(write) requires name.');
        }
        if (typeof content !== 'string' || !content.trim()) {
          throw new PreparationRefused('local_agent_brief(write) requires non-empty content.');
        }
        const saved = host.sessionContext.writeBrief(sessionId, name, content, {
          ...(typeof title === 'string' && title.trim() ? { title } : {}),
          source: 'brief',
        });
        return JSON.parse(JSON.stringify({
          ok: true,
          action,
          name: saved.name,
          title: saved.title,
          version: saved.version,
          bytes: saved.bytes,
          updatedAt: saved.updatedAt,
          source: saved.source,
        }));
      }
      if (action === 'read') {
        if (typeof name !== 'string' || !name.trim()) {
          throw new PreparationRefused('local_agent_brief(read) requires name.');
        }
        const rec = host.sessionContext.readBrief(sessionId, name);
        if (!rec) throw new PreparationRefused(`Session brief "${name}" was not found.`);
        return JSON.parse(JSON.stringify(formatBriefPage(rec, offset ?? 0, {
          budgetBytes: resultBudgetBytes(owner),
          ...(limit !== undefined ? { limit } : {}),
        })));
      }
      if (action === 'delete') {
        if (typeof name !== 'string' || !name.trim()) {
          throw new PreparationRefused('local_agent_brief(delete) requires name.');
        }
        const deleted = host.sessionContext.deleteBrief(sessionId, name);
        return JSON.parse(JSON.stringify({ ok: true, action, name: name.trim(), deleted }));
      }
      throw new PreparationRefused(`Unsupported brief action "${String(action)}".`);
    },
  }));

  const statusTool = (coordinator = false) => defineTool({
    name: LOCAL_AGENT_STATUS_TOOL,
    description: 'Read-only. Use only for routing or availability questions. Reports agents, working set counts, live runs, categories, write policy and optional models. Do not poll.',
    parameters: {
      refresh: { type: 'boolean', description: 'Bypass cache and re-probe.' },
      include_models: {
        type: 'boolean',
        description: coordinator
          ? 'Include paged model catalog items (default false; automatically true when offset is provided).'
          : 'Include full per-agent model lists (default true).',
      },
      agent: { type: 'string', description: 'Optional local agent ID filter.' },
      ...(coordinator && { offset: { type: 'integer' as const, description: 'Continue the model catalog using nextOffset.' } }),
    },
    output: jsonOutput,
    isConcurrencySafe: () => true,
    presentCall: presentLocalAgentStatusCall,
    presentResult: presentLocalAgentStatusResult,
    execute: async (args, exec) => {
      const agent = exec.agent;
      if (!agent || !host.root(agent)) {
        throw new PreparationRefused('Local agent status requires the live root assistant');
      }
      const routing = host.config();
      const localCfg = effectiveLocalAgentsConfig(routing.localAgents);
      const signal = AbortSignal.any([exec.signal, host.lifetime.signal]);
      const allAgents = await host.discovery.probeAll(localCfg, {
        forceRefresh: args.refresh === true,
        signal,
      });
      const filterAgent = typeof args.agent === 'string' && args.agent.trim() ? args.agent.trim() : undefined;
      if (filterAgent && !allAgents.some(a => a.id === filterAgent)) {
        throw new PreparationRefused(`Unknown local agent "${filterAgent}". Expected: ${allAgents.map(a => a.id).join(', ')}.`);
      }
      const agents = filterAgent ? allAgents.filter(a => a.id === filterAgent) : allAgents;
      const registry = resolveActiveRegistry(routing);
      const activeCategories = registry.entries
        .filter(entry => !scenarioRule(routing.scenarioRoutes, entry.id)?.needsLocalTarget)
        .map(entry => entry.id);
      const workingSet = host.tracker.listWorkingSet(String(agent.id));
      const activeRuns = workingSet
        .filter(run => isLocalAgentRunLive(run.phase))
        .map(run => ({
          runId: run.runId,
          turn: run.turns ?? 1,
          phase: run.phase,
          category: run.category,
          description: truncateRunText(run.description, 120),
          ...(run.agent ? { agent: run.agent } : {}),
        }));
      const sessionRuns = {
        activeCount: activeRuns.length,
        maxConcurrent: host.driver.maxConcurrentPerSession,
        totalCount: workingSet.length,
        active: activeRuns,
      };
      const { writePolicy } = localCfg;
      if (host.coordinator(agent)) {
        const catalog = agents.flatMap(a => a.models.map(m => ({ agent: a.id, model: m.id, efforts: m.efforts })));
        const includeModels = args.include_models === true || args.offset !== undefined;
        const budgetBytes = resultBudgetBytes(agent);
        const buildBaseStatus = (opts: { maxActive?: number; maxErrorChars?: number; includeCategories?: boolean } = {}) => {
          const limitedActive = opts.maxActive !== undefined ? activeRuns.slice(0, opts.maxActive) : activeRuns;
          const activeTruncated = limitedActive.length < activeRuns.length;
          return {
            mode: 'coordinator',
            allowWrite: false,
            writePolicy: coordinatorPlanning(host.ctx, agent) || writePolicy === 'read-only' ? 'read-only' : 'worktree',
            ...(opts.includeCategories !== false ? { activeCategories } : { activeCategoriesCount: activeCategories.length }),
            sessionRuns: {
              ...sessionRuns,
              active: limitedActive,
              ...(activeTruncated ? { activeTruncated: true } : {}),
            },
            totalModels: catalog.length,
            agents: agents.map(({ id, label, enabled, available, quota, models, error }) => ({
              id,
              label,
              enabled,
              available,
              modelCount: models.length,
              ...(quota?.status === 'exhausted' ? { quotaState: 'exhausted' as const } : {}),
              ...(!available && error && (opts.maxErrorChars ?? 160) > 0
                ? { error: truncateRunText(error, opts.maxErrorChars ?? 160) }
                : {}),
            })),
          };
        };

        const fitBaseStatus = (targetBytes: number) => {
          let candidate = buildBaseStatus();
          if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= targetBytes) return candidate;
          if (activeRuns.length > 0) {
            let lo = 0;
            let hi = activeRuns.length - 1;
            let best = 0;
            while (lo <= hi) {
              const mid = Math.floor((lo + hi) / 2);
              if (Buffer.byteLength(JSON.stringify(buildBaseStatus({ maxActive: mid })), 'utf8') <= targetBytes) {
                best = mid;
                lo = mid + 1;
              } else {
                hi = mid - 1;
              }
            }
            candidate = buildBaseStatus({ maxActive: best });
            if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= targetBytes) return candidate;
          }
          for (const opts of [
            { maxActive: 0, maxErrorChars: 64, includeCategories: true },
            { maxActive: 0, maxErrorChars: 0, includeCategories: true },
            { maxActive: 0, maxErrorChars: 0, includeCategories: false },
          ]) {
            candidate = buildBaseStatus(opts);
            if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= targetBytes) return candidate;
          }
          return candidate;
        };

        if (!includeModels) {
          return JSON.parse(JSON.stringify(fitBaseStatus(budgetBytes)));
        }

        const pageOffset = args.offset ?? 0;
        const tryBuildPaged = (base: Record<string, unknown>): Record<string, unknown> | undefined => {
          const baseBytes = Buffer.byteLength(JSON.stringify(base), 'utf8');
          const itemsBudget = budgetBytes - baseBytes;
          if (itemsBudget <= 0) return undefined;
          try {
            const paged = pageItems(catalog, pageOffset, itemsBudget);
            const combined = { ...base, ...paged };
            if (Buffer.byteLength(JSON.stringify(combined), 'utf8') <= budgetBytes) return combined;
          } catch (err) {
            if (!(err instanceof PreparationRefused) || !/metadata too large/i.test(err.message)) throw err;
          }
          return undefined;
        };

        const fullBase = fitBaseStatus(budgetBytes);
        const directPaged = tryBuildPaged(fullBase);
        if (directPaged) return JSON.parse(JSON.stringify(directPaged));

        // Free space from optional baseStatus fields when `baseStatus` left too little room for a model page.
        const compactedBase = fitBaseStatus(Math.floor(budgetBytes * 0.5));
        const compactedPaged = tryBuildPaged(compactedBase);
        if (compactedPaged) return JSON.parse(JSON.stringify(compactedPaged));

        const remainingBudget = Math.max(0, budgetBytes - Buffer.byteLength(JSON.stringify(compactedBase), 'utf8'));
        return JSON.parse(JSON.stringify({
          ...compactedBase,
          ...pageItems(catalog, pageOffset, remainingBudget),
        }));
      }
      const includeModels = args.include_models !== false;
      return JSON.parse(JSON.stringify({
        writePolicy,
        allowWrite: writePolicy === 'workspace-write',
        timeoutSeconds: localCfg.timeoutSeconds,
        effortProfile: routing.effortProfile ?? DEFAULT_EFFORT_PROFILE,
        exceptions: localCfg.exceptions,
        activeCategories,
        sessionRuns,
        agents: agents.map(s => ({
          id: s.id,
          label: s.label,
          enabled: s.enabled,
          available: s.available,
          modelCount: s.models.length,
          ...(s.version ? { version: s.version } : {}),
          ...(s.signedIn !== undefined ? { signedIn: s.signedIn } : {}),
          ...(s.defaultServiceTier ? { defaultServiceTier: s.defaultServiceTier } : {}),
          ...(localCfg.agents[s.id]?.fastMode !== undefined ? { fastMode: localCfg.agents[s.id]!.fastMode } : {}),
          ...(s.autoParticipate !== undefined && { autoParticipate: s.autoParticipate }),
          ...(s.unavailableReason && { unavailableReason: s.unavailableReason }),
          ...(s.verifiedMcpBridge && { verifiedMcpBridge: s.verifiedMcpBridge }),
          manifest: s.manifest ?? host.adapterRegistry.get(s.id).manifest,
          ...(s.accounts ? { accounts: s.accounts.map(({ modelCapabilities: _mc, modelEfforts: _me, ...a }) => ({ ...a,
            quotaState: s.manifest?.quotaGranularity === 'none' ? 'unknown' : a.quotaState ?? a.quota?.status ?? 'unknown' })) } : {}),
          quotaState: s.manifest?.quotaGranularity === 'none'
            ? (s.quota?.status === 'exhausted' ? 'exhausted' : 'unknown')
            : s.quota?.status ?? 'unknown',
          ...((s.manifest?.quotaGranularity !== 'none' || s.quota?.status === 'exhausted') && s.quota ? { quota: s.quota } : {}),
          ...(s.coInstallConflict ? { coInstallConflict: s.coInstallConflict } : {}),
          ...(s.error ? { error: s.error } : {}),
          ...(includeModels ? {
            models: s.models.map(m => ({
              id: m.id,
              label: m.label,
              efforts: m.efforts,
              ...(m.defaultEffort ? { defaultEffort: m.defaultEffort } : {}),
              ...(m.imageInput !== undefined ? { imageInput: m.imageInput } : {}),
              ...(m.serviceTiers ? { serviceTiers: m.serviceTiers } : {}),
              ...(m.quotaGroup ? { quotaGroup: m.quotaGroup } : {}),
            })),
          } : {}),
        })),
      }));
    },
  });
  host.registry.register(statusTool());
  host.registry.variants.set(LOCAL_AGENT_STATUS_TOOL, statusTool(true));

  const delegateTool = (coordinator = false) => defineTool({
    name: LOCAL_AGENT_DELEGATE_TOOL,
    description: 'Delegate work to an OS-sandboxed local CLI agent (confined via Linux bwrap; read-only runs make zero file modifications, and worktree runs write only inside an isolated temporary Git branch without altering the main workspace or pushing remotes). Resume via resume_run_id, or steer/queue an active run. Runs in background by default.',
    parameters: {
      category: { type: 'string', description: 'Task category ID matching intent (e.g. scout, deep, code-review, debugging). Omit on resume; defaults to unspecified on new runs.' },
      profile_id: { type: 'string', description: 'Optional role profile ID. Omit to use the profile bound to the selected scenario.' },
      prompt: { type: 'string', required: true, description: 'Self-contained goal, scope, and checks (or follow-up / steer instruction on resume).' },
      description: { type: 'string', description: 'Optional short UI title (<=200 chars; auto-derived from prompt when omitted).' },
      context: { type: 'string', description: 'Confirmed user guidance, project rules and constraints for this turn (<=16 KiB).' },
      focus_files: { type: 'array', items: { type: 'string' }, description: 'Workspace-relative target files or path:line anchors (max 24).' },
      briefs: { type: 'array', items: { type: 'string' }, description: 'Attach up to 6 complete session briefs by name. Split incomplete plans.' },
      context_from_runs: { type: 'array', items: { type: 'string' }, description: 'Attach up to 4 completed results ("lar-xxx" for latest completed or "lar-xxx:2" for turn 2).' },
      delivery_group: { type: 'string', description: 'Use one unique short title for all worktree tasks delivering one user request in this session (max 100 chars).' },
      inspect_run_id: { type: 'string', description: 'Read-only: inspect an active worktree run directly inside its worktree.' },
      constraints: {
        type: 'object',
        additionalProperties: false,
        description: 'Optional task constraints (omit for automatic capability detection).',
        properties: {
          writeMode: { type: 'string', enum: coordinator ? ['read-only', 'worktree'] as const : ['read-only', 'worktree', 'workspace-write'] as const },
          requiresWorktree: { type: 'boolean' },
          requiresResume: { type: 'boolean' },
          requiresStrictReadOnly: { type: 'boolean' },
          ...operationParameters,
          requiresImage: { type: 'boolean' },
          requiresMcpBridge: { type: 'boolean' },
        },
      },
      agent: { type: 'string', enum: [...host.adapterRegistry.ids(), ''], description: 'Optional executor pin when named by the user; omit for auto routing.' },
      model: { type: 'string', description: 'Optional model override when named by the user; omit for auto routing.' },
      effort: { type: 'string', description: 'Optional reasoning effort override.' },
      ...(!coordinator && {
        approval_policy: { type: 'string', enum: [...DELEGATED_APPROVAL_POLICIES], description: 'AGY approval policy.' },
        account_id: { type: 'string', description: 'Pin advertised account ID.' },
        fast: { type: 'boolean', description: 'Codex Fast Mode.' },
      } as const),
      cwd: { type: 'string', description: 'Project directory. Required for new delegations from HOME. Choose a physical subproject.' },
      read_paths: { type: 'array', items: { type: 'string' }, description: 'Additional existing read-only paths. Verify each path before including it.' },
      image_paths: { type: 'array', items: { type: 'string' }, description: 'Local image paths (max 5).' },
      worktree: { type: 'boolean', description: 'Force isolated worktree (true) or read-only (false).' },
      require_task_report: { type: 'boolean', description: 'Require task report.' },
      resume_run_id: { type: 'string', description: 'RunId to continue (or redirect when paired with delivery).' },
      delivery: { type: 'string', enum: ['steer', 'queue'], description: 'With resume_run_id on an active run: steer (redirect live turn) or queue (run after current turn finishes).' },
      run_in_background: { type: 'boolean', description: 'Background by default.' },
    },
    output: jsonOutput,
    isConcurrencySafe: () => true,
    presentCall: presentLocalAgentDelegateCall,
    presentResult: presentLocalAgentDelegateResult,
    execute: async (raw, exec) => {
      const caller = exec.agent;
      if (!caller || !host.root(caller)) {
        throw new PreparationRefused('Local agent delegation requires the live root assistant');
      }
      if (coordinator !== host.coordinator(caller)) throw new PreparationRefused('Session mode changed. Refresh the available tools.');
      if (coordinator && raw.resume_run_id !== undefined && !raw.resume_run_id.trim())
        throw new PreparationRefused('Provide the original run ID to resume.');
      exec.signal.throwIfAborted();
      host.lifetime.signal.throwIfAborted();

      const rawRecord = raw as Record<string, unknown>;
      if (Object.hasOwn(rawRecord, 'sharedContext'))
        throw new PreparationRefused('sharedContext is retired; use constraints.requiresMcpBridge instead.');
      if (Object.hasOwn(rawRecord, 'editPaths'))
        throw new PreparationRefused('Single-file editPaths proposals are retired. Use worktree: true for isolated edits.');
      if (Object.hasOwn(rawRecord, 'skillName'))
        throw new PreparationRefused('skillName is retired; share DSH skills via the MCP bridge instead.');
      if (Object.hasOwn(rawRecord, 'accountId'))
        throw new PreparationRefused('Use canonical account_id instead of accountId.');
      if (Object.hasOwn(rawRecord, 'fork_run_id'))
        throw new PreparationRefused('fork_run_id is retired; start a new run or use resume_run_id.');
      if (['taskId', 'requestedTarget', 'minContextTokens', 'readPaths', 'imagePaths', 'requireTaskReport', 'focusFiles', 'contextFromRuns', 'inspectRunId', 'deliveryGroup'].some(key => Object.hasOwn(rawRecord, key)))
        throw new PreparationRefused('Unsupported delegation fields. Use the local_agent_delegate schema.');

      const args = delegationInput(raw);
      const routing = host.config();
      const registry = resolveActiveRegistry(routing);

      if (args.agent !== undefined && (!isLocalAgentId(args.agent) || !host.adapterRegistry.ids().includes(args.agent))) {
        throw new PreparationRefused(`Unknown local agent "${String(args.agent)}". Expected: ${host.adapterRegistry.ids().join(', ')}.`);
      }
      const accountId = args.account_id;
      const camelApproval = (args as Record<string, unknown>).approvalPolicy;
      if (camelApproval !== undefined && args.approval_policy !== undefined && camelApproval !== args.approval_policy)
        throw new PreparationRefused('Conflicting approval policies.');
      const requestedApproval = args.approval_policy === undefined ? camelApproval : args.approval_policy;
      if (requestedApproval !== undefined && !isDelegatedApprovalPolicy(requestedApproval))
        throw new PreparationRefused('Invalid delegated approval policy.');
      if (requestedApproval && args.agent && args.agent !== 'agy')
        throw new PreparationRefused('approval_policy requires the AGY executor. Omit approval_policy for other agents.');

      const requestedAgent = args.agent;
      const requestedProfileId = typeof args.profile_id === 'string' && args.profile_id.trim() ? args.profile_id.trim() : undefined;
      const requestedModel = typeof args.model === 'string' && args.model.trim() ? args.model.trim() : undefined;
      const requestedEffort = typeof args.effort === 'string' && args.effort.trim() ? args.effort.trim() : undefined;
      const explicitFast = typeof args.fast === 'boolean' ? args.fast : undefined;
      const resumeRunId = typeof args.resume_run_id === 'string' && args.resume_run_id.trim()
        ? args.resume_run_id.trim()
        : undefined;
      const delivery = args.delivery;
      if (delivery !== undefined && delivery !== 'steer' && delivery !== 'queue') {
        throw new PreparationRefused('Invalid delivery mode. Expected "steer" or "queue".');
      }
      if (delivery !== undefined && !resumeRunId) {
        throw new PreparationRefused('delivery requires resume_run_id.');
      }
      if (args.resume_run_id !== undefined && !resumeRunId) {
        throw new PreparationRefused('Provide the original run ID to resume.');
      }

      const prompt = typeof args.prompt === 'string' ? args.prompt : '';
      const rawCategory = typeof args.category === 'string' ? args.category.trim() : '';
      const rawDescription = typeof args.description === 'string' ? args.description : '';
      const inlineContext = parseInlineContext(args.context);
      const focusFiles = parseFocusFiles(args.focus_files);
      const briefRefs = parseBriefRefs(args.briefs);
      const contextFromRuns = parseContextFromRuns(args.context_from_runs);
      if (args.delivery_group !== undefined && (typeof args.delivery_group !== 'string' ||
          args.delivery_group.length > 100 || /[\x00-\x1f\x7f]/.test(args.delivery_group)))
        throw new PreparationRefused('Invalid delivery_group.');
      const deliveryGroup = args.delivery_group?.trim();
      const inspectRunId = parseInspectRunId(args.inspect_run_id);

      const runInBackground = args.run_in_background ?? true;
      const originatingStep = exec.toolStep;
      if (originatingStep) {
        const root = host.coverage?.auditedRoot?.(caller);
        const definition = host.registry.get(LOCAL_AGENT_DELEGATE_TOOL, caller);
        if (originatingStep.agent !== caller || typeof exec.token !== 'symbol' || !definition || exec.definition !== definition ||
          !(originatingStep.declares(definition) || (root?.kind === 'ptc' && root.root.declaredBy(originatingStep)
            && root.root.bindings(caller, originatingStep).includes(definition))))
          throw new PreparationRefused('Delegation no longer belongs to the declaring step.');
      }
      const rawReadPaths = args.read_paths;
      const rawImagePaths = args.image_paths;
      const boundAgent = requestedAgent ?? (resumeRunId && host.tracker.get(resumeRunId, false)?.agent);
      if (boundAgent && (rawReadPaths?.length || rawImagePaths?.length)) {
        const refusal = executorInputRefusal(boundAgent, host.adapterRegistry.manifest(boundAgent), turnInputRequirements(rawImagePaths, rawReadPaths));
        if (refusal) throw new PreparationRefused(refusal);
      }

      const callId = exec.callId ? String(exec.callId) : randomUUID();
      const admitted = host.tracker.admittedCall(String(caller.id), callId);
      if (admitted?.delivery) {
        if (admitted.delivery === 'unknown') throw new PreparationRefused(UNKNOWN_DELIVERY);
        if (admitted.delivery === 'sending') throw new PreparationRefused('Delivery in progress. Do not resend.');
        if (admitted.delivery === 'not_sent') throw new PreparationRefused('Delivery was not sent.');
        if (!delivery || resumeRunId !== admitted.runId)
          throw new PreparationRefused('Delivery already admitted for another request.');
        host.tracker.assertRunPersisted(admitted.runId);
        return {
          runId: admitted.runId, turn: admitted.turn, replayed: true,
          status: admitted.delivery,
          ...(admitted.delivery === 'steered' && { steered: true }),
        };
      }
      if (admitted) {
        const prior = host.tracker.turnResult(admitted.runId, admitted.turn);
        const current = host.tracker.get(admitted.runId, false);
        if (prior && !runInBackground) {
          if (prior.status !== 'completed') throw new Error(JSON.stringify(prior));
          return formatResultPage(prior, 0, {
            budgetBytes: resultBudgetBytes(caller),
          });
        }
        const status = prior?.status ?? (current?.turns === admitted.turn && isLocalAgentRunLive(current.phase)
          ? current.phase : 'result_unavailable');
        return {
          ...admitted,
          status,
          replayed: true,
          ...(prior?.receipt ? { receipt: prior.receipt } : {}),
          readWith: { tool: LOCAL_AGENT_RESULT_TOOL, run_id: admitted.runId, turn: admitted.turn },
        };
      }

      const capForeground = (reply: Record<string, unknown>) => {
        if (reply.status !== 'completed') return reply;
        const budgetBytes = resultBudgetBytes(caller);
        if (Buffer.byteLength(JSON.stringify(reply), 'utf8') <= budgetBytes) return reply;
        const saved = host.tracker.turnResult(String(reply.runId), Number(reply.turn));
        return saved
          ? capForegroundReply(reply, budgetBytes, { saved })
          : { runId: reply.runId, turn: reply.turn, status: 'result_unavailable' };
      };

      // Fast path: continue, steer, or queue on an existing local agent session via resume_run_id.
      if (resumeRunId) {
        if (deliveryGroup && deliveryGroup !== host.tracker.get(resumeRunId, false)?.deliveryGroup)
          throw new PreparationRefused('Resume preserves the original delivery_group.');
        if (inspectRunId) {
          throw new PreparationRefused('inspect_run_id cannot be combined with resume_run_id.');
        }
        const existing = host.tracker.get(resumeRunId, false);
        if (!existing || existing.resumeBlocked || existing.sessionId !== String(caller.id)) {
          throw new PreparationRefused(`Cannot resume local agent run "${resumeRunId}": run not found.`);
        }
        if (requestedProfileId && requestedProfileId !== existing.profileId)
          throw new PreparationRefused('Cannot change the role profile on an in-place resume; start a new task or use handoff.');
        const categoryId = rawCategory || existing.category;
        const description = rawDescription.trim() ? rawDescription : existing.description;
        validateDelegateArgs({ category: categoryId, prompt, description });
        if (rawCategory && !registry.byId.has(rawCategory)) {
          const activeIds = registry.entries.map(e => e.id).join(', ');
          throw new PreparationRefused(`Inactive or unknown task category "${rawCategory}". Active categories: ${activeIds}.`);
        }
        if (!host.matchesAccount(existing, accountId))
          throw new PreparationRefused('Cannot switch account on an in-place resume; use handoff instead');
        if (requestedAgent && requestedAgent !== existing.agent) {
          throw new PreparationRefused('Resume must use the original agent and account.');
        }
        if (args.worktree !== undefined && args.worktree !== !!existing.worktree)
          throw new PreparationRefused('Cannot change the original worktree binding.');
        if (args.cwd !== undefined) {
          const cwd = resolve(resolveWorkingDirectory(host.ctx, caller), args.cwd);
          if (cwd !== existing.cwd && cwd !== existing.worktree?.repoRoot)
            throw new PreparationRefused('Resume requires the original workspace.');
        }
        const resumeBaseCwd = existing.cwd ?? resolveWorkingDirectory(host.ctx, caller);
        const protectedOpts = host.protectedRoots?.(caller) ?? host.stateDir;
        const resumeReadPaths = parseExplicitReadPaths(rawReadPaths, resumeBaseCwd, protectedOpts);
        const resumeImages = loadImagePathsAsAttachments(rawImagePaths, resumeBaseCwd, 0, protectedOpts);

        // Live steer / queue delivery on an active (or queued) run.
        if (delivery) {
          if (args.run_in_background === false) {
            throw new PreparationRefused('delivery: steer/queue operates asynchronously; omit run_in_background or set it to true.');
          }
          if (args.constraints || resumeReadPaths.length || requestedApproval ||
              inlineContext || focusFiles.length || briefRefs.length || contextFromRuns.length) {
            throw new PreparationRefused('delivery: steer/queue reuses the active run’s existing boundary; omit constraints, read_paths, context fields, and approval_policy.');
          }
          const action = delivery === 'steer' ? 'steer' : 'enqueue';
          const queuedRes = await host.queueActionFromTool(resumeRunId, {
            action,
            ...(exec.callId && { [queueToolCallId]: callId }),
            prompt,
            expectedTurn: existing.turns ?? 1,
            ...(requestedModel ? { model: requestedModel } : {}),
            ...(requestedEffort ? { effort: requestedEffort } : {}),
            ...(resumeImages.length ? { images: resumeImages } : {}),
          }, true);
          if (!queuedRes.ok) throw new PreparationRefused(queuedRes.error);
          return JSON.parse(JSON.stringify({
            status: queuedRes.steered ? 'steered' : 'queued',
            runId: resumeRunId,
            turn: queuedRes.turn ?? (existing.turns ?? 1),
            ...(queuedRes.queued !== undefined ? { queuedPromptsCount: queuedRes.queued } : {}),
            ...(queuedRes.steered ? { steered: true } : {}),
          }));
        }

        if (isLocalAgentRunLive(existing.phase)) {
          throw new PreparationRefused(
            `Cannot resume local agent run "${resumeRunId}": run is currently active. Pass delivery: "steer" or delivery: "queue" to direct it.`,
          );
        }

        const resumeOpts: LocalAgentResumeOptions = {
          ...(resumeImages.length ? { images: resumeImages } : {}),
          ...(resumeReadPaths.length ? { readPaths: resumeReadPaths } : {}),
          ...(args.require_task_report ? { requireTaskReport: true } : {}),
          ...(requestedApproval ? { approvalPolicy: requestedApproval } : {}),
          ...(accountId ? { accountId } : {}),
          ...(args.constraints ? { constraints: args.constraints } : {}),
          ...(requestedModel ? { model: requestedModel } : {}),
          ...(requestedEffort ? { effort: requestedEffort } : {}),
          ...(explicitFast !== undefined ? { fast: explicitFast } : {}),
          ...(inlineContext ? { context: inlineContext } : {}),
          ...(focusFiles.length ? { focusFiles } : {}),
          ...(briefRefs.length ? { briefs: briefRefs } : {}),
          ...(contextFromRuns.length ? { contextFromRuns } : {}),
        };
        const started = await host.startResumedTurn(resumeRunId, caller, prompt, resumeOpts, {
          ...(originatingStep && { originatingStep }),
          callId,
          notify: runInBackground,
          ...(runInBackground ? {} : { foreground: exec.signal }),
        });
        if (!started.ok) {
          throw new PreparationRefused(`Cannot resume local agent run "${resumeRunId}": ${started.error}`);
        }
        const { turn: resumeTurn, snapshot, done } = started;
        const bgReceipt = (detached = false) => JSON.parse(JSON.stringify({
          status: 'background',
          ...(detached ? { detached: true } : {}),
          resumed: true,
          turn: resumeTurn,
          runId: resumeRunId,
          evidence: started.evidence,
          category: existing.category,
          description,
          readOnly: snapshot.readOnly,
          ...(snapshot.worktree ? { worktree: { path: snapshot.worktree.path, branch: snapshot.worktree.branch, status: snapshot.worktree.status } } : {}),
          ...(existing.accountId ? { accountId: existing.accountId } : {}),
          ...(existing.routeSummary ? { routeSummary: existing.routeSummary } : {}),
          ...(existing.agent ? { agent: existing.agent, agentLabel: formatLocalAgentLabel(existing.agent, existing.agentLabel) } : {}),
        }));
        if (!runInBackground) {
          const reply = await host.driver.waitOrDetach(resumeRunId, done, () => bgReceipt(true));
          return capForeground(reply as Record<string, unknown>);
        }
        return bgReceipt();
      }

      // Fresh delegation: only `prompt` is mandatory; omitted `category` falls back to neutral `unspecified`.
      const effectiveCategory = rawCategory || resolveDefaultCategoryId(registry);
      const effectiveDescription = rawDescription.trim() ? rawDescription : deriveDelegateDescription(prompt);
      validateDelegateArgs({ category: effectiveCategory, prompt, description: effectiveDescription });
      const cat = registry.byId.get(effectiveCategory);
      if (!cat) {
        const activeIds = registry.entries.map(e => e.id).join(', ');
        throw new PreparationRefused(`Inactive or unknown task category "${effectiveCategory}". Active categories: ${activeIds}.`);
      }

      const freshBaseCwd = resolve(resolveWorkingDirectory(host.ctx, caller), typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : '.');
      const protectedOpts = host.protectedRoots?.(caller) ?? host.stateDir;
      const freshReadPaths = parseExplicitReadPaths(rawReadPaths, freshBaseCwd, protectedOpts);
      const freshImages = loadImagePathsAsAttachments(rawImagePaths, freshBaseCwd, 0, protectedOpts);

      const reply = await host.startPreparedTurn(coordinator ? 'coordinator' : 'standard', {
        ...(args.require_task_report ? { requireTaskReport: true } : {}),
        ...args,
        category: cat.id,
        prompt,
        description: effectiveDescription,
        ...(requestedProfileId ? { profileId: requestedProfileId } : {}),
        ...(freshReadPaths.length ? { readPaths: freshReadPaths } : {}),
        ...(freshImages.length ? { images: freshImages } : {}),
        ...(requestedAgent ? { agent: requestedAgent } : {}),
        ...(requestedApproval ? { approvalPolicy: requestedApproval } : {}),
        ...(accountId ? { accountId } : {}),
        ...(inlineContext ? { context: inlineContext } : {}),
        ...(focusFiles.length ? { focusFiles } : {}),
        ...(briefRefs.length ? { briefs: briefRefs } : {}),
        ...(contextFromRuns.length ? { contextFromRuns } : {}),
        ...(inspectRunId ? { inspectRunId } : {}),
        ...(deliveryGroup && { deliveryGroup }),
      }, caller, callId, runInBackground, exec.signal, originatingStep);
      return capForeground(reply);
    },
  });

  const registerDelegate = () => {
    const tool = delegateTool(true);
    // defineTool validates nested constraints, but its implicit top-level object is open.
    // Reject unknown keys before normalization (including empty pins and claims of user intent).
    const fields = Object.keys(tool.parameters.properties as object);
    const allowed = new Set(fields);
    const required = new Set(Array.isArray(tool.parameters.required) ? tool.parameters.required : []);
    const resume = fields.filter(key => required.has(key) || key === 'resume_run_id');
    const guidance = `Allowed fields: ${fields.join(', ')}. Required for new delegations: prompt (category and description auto-derive when omitted). ` +
      `Required to resume: ${resume.join(', ')}. Omit agent/model/effort unless explicitly requested by the user.`;
    host.registry.variants.set(LOCAL_AGENT_DELEGATE_TOOL, {
      ...tool,
      parameters: { ...tool.parameters, additionalProperties: false },
      execute: async (args, exec) => {
        if (!args || typeof args !== 'object' || Array.isArray(args))
          throw new PreparationRefused(`Coordinator delegation requires an arguments object. ${guidance}`);
        const unknown = Object.keys(args).filter(key => !allowed.has(key));
        if (unknown.length) {
          const rejected = unknown.map(key => /^[a-zA-Z_]\w{0,40}$/.test(key) ? key : JSON.stringify(key)).join(', ');
          throw new PreparationRefused(`Unsupported coordinator delegation field(s): ${rejected}. ${guidance}`);
        }
        return await tool.execute(args, exec);
      },
    });
    return host.registry.register(delegateTool());
  };
  let removeDelegate = registerDelegate();
  host.ctx.effect(() => host.adapterRegistry.onRegister(() => {
    removeDelegate();
    removeDelegate = registerDelegate();
    host.refreshVisibility('registration');
  }), 'octopus.adapterRegistrations');

  host.ctx.tools.include(host.registry);
}
