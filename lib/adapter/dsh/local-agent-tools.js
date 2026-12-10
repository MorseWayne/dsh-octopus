import { AgentAdapterRegistry, resolveAdapterRegistry } from "../agents/registry.js";
import { UnsupportedModelError } from "../engines/agy/runtime/session-pool.js";
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { SessionId } from '@deepseek-ai/dsh-session';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { AgentToolRegistry } from '@deepseek-ai/dsh-tools/pipeline';
import { resolveActiveRegistry } from "../../core/active-registry.js";
import { isBuiltinId } from "../../core/categories.js";
import { buildCategoryPrompt, validateDelegateArgs } from "../../core/delegation.js";
import { buildHandoffPrompt } from "../../core/diff-annotations.js";
import { PreparationRefused } from "../../core/dispatch-receipt.js";
import { canResumeLocalAgentRun, formatRunDuration, isLocalAgentRunLive, summarizeRunTokens, truncateRunText, } from "../../core/local-agent-runs.js";
import { DEFAULT_WORKTREE_AUTO_CLEAN_DAYS, DELEGATED_APPROVAL_POLICIES, isDelegatedApprovalPolicy, chooseAccount, routeSummary, formatLocalAgentLabel, effectiveHostCapabilitiesConfig, effectiveLocalAgentWritePolicy, effectiveLocalAgentsConfig, findModelInAgent, isLocalAgentId, isLocalAgentWritePolicy, resolveCliModelInvocation, selectLocalAgentTarget, shouldAutoWorktree, } from "../../core/local-agents.js";
import { scenarioSchema, tupleKey, workloads, focuses } from "../../core/reviewed-routing.js";
import { routingConfigFingerprint } from "../../core/routing-policy.js";
import { listShareableHostToolsCatalog, startLocalAgentCapabilityBridge } from "./local-agent-bridge.js";
import { LocalAgentDiscovery } from "./local-agent-discovery.js";
import {} from "./local-agent-executor.js";
import { LocalAgentTurnDriver, resultPage } from "./local-agent-turn-driver.js";
import { LocalAgentRunTracker, } from "./local-agent-tracker.js";
import { cleanupWorktreeEntry, cleanupWorktrees, createLocalAgentWorktree, discardLocalAgentWorktree, getLocalAgentWorktreeDiff, getLocalAgentWorktreeFileDiff, InvalidDiffPath, mergeLocalAgentWorktree, reconcileLocalAgentWorktree, scanWorktreeStorage, verifyManagedWorktree, } from "./local-agent-worktree.js";
import { reviewShortlist } from "./reviewed-dispatch.js";
function resumeBlocker(run) {
    if (run.worktree && run.worktree.status !== 'active')
        return 'The worktree is closed.';
    if (!canResumeLocalAgentRun(run))
        return 'No agent was selected before interruption.';
    if (run.worktree && !statSync(run.worktree.path, { throwIfNoEntry: false })?.isDirectory())
        return `Worktree directory is missing. Restore it at ${run.worktree.path} before resuming.`;
}
async function coldRecoveryPrompt(run, turn, previous, followUp) {
    const progress = (run.transcript ?? []).filter(item => item.id !== `user-turn-${turn}`).slice(-8).map(item => truncateRunText('text' in item ? item.text : item.title, 400));
    let status = '';
    if (run.worktree) {
        try {
            const { stdout } = await promisify(execFile)('git', ['--no-optional-locks', 'status', '--short'], {
                cwd: run.worktree.path, timeout: 3000, maxBuffer: 256 * 1024,
            });
            status = truncateRunText(stdout, 3000) || '(clean)';
        }
        catch {
            status = '(status unavailable)';
        }
    }
    return [
        'The previous attempt was interrupted before its thread could be resumed. Continue the same task in place on this fresh thread.',
        `Original task: ${truncateRunText(run.description, 1000)}\n${truncateRunText(run.prompt ?? '', 4000)}`,
        `Recent progress:\n${progress.join('\n')}\n${truncateRunText(previous ?? '', 2000)}`,
        status && `Inspect existing worktree edits before continuing:\n${status}`,
        `Follow-up:\n${followUp}`,
    ].filter(Boolean).join('\n\n');
}
export const LOCAL_AGENT_DELEGATE_TOOL = 'local_agent_delegate';
export const LOCAL_AGENT_STATUS_TOOL = 'local_agent_status';
export const LOCAL_AGENT_RESULT_TOOL = 'local_agent_result';
export const LOCAL_AGENT_CANCEL_TOOL = 'local_agent_cancel';
export const LOCAL_AGENT_WORKTREE_TOOL = 'local_agent_worktree';
const STARTUP_WORKTREE_RECONCILE_DELAY_MS = 2_000;
const PERIODIC_WORKTREE_RECONCILE_INTERVAL_MS = 30 * 60_000;
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const RECONCILE_STATES = new Set(['pending_changes', 'empty', 'merged_external', 'diverged', 'missing']);
const READ_ONLY_BOUNDARY = 'Execution policy: READ-ONLY. Do not modify, create, or delete workspace files or run mutating commands; inspect and report findings only.';
const WORKTREE_BOUNDARY = 'Execution policy: ISOLATED GIT WORKTREE. You are working inside a dedicated Git worktree branch; you may safely edit files and run checks here. Do not push to remotes or modify files outside this worktree directory.';
function checkWriteBoundary(constraints, mode) {
    if (constraints?.writeMode && constraints.writeMode !== mode) {
        throw new PreparationRefused(`Task requires ${constraints.writeMode}, but the turn's write policy is ${mode}.`);
    }
    if (constraints?.requiresStrictReadOnly && mode !== 'read-only') {
        throw new PreparationRefused('Strict read-only requires a read-only turn.');
    }
}
function resolveWorkingDirectory(ctx, agent, requestedCwd) {
    if (typeof requestedCwd === 'string' && requestedCwd.trim())
        return requestedCwd.trim();
    if (!agent)
        return process.cwd();
    const wd = ctx.get('workingDirectory');
    try {
        const dir = wd?.get?.(agent.session);
        if (dir)
            return dir;
    }
    catch { /* fallback below */ }
    const headerCwd = agent.session.header.cwd;
    if (typeof headerCwd === 'string' && headerCwd.trim())
        return headerCwd;
    return process.cwd();
}
function parseToolResultJson(result) {
    for (const block of result.content) {
        if (block.type === 'text' && typeof block.text === 'string') {
            const trimmed = block.text.trim();
            if (!trimmed.startsWith('{'))
                continue;
            try {
                const parsed = JSON.parse(trimmed);
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                    return parsed;
                }
            }
            catch { /* ignore */ }
        }
    }
    return undefined;
}
function formatReviewBadge(review) {
    if (!review || typeof review !== 'object')
        return undefined;
    const r = review;
    const status = typeof r.status === 'string' ? r.status : '';
    const reviewer = typeof r.reviewer === 'string' ? r.reviewer : '';
    if (status === 'reviewed') {
        const decisionObj = r.decision;
        const verdict = typeof decisionObj?.decision === 'string' ? decisionObj.decision : 'approved';
        return reviewer ? `reviewed (${verdict}) by ${reviewer}` : `reviewed (${verdict})`;
    }
    if (status === 'fallback') {
        return reviewer ? `review fallback (${reviewer})` : 'review fallback';
    }
    if (status === 'single-candidate') {
        return 'single candidate';
    }
    return undefined;
}
export function presentLocalAgentStatusCall(args) {
    const refresh = typeof args === 'object' && args !== null && args.refresh === true;
    return {
        card: 'generic',
        title: refresh ? 'Refresh local CLI agents' : 'Check local CLI agents',
        kind: 'read',
    };
}
export function presentLocalAgentStatusResult(_args, result) {
    if (result.isError)
        return undefined;
    const data = parseToolResultJson(result);
    if (!data)
        return undefined;
    const priority = typeof data.priority === 'string' ? data.priority : 'dsh-first';
    const writePolicy = isLocalAgentWritePolicy(data.writePolicy)
        ? data.writePolicy
        : (data.allowWrite === true ? 'workspace-write' : 'read-only');
    const agents = Array.isArray(data.agents) ? data.agents : [];
    const lines = [
        `**Priority:** \`${priority}\` · **Write policy:** \`${writePolicy}\``,
        '',
    ];
    for (const agent of agents) {
        const label = typeof agent.label === 'string' ? agent.label : String(agent.id ?? 'agent');
        const available = agent.available === true;
        const enabled = agent.enabled !== false;
        const version = typeof agent.version === 'string' ? `v${agent.version}` : '';
        const modelsCount = Array.isArray(agent.models) ? agent.models.length : 0;
        const state = !enabled ? 'Disabled' : available ? `Ready (${modelsCount} models)` : 'Unavailable';
        const err = typeof agent.error === 'string' && agent.error ? ` — ${agent.error}` : '';
        lines.push(`- **${label}** ${version}: ${state}${err}`);
    }
    return {
        card: 'generic',
        title: `Local CLI agents (${priority})`,
        content: [{ type: 'text', text: lines.join('\n') }],
    };
}
export function presentLocalAgentDelegateCall(args) {
    const input = (typeof args === 'object' && args !== null ? args : {});
    const agent = typeof input.agent === 'string' && isLocalAgentId(input.agent)
        ? formatLocalAgentLabel(input.agent)
        : 'Local Agent';
    const category = typeof input.category === 'string' && input.category.trim() ? input.category.trim() : 'task';
    const description = typeof input.description === 'string' && input.description.trim()
        ? truncateRunText(input.description, 88)
        : '';
    const bg = input.run_in_background !== false ? ' [bg]' : '';
    const title = description
        ? `${agent} · ${category}${bg}: ${description}`
        : `${agent} · ${category}${bg}`;
    const rawInput = {
        category,
        ...(typeof input.agent === 'string' ? { agent: input.agent } : {}),
        ...(typeof input.model === 'string' ? { model: input.model } : {}),
        ...(typeof input.effort === 'string' ? { effort: input.effort } : {}),
        ...(typeof input.fast === 'boolean' ? { fast: input.fast } : {}),
        ...(typeof input.workload === 'string' ? { workload: input.workload } : {}),
        ...(typeof input.depth === 'string' ? { depth: input.depth } : {}),
        ...(typeof input.run_in_background === 'boolean' ? { run_in_background: input.run_in_background } : {}),
        ...(typeof input.description === 'string' ? { description: input.description } : {}),
    };
    return {
        card: 'generic',
        title,
        kind: 'execute',
        rawInput,
    };
}
export function presentLocalAgentDelegateResult(args, result) {
    if (result.isError)
        return undefined;
    const data = parseToolResultJson(result);
    if (!data)
        return undefined;
    const input = (typeof args === 'object' && args !== null ? args : {});
    const status = typeof data.status === 'string' ? data.status : '';
    const agentLabel = typeof data.agentLabel === 'string'
        ? data.agentLabel
        : (typeof data.agent === 'string' && isLocalAgentId(data.agent) ? formatLocalAgentLabel(data.agent) : 'Local Agent');
    const model = typeof data.model === 'string' ? data.model : '';
    const effort = typeof data.effort === 'string' && data.effort ? data.effort : '';
    const category = typeof data.category === 'string' ? data.category : String(input.category ?? '');
    const readOnly = data.readOnly !== false;
    const reviewBadge = formatReviewBadge(data.review);
    if (status === 'background') {
        const turn = typeof data.turn === 'number' ? data.turn : 1;
        const runId = typeof data.runId === 'string' ? data.runId : '';
        const desc = typeof data.description === 'string' ? data.description : '';
        const detached = data.detached === true;
        const lines = [
            detached
                ? `Moved local agent \`${runId}\`, turn ${turn} to the background to avoid blocking.`
                : `Started local agent \`${runId}\`, turn ${turn}.`,
            `- **Category:** \`${category}\` · **Mode:** ${readOnly ? 'read-only' : 'workspace-write'}`,
            ...(desc ? [`- **Task:** ${desc}`] : []),
            '- Live progress and steps are streaming in the Session Panel (**Local Agents**).',
            '- Results and stall notices arrive automatically. Use `local_agent_result` to read this turn or `local_agent_cancel` to stop it.',
        ];
        return {
            card: 'generic',
            title: `Local Agent · ${category} (background · ${runId} · turn ${turn})`,
            content: [{ type: 'text', text: lines.join('\n') }],
        };
    }
    if (status === 'completed') {
        const durationMs = typeof data.durationMs === 'number' ? data.durationMs : undefined;
        const durationText = durationMs !== undefined ? formatRunDuration(durationMs) : undefined;
        const tokensText = summarizeRunTokens(data.usage);
        const modelSpec = model ? `${model}${effort ? ` (${effort})` : ''}` : '';
        const titleParts = [agentLabel, modelSpec, durationText].filter(Boolean);
        const metaParts = [
            category ? `**Category:** \`${category}\`` : '',
            `**Mode:** ${readOnly ? 'read-only' : 'workspace-write'}`,
            reviewBadge ? `**Review:** ${reviewBadge}` : '',
            tokensText ? `**Usage:** ${tokensText}` : '',
        ].filter(Boolean);
        const response = typeof data.response === 'string' ? data.response : '';
        const body = [
            metaParts.join(' · '),
            '',
            '---',
            '',
            response,
        ].join('\n');
        return {
            card: 'generic',
            title: titleParts.join(' · '),
            content: [{ type: 'text', text: body }],
        };
    }
    return undefined;
}
export class LocalAgentTools {
    ctx;
    access;
    adapterRegistry;
    discovery;
    tracker;
    runner;
    worktreeBaseDir;
    registry = new AgentToolRegistry();
    lifetime = new AbortController();
    driver;
    coverage;
    pendingSteers = new Map();
    uiRootHandles = new Set();
    liveControls = new Map();
    pendingReconcileTimers = new Map();
    reconcilingRuns = new Set();
    startupReconcileTimer;
    periodicReconcileTimer;
    constructor(ctx, access, dependencies) {
        this.ctx = ctx;
        this.access = access;
        const shared = dependencies?.discovery?.adapterRegistry;
        if (shared && dependencies?.adapterRegistry && shared !== dependencies.adapterRegistry) {
            throw new TypeError('Discovery and execution require the same adapter registry');
        }
        this.adapterRegistry = resolveAdapterRegistry({ ...dependencies, ...(shared ? { adapterRegistry: shared } : {}) });
        this.discovery = dependencies?.discovery ?? new LocalAgentDiscovery({ adapterRegistry: this.adapterRegistry });
        const storagePath = dependencies?.stateDir ? join(dependencies.stateDir, 'local-agent-runs.json') : undefined;
        this.worktreeBaseDir = dependencies?.stateDir ? join(dependencies.stateDir, 'worktrees') : undefined;
        this.tracker = dependencies?.tracker ?? new LocalAgentRunTracker({
            ...(storagePath ? { storagePath } : {}),
            onRunSettled: snapshot => {
                if (snapshot.worktree?.status === 'active') {
                    this.scheduleRunWorktreeReconcile(snapshot.runId);
                }
            },
            onRunEvicted: snapshot => {
                if (snapshot.worktree?.status === 'active') {
                    void this.reconcileEvictedWorktree(snapshot.worktree);
                }
            },
        });
        this.runner = dependencies?.runner ?? (request => this.adapterRegistry.get(request.agent).executeTurn(request));
        this.coverage = dependencies?.coverage;
        this.driver = new LocalAgentTurnDriver(this.tracker, owner => this.access.root(owner), dependencies?.policy ?? {}, text => this.ctx.logger.warn(text));
    }
    listShareableHostTools(preferredOwner) {
        if (typeof this.ctx.tools?.getAll !== 'function')
            return [];
        const owner = preferredOwner
            ?? (typeof this.ctx.agents?.list === 'function'
                ? this.ctx.agents.list().find(candidate => this.access.root(candidate))
                : undefined);
        try {
            const auditedRoot = owner ? this.coverage?.auditedRoot?.(owner) : undefined;
            return listShareableHostToolsCatalog(this.ctx, owner, auditedRoot);
        }
        catch {
            return [];
        }
    }
    agyTerminalOptions(agent, owner, localCfg, inWorktree) {
        if (agent !== 'agy')
            return {};
        return { ...(owner ? { parentAgent: owner } : {}), agyPermissionReview: localCfg.agyPermissionReview === true, agyLiveTerminalPolicy: () => {
                const routing = this.access.config();
                const current = effectiveLocalAgentsConfig(routing.localAgents);
                return { active: !this.lifetime.signal.aborted && !!owner && this.access.root(owner) && !routing.reviewed && current.agents.agy.enabled &&
                        current.agents.agy.command === localCfg.agents.agy.command,
                    allowWrite: inWorktree || effectiveLocalAgentWritePolicy(current) === 'workspace-write',
                    reviewEnabled: current.agyPermissionReview === true };
            } };
    }
    async runFreshTurn(runId, worktree, status, chosen, mode, pinned, route, request) {
        const triedAccounts = new Set();
        for (;;) {
            request.signal.throwIfAborted();
            try {
                return await this.runTurn(runId, worktree, { ...request, ...route });
            }
            catch (err) {
                if (!(err instanceof UnsupportedModelError) || err.stage !== 'account-specific model selection'
                    || request.signal.aborted || request.resumeThreadId || pinned || err.accountId !== route.accountId)
                    throw err;
                triedAccounts.add(err.accountId);
                this.discovery.invalidate();
                const model = status.models.find(m => m.id === chosen.model);
                const accounts = status.accounts?.filter(a => !triedAccounts.has(a.accountId));
                if (!model || !accounts?.length)
                    throw err;
                const next = chooseAccount({ ...status, accounts }, model, status.manifest, undefined, chosen.effort, []);
                if (!next?.accountId)
                    throw err;
                Object.assign(chosen, next);
                route.accountId = next.accountId;
                route.routeSummary = routeSummary(chosen, mode);
                this.tracker.updateMeta(runId, { ...route });
                this.tracker.upsertTranscript(runId, { id: `account-failover-${triedAccounts.size}`, kind: 'status',
                    at: Date.now(), tone: 'warning', title: `Model selection failed on ${err.accountId}. Retrying on ${next.accountId}.` });
            }
        }
    }
    async runTurn(runId, worktree, request, coldRecovery = false) {
        const approvalPolicy = request.approvalPolicy ?? (request.agyPermissionReview ? 'review' : 'auto');
        const evidence = {
            approvalPolicy, writeBoundary: worktree ? 'worktree' : request.allowWrite ? 'workspace-write' : 'read-only',
            ...(request.accountId ? { accountId: request.accountId } : {}),
            ...(request.resumeThreadId ? { threadId: request.resumeThreadId } : {}),
        };
        this.tracker.updateMeta(runId, { evidence });
        if (request.agent === 'agy' && worktree)
            await verifyManagedWorktree(worktree);
        try {
            const execution = await this.runner({ ...request, approvalPolicy, inWorktree: worktree?.status === 'active' });
            if (execution.threadId)
                evidence.threadId = execution.threadId;
            evidence.continuationMode = coldRecovery ? 'restarted_with_history'
                : execution.continuationMode ?? (request.resumeThreadId ? 'resumed_thread' : 'new_thread');
            if (execution.resumedVia)
                evidence.resumedVia = execution.resumedVia;
            return { ...execution, continuationMode: evidence.continuationMode, evidence };
        }
        finally {
            if (worktree?.status === 'active') {
                try {
                    if (request.agent === 'agy')
                        await verifyManagedWorktree(worktree);
                    const diff = await getLocalAgentWorktreeDiff(runId, worktree, { mode: 'summary' });
                    evidence.changedFiles = diff.files.slice(0, 256).map(file => file.path);
                }
                catch { /* An absent list means change inspection was unavailable. */ }
            }
            this.tracker.updateMeta(runId, { evidence });
        }
    }
    resolveCodexFastOptions(agentId, localCfg, chosenStatus, modelId, explicitFast) {
        if (agentId !== 'codex')
            return {};
        const fastMode = explicitFast !== undefined ? explicitFast : localCfg.agents.codex.fastMode;
        const catalogHasTiers = Boolean(chosenStatus?.models.some(m => Array.isArray(m.serviceTiers)));
        const matched = chosenStatus ? findModelInAgent(chosenStatus, modelId)?.entry : undefined;
        const modelSupportsFastTier = catalogHasTiers
            ? Boolean(matched?.serviceTiers?.includes('priority'))
            : undefined;
        return {
            ...(fastMode !== undefined ? { fastMode } : {}),
            ...(modelSupportsFastTier !== undefined ? { modelSupportsFastTier } : {}),
        };
    }
    async withTurnCapabilityBridge(executor, owner, localCfg, cwd, readOnlyRun, fn) {
        const policy = effectiveHostCapabilitiesConfig(localCfg.hostCapabilities);
        if (!this.adapterRegistry.get(executor).manifest.supportsMcpBridge.length || !policy.enabled || typeof this.ctx.tools?.getAll !== 'function') {
            return await fn(undefined, undefined);
        }
        let bridge;
        try {
            const auditedRoot = owner ? this.coverage?.auditedRoot?.(owner) : undefined;
            bridge = await startLocalAgentCapabilityBridge({
                ctx: this.ctx,
                ...(owner ? { agent: owner } : {}),
                cwd,
                ...(auditedRoot ? { auditedRoot } : {}),
                policy,
                readOnlyRun,
            });
        }
        catch (err) {
            this.ctx.logger?.warn?.(`Could not start per-run DSH capability bridge: ${err instanceof Error ? err.message : String(err)}`);
            return await fn(undefined, undefined);
        }
        if (bridge.listedToolsCount === 0) {
            await bridge.dispose().catch(() => { });
            return await fn(undefined, undefined);
        }
        try {
            return await fn(bridge, bridge.buildCapabilityPromptSupplement());
        }
        finally {
            await bridge.dispose().catch(() => { });
        }
    }
    launchManagedTurn(owner, runId, turn, notify, work, foreground) {
        const done = this.driver.launch(owner, runId, turn, notify, work, foreground);
        void done.then(() => this.afterTurnSettled(owner, runId, true), () => this.afterTurnSettled(owner, runId, false));
        return done;
    }
    afterTurnSettled(owner, runId, succeeded) {
        if (this.lifetime.signal.aborted || (owner && !this.access.root(owner))) {
            this.pendingSteers.delete(runId);
            return;
        }
        // 1) A pending steer request takes priority right after the interrupted turn settles.
        const steer = this.pendingSteers.get(runId);
        if (steer) {
            this.pendingSteers.delete(runId);
            const latest = this.tracker.get(runId, false);
            if (!latest || !canResumeLocalAgentRun(latest)) {
                this.tracker.upsertTranscript(runId, {
                    id: `steer-skipped-${Date.now()}`,
                    kind: 'status',
                    at: Date.now(),
                    title: 'Could not steer run because it is no longer resumable',
                    tone: 'warning',
                });
                return;
            }
            this.tracker.setQueuePaused(runId, false);
            void this.resumeRunFromUi(runId, steer.prompt, {
                ...(steer.model ? { model: steer.model } : {}),
                ...(steer.effort ? { effort: steer.effort } : {}),
            });
            return;
        }
        const latest = this.tracker.get(runId, false);
        if (!latest)
            return;
        if (!latest.queuedPrompts?.length) {
            if (latest.worktree?.status === 'active') {
                this.scheduleRunWorktreeReconcile(runId);
            }
            return;
        }
        // 2) On failure or manual stop, pause queued prompts so they never run blindly into an error.
        if (!succeeded) {
            this.tracker.setQueuePaused(runId, true);
            this.tracker.upsertTranscript(runId, {
                id: `queue-paused-${Date.now()}`,
                kind: 'status',
                at: Date.now(),
                title: `Queued follow-ups paused (${latest.queuedPrompts.length} waiting)`,
                tone: 'warning',
            });
            if (latest.worktree?.status === 'active') {
                this.scheduleRunWorktreeReconcile(runId);
            }
            return;
        }
        // 3) On clean completion, auto-drain the next queued prompt if not paused.
        if (latest.queuePaused || !canResumeLocalAgentRun(latest)) {
            if (latest.worktree?.status === 'active') {
                this.scheduleRunWorktreeReconcile(runId);
            }
            return;
        }
        const next = this.tracker.shiftQueuedPrompt(runId);
        if (!next)
            return;
        void this.resumeRunFromUi(runId, next.prompt, {
            ...(next.model ? { model: next.model } : {}),
            ...(next.effort ? { effort: next.effort } : {}),
        });
    }
    async executeResumedTurn(runId, prompt, turn, runSignal, options) {
        const existing = this.tracker.get(runId, false);
        if (!existing || !existing.agent) {
            throw new PreparationRefused(`Cannot resume local agent run "${runId}": missing agent.`);
        }
        if (options?.approvalPolicy && existing.agent !== 'agy')
            throw new PreparationRefused('approval_policy requires the AGY executor.');
        if (options?.accountId !== undefined && options.accountId !== existing.accountId)
            throw new PreparationRefused('Cannot switch account on an in-place resume; use handoff instead');
        const routing = this.access.config();
        const localCfg = effectiveLocalAgentsConfig(routing.localAgents);
        if (routing.reviewed || localCfg.agents[existing.agent]?.enabled === false) {
            throw new PreparationRefused('Current routing policy does not allow resuming this local agent');
        }
        const statuses = await this.discovery.probeAll(localCfg, { signal: runSignal });
        const chosenStatus = statuses.find(s => s.id === existing.agent);
        if (!chosenStatus || (this.adapterRegistry.get(chosenStatus.id).requiresExecutable && !chosenStatus.command)) {
            throw new PreparationRefused(`Local agent ${formatLocalAgentLabel(existing.agent, existing.agentLabel)} has no executable path.`);
        }
        const effectiveCwd = existing.worktree?.status === 'active'
            ? existing.worktree.path
            : (existing.cwd ?? process.cwd());
        const effectiveAllowWrite = existing.worktree?.status === 'active'
            ? true
            : !existing.readOnly && existing.evidence?.writeBoundary !== 'worktree';
        checkWriteBoundary(options?.constraints, existing.worktree?.status === 'active' ? 'worktree' : effectiveAllowWrite ? 'workspace-write' : 'read-only');
        let displayModel = existing.model ?? existing.cliModel ?? '';
        let displayEffort = existing.effort ?? null;
        let cliModel = existing.cliModel ?? existing.model ?? '';
        let cliEffort = existing.cliEffort ?? (existing.effort ?? undefined);
        if (options?.model || options?.effort) {
            const targetModelQuery = options.model ?? displayModel;
            const found = targetModelQuery ? findModelInAgent(chosenStatus, targetModelQuery) : undefined;
            if (options.model && !found) {
                throw new PreparationRefused(`Requested model "${options.model}" is not available on ${chosenStatus.label}.`);
            }
            if (found) {
                const nextEffort = options.effort
                    ?? found.impliedEffort
                    ?? (displayEffort && found.entry.efforts.includes(displayEffort) ? displayEffort : found.entry.defaultEffort ?? found.entry.efforts[0]);
                if (options.effort && found.entry.efforts.length > 0 && !found.entry.efforts.includes(options.effort)) {
                    throw new PreparationRefused(`Requested effort "${options.effort}" is not supported by "${found.entry.id}" on ${chosenStatus.label}.`);
                }
                const inv = resolveCliModelInvocation(found.entry, nextEffort);
                displayModel = found.entry.id;
                displayEffort = nextEffort ?? null;
                cliModel = inv.cliModel;
                cliEffort = inv.cliEffort;
            }
        }
        const cold = !existing.threadId;
        let resumeAccount = existing.accountId;
        let summary = existing.routeSummary;
        if ((cold && !cliModel) || options?.constraints || existing.accountId || chosenStatus.accounts || (existing.routeSummary && (options?.model || options?.effort))) {
            const selection = selectLocalAgentTarget(localCfg, statuses, {
                agent: existing.agent, category: existing.category, ...(displayModel ? { requestedModel: displayModel } : {}),
                ...(existing.accountId ? { accountId: existing.accountId } : {}),
                ...(displayEffort ? { requestedEffort: displayEffort } : {}),
                constraints: { ...options?.constraints, requiresResume: Boolean(existing.threadId || options?.constraints?.requiresResume) }, priority: routing.preference ?? 'balanced',
                scenario: { workload: 'repository-code', depth: 'routine', focus: 'none', image: false, minContextTokens: 0 },
            });
            if (cold && !resumeAccount)
                resumeAccount = selection.accountId;
            if (cold && !cliModel) {
                displayModel = selection.model;
                displayEffort = selection.effort ?? null;
                cliModel = selection.cliModel;
                cliEffort = selection.cliEffort;
            }
            if (selection.accountId !== resumeAccount)
                throw new PreparationRefused('Cannot change account on resume.');
            summary = selection.explanation.summary;
        }
        else if (existing.threadId && chosenStatus.manifest?.supportsNativeResume === false) {
            throw new PreparationRefused(`${chosenStatus.label} does not support native resume.`);
        }
        const route = { ...(summary ? { routeSummary: summary } : {}), ...(resumeAccount ? { accountId: resumeAccount } : {}) };
        this.tracker.updateMeta(runId, { ...route, model: displayModel, effort: displayEffort, cliModel,
            ...(cliEffort ? { cliEffort } : {}) });
        if (cold) {
            const previous = this.tracker.turnResult(runId, turn - 1);
            prompt = await coldRecoveryPrompt(this.tracker.get(runId, true), turn, previous?.error ?? previous?.response, prompt);
            this.tracker.updateMeta(runId, { continuationMode: 'restarted_with_history' });
            this.tracker.upsertTranscript(runId, { kind: 'status', id: `cold-recovery-${turn}`, at: Date.now(),
                title: 'In-place cold recovery on a fresh thread', detail: effectiveCwd });
        }
        const wrappedPrompt = effectiveAllowWrite
            ? prompt
            : `${READ_ONLY_BOUNDARY}\n\n${prompt}`;
        const boundaryLine = existing.worktree?.status === 'active'
            ? WORKTREE_BOUNDARY
            : (effectiveAllowWrite ? undefined : READ_ONLY_BOUNDARY);
        const policyChanged = Boolean(existing.readOnly) === effectiveAllowWrite;
        const priorCommitted = turn > 1 ? this.tracker.turnResult(runId, turn - 1)?.response : undefined;
        const priorDetail = !priorCommitted ? this.tracker.get(runId, true) : undefined;
        const priorAnswer = priorCommitted ?? priorDetail?.response ?? priorDetail?.responsePreview;
        const fallbackHistoryContext = priorAnswer
            ? `[Previous Session Context]\nTask: ${existing.description}\nPrior assistant report:\n${truncateRunText(priorAnswer, 8_000)}`
            : undefined;
        const owner = existing.sessionId ? this.ctx.agents?.get?.(SessionId(existing.sessionId)) : undefined;
        const fastOpts = this.resolveCodexFastOptions(existing.agent, localCfg, chosenStatus, displayModel, options?.fast);
        const label = `${formatLocalAgentLabel(existing.agent, existing.agentLabel)} · ${displayModel}${displayEffort ? ` (${displayEffort})` : ''} (turn ${turn}) running…`;
        this.tracker.setPhase(runId, 'running', label, false);
        this.driver.noteActivity(runId, { kind: 'phase', summary: label });
        runSignal.throwIfAborted();
        const execution = await this.withTurnCapabilityBridge(existing.agent, owner, localCfg, effectiveCwd, !effectiveAllowWrite, async (bridge, supplement) => {
            if (options?.constraints?.requiresMcpBridge && !bridge)
                throw new PreparationRefused('Required MCP bridge is unavailable.');
            const sysParts = [boundaryLine, supplement].filter((s) => Boolean(s));
            const policyUpdateNotice = policyChanged ? (boundaryLine ?? 'Execution policy updated to workspace-write.') : undefined;
            const approvalPolicy = options?.approvalPolicy ?? existing.evidence?.approvalPolicy;
            return await this.runTurn(runId, existing.worktree?.status === 'active' ? existing.worktree : undefined, {
                ...(approvalPolicy ? { approvalPolicy } : {}),
                agent: existing.agent,
                ...(options?.constraints?.requiresStrictReadOnly ? { requiresStrictReadOnly: true } : {}),
                ...route,
                ...this.agyTerminalOptions(existing.agent, owner, localCfg, existing.worktree?.status === 'active'),
                command: chosenStatus.command ?? '',
                cliModel,
                ...(cliEffort ? { cliEffort } : {}),
                prompt: wrappedPrompt,
                ...(sysParts.length > 0 ? { systemInstructions: sysParts.join('\n\n') } : {}),
                ...(policyUpdateNotice ? { policyUpdateNotice } : {}),
                ...(fallbackHistoryContext ? { fallbackHistoryContext } : {}),
                cwd: effectiveCwd,
                allowWrite: effectiveAllowWrite,
                timeoutMs: localCfg.timeoutSeconds * 1000,
                signal: runSignal,
                ...(existing.threadId ? { resumeThreadId: existing.threadId } : {}),
                turnIndex: turn,
                ...fastOpts,
                ...(bridge ? { capabilityBridge: bridge } : {}),
                onLiveControl: ctrl => {
                    if (ctrl)
                        this.liveControls.set(runId, ctrl);
                    else
                        this.liveControls.delete(runId);
                },
                onEvent: event => {
                    this.driver.noteActivity(runId, {
                        kind: event.kind,
                        summary: event.summary,
                        ...(event.transcript?.kind === 'tool' ? { toolStatus: event.transcript.status } : {}),
                    });
                    if (event.threadId || event.usage) {
                        this.tracker.updateMeta(runId, {
                            ...(event.threadId ? { threadId: event.threadId } : {}),
                            ...(event.usage ? { usage: event.usage } : {}),
                        });
                    }
                    if (event.transcript) {
                        this.tracker.upsertTranscript(runId, event.transcript);
                    }
                    this.tracker.appendEvent(runId, event.kind, event.summary, event.detail);
                },
            }, cold);
        });
        if (execution.continuationMode || execution.fastApplied !== undefined || execution.threadId) {
            this.tracker.updateMeta(runId, {
                ...(execution.threadId ? { threadId: execution.threadId } : {}),
                ...(execution.continuationMode ? { continuationMode: execution.continuationMode } : {}),
                ...(execution.fastApplied !== undefined ? { fastApplied: execution.fastApplied } : {}),
            });
        }
        const latest = this.tracker.get(runId, false);
        return {
            status: 'completed', runId, resumed: true, turn,
            continuationMode: execution.continuationMode ?? 'resumed_thread',
            ...(execution.fastApplied !== undefined ? { fastApplied: execution.fastApplied } : {}),
            agent: existing.agent,
            ...route,
            agentLabel: formatLocalAgentLabel(existing.agent, existing.agentLabel),
            model: displayModel,
            effort: displayEffort,
            cliModel,
            category: existing.category,
            readOnly: !effectiveAllowWrite,
            ...(latest?.worktree ? { worktree: latest.worktree } : {}),
            durationMs: execution.durationMs,
            ...(execution.threadId ? { threadId: execution.threadId } : {}),
            ...(execution.usage ? { usage: execution.usage } : {}),
            evidence: execution.evidence,
            response: execution.response,
        };
    }
    /** Resume an existing run asynchronously (used by the interactive right-sidebar UI composer). */
    async resumeRunFromUi(runId, prompt, options) {
        const existing = this.tracker.get(runId, false);
        if (!existing)
            return { ok: false, status: 404, error: 'Run not found' };
        if (options?.accountId !== undefined && options.accountId !== existing.accountId)
            return { ok: false, status: 409, error: 'Cannot switch account on an in-place resume; use handoff instead' };
        if (isLocalAgentRunLive(existing.phase)) {
            return { ok: false, status: 409, error: 'Run is currently active' };
        }
        const blocker = resumeBlocker(existing);
        if (blocker) {
            return { ok: false, status: 400, error: blocker };
        }
        const owner = existing.sessionId ? this.ctx.agents?.get?.(SessionId(existing.sessionId)) : undefined;
        if (owner ? !this.access.root(owner) : existing.sessionId || (existing.agent && this.adapterRegistry.get(existing.agent).requiresParent))
            return { ok: false, status: 409, error: 'Open the owning session before resuming this run' };
        try {
            this.driver.checkAdmission(owner, runId);
        }
        catch (err) {
            return { ok: false, status: 409, error: String(err) };
        }
        const prepared = this.tracker.prepareResume(runId, prompt);
        if (!prepared) {
            return { ok: false, status: 409, error: 'Run could not enter resumed state' };
        }
        void this.launchManagedTurn(owner, runId, prepared.turn, false, signal => this.executeResumedTurn(runId, prompt, prepared.turn, signal, options));
        return { ok: true, runId, turn: prepared.turn };
    }
    async queueActionFromUi(runId, req) {
        const existing = this.tracker.get(runId, false);
        if (!existing)
            return { ok: false, status: 404, error: 'Run not found' };
        if (req.action === 'remove') {
            if (!req.itemId)
                return { ok: false, status: 400, error: 'Missing queued item ID' };
            const removed = this.tracker.removeQueuedPrompt(runId, req.itemId);
            if (!removed)
                return { ok: false, status: 404, error: 'Queued prompt not found' };
            const latest = this.tracker.get(runId, false);
            return { ok: true, runId, queued: latest?.queuedPrompts?.length ?? 0 };
        }
        if (req.action === 'clear') {
            this.tracker.clearQueuedPrompts(runId);
            return { ok: true, runId, queued: 0 };
        }
        if (req.action === 'resume-queue') {
            this.tracker.setQueuePaused(runId, false);
            if (isLocalAgentRunLive(existing.phase)) {
                return { ok: true, runId, queued: existing.queuedPrompts?.length ?? 0 };
            }
            const next = this.tracker.shiftQueuedPrompt(runId);
            if (!next)
                return { ok: true, runId, queued: 0 };
            const started = await this.resumeRunFromUi(runId, next.prompt, {
                ...(next.model ? { model: next.model } : {}),
                ...(next.effort ? { effort: next.effort } : {}),
            });
            if (!started.ok) {
                // Put the prompt back at the queue if launch failed.
                this.tracker.enqueuePrompt(runId, {
                    prompt: next.prompt,
                    ...(next.model ? { model: next.model } : {}),
                    ...(next.effort ? { effort: next.effort } : {}),
                });
                this.tracker.setQueuePaused(runId, true);
                return started;
            }
            return { ok: true, runId, turn: started.turn };
        }
        const promptText = req.prompt?.trim() ?? '';
        if (!promptText)
            return { ok: false, status: 400, error: 'Prompt is required' };
        const modelOpt = req.model ? { model: req.model } : {};
        const effortOpt = req.effort ? { effort: req.effort } : {};
        if (req.action === 'enqueue') {
            if (!isLocalAgentRunLive(existing.phase) && !existing.queuePaused && canResumeLocalAgentRun(existing)) {
                const started = await this.resumeRunFromUi(runId, promptText, { ...modelOpt, ...effortOpt });
                if (!started.ok)
                    return started;
                return { ok: true, runId, turn: started.turn };
            }
            const added = this.tracker.enqueuePrompt(runId, { prompt: promptText, ...modelOpt, ...effortOpt });
            if (!added)
                return { ok: false, status: 409, error: 'Follow-up queue is full' };
            const latest = this.tracker.get(runId, false);
            return { ok: true, runId, queued: latest?.queuedPrompts?.length ?? 0 };
        }
        // action === 'steer'
        if (req.itemId) {
            this.tracker.removeQueuedPrompt(runId, req.itemId);
        }
        if (!isLocalAgentRunLive(existing.phase)) {
            const started = await this.resumeRunFromUi(runId, promptText, { ...modelOpt, ...effortOpt });
            if (!started.ok)
                return started;
            return { ok: true, runId, steered: true, turn: started.turn };
        }
        const observedTurn = existing.turns;
        if (!req.model && !req.effort) {
            const liveControl = this.liveControls.get(runId);
            if (liveControl && await liveControl.steer(promptText)) {
                const now = Date.now();
                this.tracker.upsertTranscript(runId, {
                    id: `steer-${now}`,
                    kind: 'user',
                    at: now,
                    text: promptText,
                    ...(observedTurn ? { turn: observedTurn } : {}),
                });
                this.tracker.appendEvent(runId, 'phase', 'Steered active session in-place', truncateRunText(promptText, 140));
                return { ok: true, runId, steered: true, ...(observedTurn ? { turn: observedTurn } : {}) };
            }
            const afterSteer = this.tracker.get(runId, false);
            if (!afterSteer)
                return { ok: false, status: 404, error: 'Run not found' };
            if (!isLocalAgentRunLive(afterSteer.phase)) {
                const started = await this.resumeRunFromUi(runId, promptText, { ...modelOpt, ...effortOpt });
                if (!started.ok)
                    return started;
                return { ok: true, runId, steered: true, turn: started.turn };
            }
        }
        this.pendingSteers.set(runId, { prompt: promptText, ...modelOpt, ...effortOpt });
        this.tracker.cancel(runId, 'Steered by user', observedTurn);
        return { ok: true, runId, steered: true };
    }
    async handoffRunFromUi(sourceRunId, req) {
        const source = this.tracker.get(sourceRunId, true);
        if (!source)
            return { ok: false, status: 404, error: 'Source run not found' };
        if (isLocalAgentRunLive(source.phase)) {
            return { ok: false, status: 409, error: 'Wait for the current run to finish or stop it before handing off' };
        }
        const owner = source.sessionId ? this.ctx.agents?.get?.(SessionId(source.sessionId)) : undefined;
        if (owner ? !this.access.root(owner) : !!source.sessionId || (this.adapterRegistry.ids().includes(req.targetAgent) && this.adapterRegistry.get(req.targetAgent).requiresParent)) {
            return { ok: false, status: 409, error: 'Open the owning session before handing off this run' };
        }
        const routing = this.access.config();
        if (routing.reviewed) {
            return { ok: false, status: 409, error: 'Local agent handoff is unavailable while strict reviewed routing is active' };
        }
        const localCfg = effectiveLocalAgentsConfig(routing.localAgents);
        if (req.approvalPolicy && req.approvalPolicy !== 'auto' && req.targetAgent !== 'agy')
            return { ok: false, status: 400, error: 'This approval policy requires AGY.' };
        if (localCfg.agents[req.targetAgent]?.enabled === false) {
            return { ok: false, status: 409, error: `${formatLocalAgentLabel(req.targetAgent)} is disabled in settings` };
        }
        try {
            this.driver.checkAdmission(owner);
        }
        catch (err) {
            return { ok: false, status: 409, error: String(err) };
        }
        const statuses = await this.discovery.probeAll(localCfg, { signal: this.lifetime.signal });
        const targetStatus = statuses.find(s => s.id === req.targetAgent);
        if (!targetStatus?.available || (this.adapterRegistry.get(targetStatus.id).requiresExecutable && !targetStatus.command) || targetStatus.models.length === 0) {
            return { ok: false, status: 409, error: targetStatus?.error || `${formatLocalAgentLabel(req.targetAgent)} is currently unavailable` };
        }
        let selection;
        try {
            selection = selectLocalAgentTarget(localCfg, statuses, {
                agent: req.targetAgent, category: source.category,
                ...(req.accountId !== undefined ? { accountId: req.accountId } : {}),
                scenario: { workload: 'repository-code', depth: 'routine', focus: 'none', image: false, minContextTokens: 0 },
                priority: routing.preference ?? 'balanced',
                ...(req.model ? { requestedModel: req.model } : {}), ...(req.effort ? { requestedEffort: req.effort } : {}),
            });
        }
        catch (error) {
            return { ok: false, status: 400, error: error instanceof Error ? error.message : String(error) };
        }
        const { model: chosenModel, effort: chosenEffort, cliModel, cliEffort, selectionMode } = selection;
        const route = { routeSummary: selection.explanation.summary, ...(selection.accountId ? { accountId: selection.accountId } : {}) };
        const canTransferWorktree = Boolean(req.shareWorktree && source.worktree?.status === 'active');
        const transferredWorktree = canTransferWorktree && source.worktree
            ? { ...source.worktree, status: 'active' }
            : undefined;
        const effectiveCwd = transferredWorktree?.path ?? source.worktree?.repoRoot ?? source.cwd ?? process.cwd();
        const effectiveAllowWrite = !!transferredWorktree || (!source.worktree && !source.readOnly);
        const handoffPrompt = buildHandoffPrompt({
            sourceAgentLabel: source.agentLabel ?? (source.agent ? formatLocalAgentLabel(source.agent) : 'Local Agent'),
            ...(source.model ? { sourceModel: source.model } : {}),
            category: source.category,
            description: source.description,
            ...(source.response ?? source.responsePreview ? { sourceResponse: source.response ?? source.responsePreview } : {}),
            ...(transferredWorktree ? { worktreeBranch: transferredWorktree.branch } : {}),
            ...(req.prompt ? { extraInstructions: req.prompt } : {}),
        });
        const newRunId = this.tracker.start({
            ...(owner ? { sessionId: String(owner.id) } : {}),
            background: true,
            category: source.category,
            description: `[Handoff] ${source.description}`,
            prompt: handoffPrompt,
            readOnly: !effectiveAllowWrite,
            cwd: effectiveCwd,
            ...(transferredWorktree ? { worktree: transferredWorktree } : {}),
            handoffFromRunId: sourceRunId,
            agent: req.targetAgent,
            ...route,
            agentLabel: targetStatus.label,
            model: chosenModel,
            effort: chosenEffort ?? null,
            cliModel,
            ...(cliEffort ? { cliEffort } : {}),
        });
        if (canTransferWorktree && source.worktree) {
            this.tracker.updateWorktree(sourceRunId, {
                ...source.worktree,
                status: 'handed_off',
                handedOffToRunId: newRunId,
            });
            this.tracker.upsertTranscript(sourceRunId, {
                id: `worktree-handed-off-${Date.now()}`,
                kind: 'status',
                at: Date.now(),
                title: `Handed off worktree (${source.worktree.branch}) to ${formatLocalAgentLabel(req.targetAgent)}`,
                detail: `run: ${newRunId}`,
                tone: 'info',
            });
        }
        const boundaryLine = transferredWorktree
            ? WORKTREE_BOUNDARY
            : (effectiveAllowWrite ? undefined : READ_ONLY_BOUNDARY);
        const fullPrompt = boundaryLine ? `${boundaryLine}\n\n${handoffPrompt}` : handoffPrompt;
        const fastOpts = this.resolveCodexFastOptions(req.targetAgent, localCfg, targetStatus, chosenModel);
        const targetCommand = targetStatus.command ?? '';
        void this.launchManagedTurn(owner, newRunId, 1, false, async (runSignal) => {
            this.tracker.updateMeta(newRunId, { selectionMode });
            this.tracker.setPhase(newRunId, 'running', `${formatLocalAgentLabel(req.targetAgent)} · ${chosenModel}${chosenEffort ? ` (${chosenEffort})` : ''} running…`);
            runSignal.throwIfAborted();
            const execution = await this.withTurnCapabilityBridge(req.targetAgent, owner, localCfg, effectiveCwd, !effectiveAllowWrite, async (bridge, supplement) => {
                const sysParts = [boundaryLine, supplement].filter((s) => Boolean(s));
                return await this.runFreshTurn(newRunId, transferredWorktree, targetStatus, selection.explanation.chosen, selectionMode, req.accountId !== undefined, route, {
                    agent: req.targetAgent,
                    ...(req.approvalPolicy ? { approvalPolicy: req.approvalPolicy } : {}),
                    ...route,
                    command: targetCommand,
                    ...this.agyTerminalOptions(req.targetAgent, owner, localCfg, !!transferredWorktree),
                    cliModel,
                    ...(cliEffort ? { cliEffort } : {}),
                    prompt: fullPrompt,
                    ...(sysParts.length > 0 ? { systemInstructions: sysParts.join('\n\n') } : {}),
                    cwd: effectiveCwd,
                    allowWrite: effectiveAllowWrite,
                    timeoutMs: localCfg.timeoutSeconds * 1000,
                    signal: runSignal,
                    turnIndex: 1,
                    ...fastOpts,
                    ...(bridge ? { capabilityBridge: bridge } : {}),
                    onLiveControl: ctrl => {
                        if (ctrl)
                            this.liveControls.set(newRunId, ctrl);
                        else
                            this.liveControls.delete(newRunId);
                    },
                    onEvent: event => {
                        this.driver.noteActivity(newRunId, {
                            kind: event.kind,
                            summary: event.summary,
                            ...(event.transcript?.kind === 'tool' ? { toolStatus: event.transcript.status } : {}),
                        });
                        if (event.threadId || event.usage) {
                            this.tracker.updateMeta(newRunId, {
                                ...(event.threadId ? { threadId: event.threadId } : {}),
                                ...(event.usage ? { usage: event.usage } : {}),
                            });
                        }
                        if (event.transcript) {
                            this.tracker.upsertTranscript(newRunId, event.transcript);
                        }
                        this.tracker.appendEvent(newRunId, event.kind, event.summary, event.detail);
                    },
                });
            });
            if (execution.continuationMode || execution.fastApplied !== undefined) {
                this.tracker.updateMeta(newRunId, {
                    ...(execution.continuationMode ? { continuationMode: execution.continuationMode } : {}),
                    ...(execution.fastApplied !== undefined ? { fastApplied: execution.fastApplied } : {}),
                });
            }
            return {
                turn: 1,
                status: 'completed',
                runId: newRunId,
                continuationMode: execution.continuationMode ?? 'new_thread',
                ...(execution.fastApplied !== undefined ? { fastApplied: execution.fastApplied } : {}),
                agent: req.targetAgent,
                ...route,
                agentLabel: targetStatus.label,
                model: chosenModel,
                effort: chosenEffort ?? null,
                cliModel,
                selectionMode,
                category: source.category,
                readOnly: !effectiveAllowWrite,
                ...(transferredWorktree ? { worktree: transferredWorktree } : {}),
                durationMs: execution.durationMs,
                ...(execution.threadId ? { threadId: execution.threadId } : {}),
                ...(execution.usage ? { usage: execution.usage } : {}),
                evidence: execution.evidence,
                response: execution.response,
            };
        });
        return { ok: true, runId: newRunId, turn: 1 };
    }
    prepareRoute(args, fromWorkbench) {
        const routing = this.access.config();
        if (routing.reviewed)
            throw new PreparationRefused('Local agent delegation is unavailable while strict reviewed routing is active.');
        const registry = resolveActiveRegistry(routing);
        const cat = registry.byId.get(args.category ?? (registry.byId.has('deep') ? 'deep' : registry.entries[0]?.id ?? ''));
        if (!cat)
            throw new PreparationRefused('Inactive or unknown category: ' + (args.category ?? 'deep'));
        const localCfg = effectiveLocalAgentsConfig(routing.localAgents);
        const requestedApproval = args.approvalPolicy;
        const agyOnly = requestedApproval && requestedApproval !== 'auto';
        if (agyOnly && args.agent && args.agent !== 'agy')
            throw new PreparationRefused('This approval policy requires AGY.');
        const requestedAgent = args.agent ?? (agyOnly ? 'agy' : undefined);
        if (requestedAgent !== undefined && !this.adapterRegistry.ids().includes(requestedAgent))
            throw new PreparationRefused('Unknown adapter: ' + requestedAgent);
        const requestedModel = args.model?.trim();
        const requestedEffort = args.effort?.trim();
        const accountId = args.accountId;
        const approvalPolicy = requestedApproval ?? (localCfg.agyPermissionReview ? 'review' : 'auto');
        const policy = effectiveLocalAgentWritePolicy(localCfg);
        if (args.writeMode && args.worktree !== undefined && args.worktree !== (args.writeMode === 'worktree'))
            throw new PreparationRefused('Conflicting worktree and writeMode constraints.');
        const requestedWorktree = shouldAutoWorktree(policy, cat.id, args.writeMode ? args.writeMode === 'worktree' : args.worktree);
        const autoWorktree = requestedWorktree && !args.writeMode && args.worktree !== true;
        const initialAllowWrite = requestedWorktree || (policy === 'workspace-write' && args.writeMode !== 'read-only');
        const writeBoundary = requestedWorktree ? 'worktree' : initialAllowWrite ? 'workspace-write' : 'read-only';
        const constraints = { ...args.constraints,
            ...(args.writeMode ? { writeMode: args.writeMode } : {}),
            ...(args.requiresStrictReadOnly ? { requiresStrictReadOnly: true } : {}),
            ...(args.requiresResume ? { requiresResume: true } : {}),
            ...(args.requiresImage ? { requiresImage: true } : {}),
            ...(args.requiresMcpBridge ? { requiresMcpBridge: true } : {}),
        };
        checkWriteBoundary(constraints, writeBoundary);
        if (constraints.requiresMcpBridge && !effectiveHostCapabilitiesConfig(localCfg.hostCapabilities).enabled)
            throw new PreparationRefused('Required MCP bridge is disabled in settings.');
        const scenario = scenarioSchema.parse({ workload: args.workload ?? 'repository-code', depth: args.depth ?? 'routine', focus: args.focus ?? 'none' });
        const priority = routing.preference ?? 'balanced';
        const fingerprint = routingConfigFingerprint(routing);
        const assertPolicy = () => {
            if (routingConfigFingerprint(this.access.config()) !== fingerprint) {
                throw new PreparationRefused('Local policy changed during preflight; no CLI task started. Do not change channels.');
            }
        };
        const prepare = async (runSignal) => {
            const statuses = await this.discovery.probeAll(localCfg, { signal: runSignal, forceRefresh: args.refresh === true,
                ...(localCfg.priority === 'local-first' ? { dispatch: requestedAgent ?? 'auto' } : {}) });
            runSignal.throwIfAborted();
            assertPolicy();
            if (localCfg.priority === 'local-first') {
                const eligible = statuses.filter(s => s.enabled && (!requestedAgent || s.id === requestedAgent));
                if (!eligible.some(s => s.available && s.models.length)) {
                    const known = eligible.every(s => !!s.unavailableReason);
                    const details = eligible.map(s => `${s.id}: ${s.unavailableReason ?? 'probe inconclusive'}`).join('; ') || 'disabled in settings';
                    const canFallback = known && !requestedAgent && !requestedModel && !requestedEffort && accountId === undefined;
                    throw new PreparationRefused(`No CLI task started. ${known ? 'Local unavailable' : 'Local readiness unconfirmed'} (${details}). ${canFallback ? 'Report the reason before using the configured DSH fallback.' : 'Do not switch channels.'}`);
                }
            }
            const selection = selectLocalAgentTarget(localCfg, statuses, {
                constraints: fromWorkbench && requestedWorktree ? { ...constraints, writeMode: 'worktree' } : constraints,
                ...(accountId !== undefined ? { accountId } : {}),
                ...(requestedAgent ? { agent: requestedAgent } : {}),
                category: cat.id,
                scenario,
                priority,
                ...(requestedModel ? { requestedModel } : {}),
                ...(requestedEffort ? { requestedEffort } : {}),
            });
            return { statuses, selection };
        };
        return { routing, cat, localCfg, approvalPolicy, requestedWorktree, initialAllowWrite, autoWorktree,
            requestedAgent, requestedModel, requestedEffort, accountId, scenario, priority, constraints, prepare, assertPolicy, writeBoundary };
    }
    async previewRoute(args) {
        try {
            const route = this.prepareRoute(args, true);
            const { selection } = await route.prepare(this.lifetime.signal);
            const { candidates, candidateMap, quotaAvoidedAgents, ...target } = selection;
            const result = { ...target, agentLabel: selection.explanation.chosen.label,
                writeBoundary: route.writeBoundary, approvalPolicy: selection.agent === 'agy' ? route.approvalPolicy : 'auto' };
            return { ok: true, selection: result };
        }
        catch (error) {
            if (error instanceof PreparationRefused)
                return { ok: false, refused: true, error: error.message };
            throw error;
        }
    }
    async startRunFromUi(req) {
        const roots = this.ctx.agents?.list?.().filter(agent => this.access.root(agent)) ?? [];
        const caller = roots.find(agent => String(agent.id) === req.sessionId) ?? roots[0];
        try {
            const receipt = await this.startPreparedTurn(req, caller, undefined, true, this.lifetime.signal);
            return { ok: true, runId: String(receipt.runId), turn: 1 };
        }
        catch (err) {
            return { ok: false, status: err instanceof PreparationRefused ? 409 : 400,
                error: err instanceof Error ? err.message : String(err) };
        }
    }
    async startPreparedTurn(args, caller, callId, runInBackground, signal) {
        const { cat, routing, localCfg, requestedWorktree, initialAllowWrite, autoWorktree, requestedAgent, requestedModel, requestedEffort, accountId, approvalPolicy, scenario, priority, constraints, prepare, assertPolicy } = this.prepareRoute(args, !callId);
        const prompt = args.prompt;
        const description = args.description ?? prompt.trim().slice(0, 200);
        validateDelegateArgs({ category: cat.id, prompt, description });
        const explicitFast = args.fast;
        const baseCwd = resolveWorkingDirectory(this.ctx, caller, args.cwd);
        const prepared = callId ? undefined : await prepare(signal);
        if (!caller && prepared) {
            const { selection } = prepared;
            const parentRequired = this.adapterRegistry.get(selection.agent).requiresParent;
            const reviewersMayChooseChild = routing.smart?.reviewer &&
                [...selection.candidateMap?.values() ?? []].some(ref => this.adapterRegistry.get(ref.agent).requiresParent);
            if (parentRequired && !this.ctx.agents?.create)
                throw new PreparationRefused('Open a local root session for AGY delegation.');
            if ((parentRequired || reviewersMayChooseChild) && this.ctx.agents?.create) {
                const handle = await this.ctx.agents.create({ sessionId: SessionId(randomUUID()), meta: { cwd: resolve(baseCwd) }, signal });
                this.uiRootHandles.add(handle);
                caller = handle.agent;
            }
        }
        const categoryPrompt = buildCategoryPrompt(cat, prompt);
        this.driver.checkAdmission(caller);
        const runId = this.tracker.start({
            ...(caller ? { sessionId: String(caller.id) } : {}),
            ...(callId ? { callId } : {}),
            background: runInBackground,
            category: cat.id,
            description,
            prompt,
            readOnly: requestedWorktree || !initialAllowWrite,
            cwd: baseCwd,
            ...(requestedAgent ? { agent: requestedAgent, agentLabel: formatLocalAgentLabel(requestedAgent) } : {}),
            ...(requestedModel ? { model: requestedModel } : {}),
            ...(requestedEffort ? { effort: requestedEffort } : {}),
        });
        this.tracker.updateMeta(runId, { evidence: { approvalPolicy,
                writeBoundary: requestedWorktree ? 'worktree' : initialAllowWrite ? 'workspace-write' : 'read-only',
                ...(accountId ? { accountId } : {}) } });
        // Both modes use the same runner and tracker; neither registers a native job.
        const executePipeline = async (runSignal) => {
            // 1) Zero-side-effect preflight: probe & select target BEFORE creating any Git worktree branch.
            runSignal.throwIfAborted();
            const { statuses, selection } = prepared ?? await prepare(runSignal);
            assertPolicy();
            if (selection.quotaAvoidedAgents?.length) {
                this.tracker.upsertTranscript(runId, {
                    id: 'quota-avoided',
                    kind: 'status',
                    at: Date.now(),
                    title: `Auto-routing avoided tight/exhausted quota (${selection.quotaAvoidedAgents.map(a => formatLocalAgentLabel(a)).join(', ')})`,
                    tone: 'info',
                });
            }
            let chosen = selection.explanation.chosen;
            let finalAgent = selection.agent;
            let finalModel = selection.model;
            let finalEffort = selection.effort;
            let finalCliModel = selection.cliModel;
            let finalCliEffort = selection.cliEffort;
            let reviewInfo = { status: 'not-configured' };
            this.tracker.updateMeta(runId, {
                agent: finalAgent,
                ...(chosen.accountId ? { accountId: chosen.accountId } : {}),
                agentLabel: chosen.label,
                model: finalModel,
                effort: finalEffort ?? null,
                cliModel: finalCliModel,
                ...(finalCliEffort ? { cliEffort: finalCliEffort } : {}),
                selectionMode: selection.selectionMode,
            });
            const reviewer = routing.smart?.reviewer;
            if (reviewer && selection.candidates && selection.candidates.length === 1) {
                reviewInfo = {
                    status: 'single-candidate',
                    reviewer: `${reviewer.provider}/${reviewer.model}`,
                    candidates: 1,
                };
            }
            else if (reviewer && selection.candidates && selection.candidates.length > 1 && selection.candidateMap) {
                const categoryForRank = isBuiltinId(cat.id) ? cat.id : 'custom';
                const reviewLabel = `Reviewing ${selection.candidates.length} candidates with ${reviewer.provider}/${reviewer.model}…`;
                this.tracker.setPhase(runId, 'reviewing', reviewLabel);
                try {
                    const outcome = await reviewShortlist(this.ctx, reviewer, selection.candidates, categoryForRank, scenario, priority, runSignal);
                    const chosenRef = selection.candidateMap.get(tupleKey(outcome.candidate.card));
                    if (chosenRef) {
                        const inv = resolveCliModelInvocation(chosenRef.entry, chosenRef.effort);
                        chosen = chosenRef.chosen;
                        finalAgent = chosenRef.agent;
                        finalModel = chosenRef.entry.id;
                        finalEffort = chosenRef.effort;
                        finalCliModel = inv.cliModel;
                        finalCliEffort = inv.cliEffort;
                    }
                    reviewInfo = {
                        status: 'reviewed',
                        reviewer: `${reviewer.provider}/${reviewer.model}`,
                        decision: outcome.verdict,
                        candidates: selection.candidates.length,
                    };
                    const verdict = typeof outcome.verdict?.decision === 'string' ? outcome.verdict.decision : 'approved';
                    const verdictLine = `Review ${verdict}: ${chosen.label} · ${finalModel}${finalEffort ? ` (${finalEffort})` : ''}`;
                    this.tracker.upsertTranscript(runId, {
                        id: 'phase-reviewing',
                        kind: 'status',
                        at: Date.now(),
                        title: verdictLine,
                        detail: `reviewer: ${reviewer.provider}/${reviewer.model}`,
                        tone: 'success',
                    });
                }
                catch (error) {
                    if (runSignal.aborted)
                        throw error;
                    const reason = error instanceof Error ? error.message.slice(0, 160) : 'reviewer_unavailable';
                    reviewInfo = {
                        status: 'fallback',
                        reviewer: `${reviewer.provider}/${reviewer.model}`,
                        reason,
                        candidates: selection.candidates.length,
                    };
                    this.tracker.upsertTranscript(runId, {
                        id: 'phase-reviewing',
                        kind: 'status',
                        at: Date.now(),
                        title: `Review fallback (${chosen.label} · ${finalModel})`,
                        detail: reason,
                        tone: 'warning',
                    });
                }
            }
            const route = { routeSummary: routeSummary(chosen, selection.selectionMode),
                ...(chosen.accountId ? { accountId: chosen.accountId } : {}) };
            this.tracker.updateMeta(runId, {
                agent: finalAgent,
                ...route,
                agentLabel: chosen.label,
                model: finalModel,
                effort: finalEffort ?? null,
                cliModel: finalCliModel,
                ...(finalCliEffort ? { cliEffort: finalCliEffort } : {}),
                selectionMode: selection.selectionMode,
                review: reviewInfo,
            });
            const chosenStatus = statuses.find(s => s.id === finalAgent);
            if (!chosenStatus || (this.adapterRegistry.get(chosenStatus.id).requiresExecutable && !chosenStatus.command)) {
                throw new PreparationRefused(`Resolved local agent ${chosen.label} has no executable path.`);
            }
            if (this.adapterRegistry.get(finalAgent).requiresParent && !caller)
                throw new PreparationRefused('Open a local root session for this delegation.');
            if (finalAgent === 'agy' && requestedWorktree && chosenStatus.manifest?.supportsWorktreeConfinement === false)
                throw new PreparationRefused('AGY requires a confined account for worktree delegation.');
            if (finalAgent === 'agy' && caller && initialAllowWrite &&
                this.ctx.get('sandboxPolicy')?.resolve({ session: caller.session }).mode === 'read-only')
                throw new PreparationRefused('Delegated workspace is outside the parent write policy');
            assertPolicy();
            runSignal.throwIfAborted();
            // 2) Create isolated Git worktree ONLY after preflight succeeds.
            let effectiveCwd = baseCwd;
            let useWorktree = requestedWorktree;
            let effectiveAllowWrite = initialAllowWrite;
            let worktreeInfo;
            if (useWorktree) {
                const wtLabel = 'Creating isolated Git worktree…';
                this.tracker.setPhase(runId, 'selecting', wtLabel, false);
                try {
                    worktreeInfo = await createLocalAgentWorktree(baseCwd, runId, {
                        ...(this.worktreeBaseDir ? { worktreeBaseDir: this.worktreeBaseDir } : {}),
                        ...(localCfg.worktreeSharedDirs ? { sharedDirs: localCfg.worktreeSharedDirs } : {}),
                        ...(localCfg.worktreeSetupCommand ? { setupCommand: localCfg.worktreeSetupCommand } : {}),
                    });
                    effectiveCwd = worktreeInfo.path;
                    this.tracker.updateMeta(runId, { cwd: effectiveCwd, worktree: worktreeInfo, readOnly: false });
                    const setupParts = [];
                    const synced = worktreeInfo.syncedDirtyFiles ?? 0;
                    if (synced > 0)
                        setupParts.push(`synced ${synced} uncommitted file${synced === 1 ? '' : 's'}`);
                    if (worktreeInfo.setup?.linked.length)
                        setupParts.push(`linked: ${worktreeInfo.setup.linked.join(', ')}`);
                    if (worktreeInfo.setup?.copied.length)
                        setupParts.push(`copied: ${worktreeInfo.setup.copied.join(', ')}`);
                    if (worktreeInfo.setup?.setupRan)
                        setupParts.push('setup ran');
                    const detailText = setupParts.length > 0 ? `${worktreeInfo.path} (${setupParts.join(' · ')})` : worktreeInfo.path;
                    this.tracker.upsertTranscript(runId, {
                        id: 'worktree-created',
                        kind: 'status',
                        at: Date.now(),
                        title: `Isolated Git worktree ready (${worktreeInfo.branch})`,
                        detail: detailText,
                        tone: 'info',
                    });
                    if (worktreeInfo.setup?.warnings?.length) {
                        this.tracker.upsertTranscript(runId, {
                            id: 'worktree-setup-warning',
                            kind: 'status',
                            at: Date.now(),
                            title: 'Worktree environment setup warnings',
                            detail: worktreeInfo.setup.warnings.join(' | '),
                            tone: 'warning',
                        });
                    }
                }
                catch (err) {
                    const reason = err instanceof Error ? err.message : String(err);
                    if (autoWorktree && constraints.writeMode !== 'worktree' && /requires a Git repository/i.test(reason)) {
                        useWorktree = false;
                        effectiveAllowWrite = false;
                        this.tracker.updateMeta(runId, { readOnly: true });
                        this.tracker.upsertTranscript(runId, {
                            id: 'worktree-fallback',
                            kind: 'status',
                            at: Date.now(),
                            title: 'Not a Git repository — running read-only instead of auto-worktree',
                            detail: baseCwd,
                            tone: 'warning',
                        });
                    }
                    else {
                        throw err;
                    }
                }
            }
            const boundaryLine = useWorktree
                ? WORKTREE_BOUNDARY
                : (effectiveAllowWrite ? undefined : READ_ONLY_BOUNDARY);
            const fullPrompt = boundaryLine ? `${boundaryLine}\n\n${categoryPrompt}` : categoryPrompt;
            const fastOpts = this.resolveCodexFastOptions(finalAgent, localCfg, chosenStatus, finalModel, explicitFast);
            const runningLabel = `${chosen.label} · ${finalModel}${finalEffort ? ` (${finalEffort})` : ''} running…`;
            this.tracker.setPhase(runId, 'running', runningLabel);
            this.driver.noteActivity(runId, { kind: 'phase', summary: runningLabel });
            runSignal.throwIfAborted();
            const execution = await this.withTurnCapabilityBridge(finalAgent, caller, localCfg, effectiveCwd, !effectiveAllowWrite, async (bridge, supplement) => {
                if (constraints?.requiresMcpBridge && !bridge)
                    throw new PreparationRefused('Required MCP bridge is unavailable.');
                const sysParts = [boundaryLine, supplement].filter((s) => Boolean(s));
                return await this.runFreshTurn(runId, worktreeInfo, chosenStatus, chosen, selection.selectionMode, accountId !== undefined, route, {
                    approvalPolicy: finalAgent === 'agy' ? approvalPolicy : 'auto',
                    agent: finalAgent,
                    ...(constraints?.requiresStrictReadOnly ? { requiresStrictReadOnly: true } : {}),
                    ...route,
                    command: chosenStatus.command ?? '',
                    ...this.agyTerminalOptions(finalAgent, caller, localCfg, useWorktree),
                    cliModel: finalCliModel,
                    ...(finalCliEffort ? { cliEffort: finalCliEffort } : {}),
                    prompt: fullPrompt,
                    ...(sysParts.length > 0 ? { systemInstructions: sysParts.join('\n\n') } : {}),
                    cwd: effectiveCwd,
                    allowWrite: effectiveAllowWrite,
                    timeoutMs: localCfg.timeoutSeconds * 1000,
                    signal: runSignal,
                    turnIndex: 1,
                    ...fastOpts,
                    ...(bridge ? { capabilityBridge: bridge } : {}),
                    onLiveControl: ctrl => {
                        if (ctrl)
                            this.liveControls.set(runId, ctrl);
                        else
                            this.liveControls.delete(runId);
                    },
                    onEvent: event => {
                        this.driver.noteActivity(runId, {
                            kind: event.kind,
                            summary: event.summary,
                            ...(event.transcript?.kind === 'tool' ? { toolStatus: event.transcript.status } : {}),
                        });
                        if (event.threadId || event.usage) {
                            this.tracker.updateMeta(runId, {
                                ...(event.threadId ? { threadId: event.threadId } : {}),
                                ...(event.usage ? { usage: event.usage } : {}),
                            });
                        }
                        if (event.transcript) {
                            this.tracker.upsertTranscript(runId, event.transcript);
                        }
                        this.tracker.appendEvent(runId, event.kind, event.summary, event.detail);
                    },
                });
            });
            if (execution.continuationMode || execution.fastApplied !== undefined || execution.threadId) {
                this.tracker.updateMeta(runId, {
                    ...(execution.threadId ? { threadId: execution.threadId } : {}),
                    ...(execution.continuationMode ? { continuationMode: execution.continuationMode } : {}),
                    ...(execution.fastApplied !== undefined ? { fastApplied: execution.fastApplied } : {}),
                });
            }
            return {
                turn: 1,
                status: 'completed',
                runId,
                continuationMode: execution.continuationMode ?? 'new_thread',
                ...(execution.fastApplied !== undefined ? { fastApplied: execution.fastApplied } : {}),
                agent: finalAgent,
                ...route,
                agentLabel: chosen.label,
                model: finalModel,
                effort: finalEffort ?? null,
                cliModel: finalCliModel,
                selectionMode: selection.selectionMode,
                category: cat.id,
                readOnly: !effectiveAllowWrite,
                ...(worktreeInfo ? { worktree: worktreeInfo } : {}),
                durationMs: execution.durationMs,
                review: reviewInfo,
                ...(execution.threadId ? { threadId: execution.threadId } : {}),
                ...(execution.usage ? { usage: execution.usage } : {}),
                evidence: execution.evidence,
                response: execution.response,
            };
        };
        const done = this.launchManagedTurn(caller, runId, 1, runInBackground && !!callId, executePipeline, runInBackground ? undefined : signal);
        const bgReceipt = (detached = false) => {
            const snap = this.tracker.get(runId, false);
            return JSON.parse(JSON.stringify({
                status: 'background', ...(detached ? { detached: true } : {}), runId, turn: 1, category: cat.id, description,
                readOnly: snap?.readOnly ?? !initialAllowWrite,
                ...(requestedWorktree ? { worktreeRequested: true } : {}),
                ...(snap?.evidence ? { evidence: snap.evidence } : {}),
                ...(snap?.accountId ? { accountId: snap.accountId } : {}),
                ...(snap?.routeSummary ? { routeSummary: snap.routeSummary } : {}),
                ...(snap?.agent
                    ? { agent: snap.agent, agentLabel: snap.agentLabel ?? formatLocalAgentLabel(snap.agent) }
                    : (requestedAgent ? { agent: requestedAgent, agentLabel: formatLocalAgentLabel(requestedAgent) } : {})),
            }));
        };
        if (!runInBackground)
            return await this.driver.waitOrDetach(runId, done, () => bgReceipt(true));
        return bgReceipt();
    }
    routeActions() {
        return {
            start: req => this.startRunFromUi(req),
            preview: req => this.previewRoute(req),
            resume: (runId, prompt, options) => this.resumeRunFromUi(runId, prompt, options),
            queue: (runId, req) => this.queueActionFromUi(runId, req),
            handoff: (runId, req) => this.handoffRunFromUi(runId, req),
            delete: async (runId, options) => {
                let run = this.tracker.get(runId, false);
                if (!run)
                    return { ok: false, status: 404, error: 'Run not found' };
                if (options?.onlySettled && (isLocalAgentRunLive(run.phase) || run.worktree?.status === 'active'))
                    return { ok: false, status: 409, error: 'Run is active or has an unmerged worktree' };
                if (isLocalAgentRunLive(run.phase)) {
                    // Cancellation signals the producer; wait for its terminal snapshot before
                    // removing its worktree or the record that makes it visible to the user.
                    const stopped = await new Promise(resolve => {
                        let done = false;
                        const finish = (value) => { if (done)
                            return; done = true; clearTimeout(timer); unsubscribe(); resolve(value); };
                        const check = () => { const current = this.tracker.get(runId, false); if (!current || !isLocalAgentRunLive(current.phase))
                            finish(true); };
                        const unsubscribe = this.tracker.subscribe(change => { if (change.runId === runId)
                            check(); });
                        const timer = setTimeout(() => finish(false), 10_000);
                        const outcome = this.tracker.cancel(runId, 'Deleted from UI');
                        check();
                        if (outcome !== 'requested' && !done)
                            finish(false);
                    });
                    if (!stopped)
                        return { ok: false, status: 409, error: 'Could not stop the running agent; the task was preserved' };
                    run = this.tracker.get(runId, false);
                    if (!run)
                        return { ok: false, status: 404, error: 'Run not found' };
                    if (isLocalAgentRunLive(run.phase))
                        return { ok: false, status: 409, error: 'The task resumed; deletion was cancelled' };
                }
                if (options?.discardWorktree === true && run.worktree?.status === 'active') {
                    try {
                        await discardLocalAgentWorktree(run.worktree);
                    }
                    catch (err) {
                        return { ok: false, status: 500, error: err instanceof Error ? err.message : String(err) };
                    }
                }
                this.tracker.delete(runId);
                return { ok: true, runId };
            },
            fileDiff: async (runId, path, options) => {
                const run = this.tracker.get(runId, false);
                if (!run)
                    return { ok: false, status: 404, error: 'Run not found' };
                if (!run.worktree)
                    return { ok: false, status: 400, error: 'Run does not use an isolated worktree' };
                try {
                    return { ok: true, diff: await getLocalAgentWorktreeFileDiff(runId, run.worktree, path, options) };
                }
                catch (err) {
                    return { ok: false, status: err instanceof InvalidDiffPath ? 400 : 500, error: err instanceof Error ? err.message : String(err) };
                }
            },
            diff: async (runId, options) => {
                const run = this.tracker.get(runId, false);
                if (!run)
                    return { ok: false, status: 404, error: 'Run not found' };
                if (!run.worktree)
                    return { ok: false, status: 400, error: 'Run does not use an isolated worktree' };
                try {
                    const diff = await getLocalAgentWorktreeDiff(runId, run.worktree, options);
                    return { ok: true, diff };
                }
                catch (err) {
                    return { ok: false, status: 500, error: err instanceof Error ? err.message : String(err) };
                }
            },
            merge: (runId, options) => this.mergeWorktreeForRun(runId, options, 'ui'),
            discard: runId => this.discardWorktreeForRun(runId),
            worktrees: async () => {
                try {
                    return { ok: true, snapshot: await this.inspectWorktrees() };
                }
                catch (err) {
                    return { ok: false, status: 500, error: err instanceof Error ? err.message : String(err) };
                }
            },
            reconcileWorktrees: options => this.reconcileWorktrees(options),
            cleanupWorktrees: options => this.cleanupWorktreesAction(options),
        };
    }
    readAutoCleanDays() {
        try {
            const cfg = typeof this.access?.config === 'function' ? this.access.config() : undefined;
            return effectiveLocalAgentsConfig(cfg?.localAgents).worktreeAutoCleanDays ?? DEFAULT_WORKTREE_AUTO_CLEAN_DAYS;
        }
        catch {
            return DEFAULT_WORKTREE_AUTO_CLEAN_DAYS;
        }
    }
    scheduleRunWorktreeReconcile(runId) {
        if (this.lifetime.signal.aborted || this.pendingReconcileTimers.has(runId))
            return;
        const handle = setImmediate(() => {
            this.pendingReconcileTimers.delete(runId);
            if (this.lifetime.signal.aborted)
                return;
            const run = this.tracker.get(runId, false);
            if (!run || isLocalAgentRunLive(run.phase) || run.worktree?.status !== 'active')
                return;
            if (this.pendingSteers.has(runId) || (run.phase === 'completed' && !run.queuePaused && run.queuedPrompts?.length))
                return;
            void this.reconcileSingleRun(runId, { autoClean: true }).catch(() => { });
        });
        handle.unref();
        this.pendingReconcileTimers.set(runId, handle);
    }
    async reconcileEvictedWorktree(worktree) {
        if (this.lifetime.signal.aborted)
            return;
        try {
            const outcome = await reconcileLocalAgentWorktree(worktree);
            if (this.lifetime.signal.aborted)
                return;
            if (outcome.state === 'empty' || outcome.state === 'merged_external') {
                await cleanupWorktreeEntry({ path: worktree.path, branch: worktree.branch, repoRoot: worktree.repoRoot, linkedPaths: worktree.setup?.linked }, this.worktreeBaseDir ?? dirname(worktree.path));
            }
        }
        catch { /* Leave unreachable/dirty evicted worktrees intact for storage inspection. */ }
    }
    async applyReconcileOutcome(runId, expected, expectedTurn, outcome, options) {
        const current = this.tracker.get(runId, false);
        if (!current
            || isLocalAgentRunLive(current.phase)
            || current.worktree?.status !== 'active'
            || current.worktree.path !== expected.path
            || (expectedTurn !== undefined && (current.turns ?? 1) !== expectedTurn)) {
            return { cleaned: false, ...(current ? { run: current } : {}) };
        }
        if (options.autoClean && (this.pendingSteers.has(runId) || (current.phase === 'completed' && !current.queuePaused && current.queuedPrompts?.length))) {
            return { cleaned: false, run: current };
        }
        const now = Date.now();
        const baseDir = this.worktreeBaseDir ?? dirname(current.worktree.path);
        const tryClean = async () => {
            try {
                await cleanupWorktreeEntry({ path: current.worktree.path, branch: current.worktree.branch, repoRoot: current.worktree.repoRoot, linkedPaths: current.worktree.setup?.linked }, baseDir);
                return true;
            }
            catch {
                return false;
            }
        };
        if (outcome.state === 'empty') {
            if (options.autoClean) {
                const cleaned = await tryClean();
                if (cleaned) {
                    const detail = 'Automatically cleaned empty worktree with no changes';
                    const updated = this.tracker.updateWorktree(runId, {
                        ...current.worktree,
                        status: 'discarded',
                        discardedAt: now,
                        reconciledAt: now,
                        reconcileState: 'empty',
                        reconcileDetail: detail,
                    });
                    this.tracker.upsertTranscript(runId, {
                        id: `worktree-empty-cleaned-${now}`,
                        kind: 'status',
                        at: now,
                        title: `Cleaned empty worktree branch ${current.worktree.branch}`,
                        tone: 'neutral',
                    });
                    return { cleaned: true, ...(updated ? { run: updated } : {}) };
                }
            }
            if (current.worktree.reconcileState !== 'empty' || current.worktree.reconcileDetail !== outcome.detail) {
                const updated = this.tracker.updateWorktree(runId, {
                    ...current.worktree,
                    reconciledAt: now,
                    reconcileState: 'empty',
                    reconcileDetail: outcome.detail,
                });
                return { cleaned: false, ...(updated ? { run: updated } : {}) };
            }
            return { cleaned: false, run: current };
        }
        if (outcome.state === 'merged_external') {
            const cleaned = options.autoClean ? await tryClean() : false;
            const updated = this.tracker.updateWorktree(runId, {
                ...current.worktree,
                status: 'merged',
                mergedVia: 'external',
                mergedAt: now,
                reconciledAt: now,
                reconcileState: 'merged_external',
                reconcileDetail: outcome.detail,
            });
            this.tracker.upsertTranscript(runId, {
                id: `worktree-merged-external-${now}`,
                kind: 'status',
                at: now,
                title: `Worktree branch ${current.worktree.branch} merged externally`,
                ...(outcome.detail ? { detail: outcome.detail } : {}),
                tone: 'success',
            });
            return { cleaned, ...(updated ? { run: updated } : {}) };
        }
        if (outcome.state === 'missing') {
            if (outcome.branchMerged === true) {
                const cleaned = options.autoClean ? await tryClean() : false;
                const updated = this.tracker.updateWorktree(runId, {
                    ...current.worktree,
                    status: 'merged',
                    mergedVia: 'external',
                    mergedAt: now,
                    reconciledAt: now,
                    reconcileState: 'missing',
                    reconcileDetail: outcome.detail,
                });
                return { cleaned, ...(updated ? { run: updated } : {}) };
            }
            if (outcome.branchExists !== true || outcome.hasUnmergedCommits !== true) {
                const cleaned = options.autoClean ? await tryClean() : false;
                const updated = this.tracker.updateWorktree(runId, {
                    ...current.worktree,
                    status: 'discarded',
                    discardedAt: now,
                    reconciledAt: now,
                    reconcileState: 'missing',
                    reconcileDetail: outcome.detail,
                });
                return { cleaned, ...(updated ? { run: updated } : {}) };
            }
        }
        if (current.worktree.reconcileState !== outcome.state || current.worktree.reconcileDetail !== outcome.detail) {
            const updated = this.tracker.updateWorktree(runId, {
                ...current.worktree,
                reconciledAt: now,
                reconcileState: outcome.state,
                reconcileDetail: outcome.detail,
            });
            return { cleaned: false, ...(updated ? { run: updated } : {}) };
        }
        return { cleaned: false, run: current };
    }
    async reconcileSingleRun(runId, options) {
        const run = this.tracker.get(runId, false);
        if (!run)
            return { ok: false, status: 404, error: 'Run not found' };
        if (isLocalAgentRunLive(run.phase))
            return { ok: false, status: 409, error: 'Run is currently active' };
        if (!run.worktree)
            return { ok: false, status: 400, error: 'Run does not use an isolated worktree' };
        if (run.worktree.status !== 'active') {
            if (options?.autoClean === true && (run.worktree.status === 'merged' || run.worktree.status === 'discarded') && existsSync(run.worktree.path)) {
                try {
                    await cleanupWorktreeEntry({ path: run.worktree.path, branch: run.worktree.branch, repoRoot: run.worktree.repoRoot, linkedPaths: run.worktree.setup?.linked }, this.worktreeBaseDir ?? dirname(run.worktree.path));
                    return { ok: true, cleaned: true, run };
                }
                catch {
                    return { ok: true, cleaned: false, run };
                }
            }
            return { ok: true, cleaned: false, run };
        }
        if (this.reconcilingRuns.has(runId)) {
            return { ok: true, cleaned: false, run };
        }
        this.reconcilingRuns.add(runId);
        try {
            const outcome = await reconcileLocalAgentWorktree(run.worktree);
            const applied = await this.applyReconcileOutcome(runId, run.worktree, run.turns ?? 1, outcome, {
                autoClean: options?.autoClean === true,
            });
            return { ok: true, outcome, cleaned: applied.cleaned, ...(applied.run ? { run: applied.run } : {}) };
        }
        finally {
            this.reconcilingRuns.delete(runId);
        }
    }
    markCleanedRunInTracker(item) {
        if (!item.runId)
            return;
        const run = this.tracker.get(item.runId, false);
        if (!run?.worktree || run.worktree.status !== 'active')
            return;
        const now = Date.now();
        const reconcileState = RECONCILE_STATES.has(item.classification)
            ? item.classification
            : undefined;
        const mergedExternally = item.classification === 'merged_external'
            || (item.classification === 'missing' && /already merged|patch-equivalent/i.test(item.detail ?? ''));
        if (mergedExternally) {
            this.tracker.updateWorktree(run.runId, {
                ...run.worktree,
                status: 'merged',
                mergedVia: 'external',
                mergedAt: now,
                reconciledAt: now,
                reconcileState: reconcileState ?? 'merged_external',
                reconcileDetail: item.detail,
            });
        }
        else {
            this.tracker.updateWorktree(run.runId, {
                ...run.worktree,
                status: 'discarded',
                discardedAt: now,
                reconciledAt: now,
                ...(reconcileState ? { reconcileState } : {}),
                reconcileDetail: item.detail,
            });
        }
    }
    async inspectWorktrees() {
        const autoCleanDays = this.readAutoCleanDays();
        const baseDir = this.worktreeBaseDir ?? '';
        const snapshot = await scanWorktreeStorage({
            baseDir,
            runs: this.tracker.list(),
            autoCleanDays,
        });
        for (const item of snapshot.items) {
            if (!item.runId)
                continue;
            const run = this.tracker.get(item.runId, false);
            if (!run?.worktree || run.worktree.status !== 'active' || isLocalAgentRunLive(run.phase))
                continue;
            if (item.classification === 'merged_external' || item.classification === 'diverged' || item.classification === 'pending_changes' || item.classification === 'empty') {
                const outcome = {
                    state: item.classification,
                    hasChanges: item.hasChanges,
                    ...(item.changedFilesCount !== undefined ? { changedFilesCount: item.changedFilesCount } : {}),
                    ...(item.additions !== undefined ? { additions: item.additions } : {}),
                    ...(item.deletions !== undefined ? { deletions: item.deletions } : {}),
                    ...(item.detail ? { detail: item.detail } : {}),
                };
                const applied = await this.applyReconcileOutcome(run.runId, run.worktree, run.turns ?? 1, outcome, { autoClean: false });
                if (applied.run?.worktree)
                    item.worktreeStatus = applied.run.worktree.status;
            }
            else if (item.classification === 'missing') {
                const res = await this.reconcileSingleRun(run.runId, { autoClean: false });
                if (res.ok && res.run?.worktree)
                    item.worktreeStatus = res.run.worktree.status;
            }
        }
        return snapshot;
    }
    async reconcileWorktrees(options) {
        const autoClean = options?.autoClean === true;
        const cleaned = [];
        let reconciled = 0;
        if (options?.runId) {
            const before = this.tracker.get(options.runId, false);
            const res = await this.reconcileSingleRun(options.runId, { autoClean });
            if (!res.ok)
                return res;
            if (res.outcome)
                reconciled = 1;
            if (res.cleaned && before?.worktree)
                cleaned.push(basename(before.worktree.path));
        }
        else {
            for (const run of this.tracker.list()) {
                if (!run.worktree || isLocalAgentRunLive(run.phase))
                    continue;
                const isLingeringClosed = autoClean
                    && (run.worktree.status === 'merged' || run.worktree.status === 'discarded')
                    && existsSync(run.worktree.path);
                if (run.worktree.status !== 'active' && !isLingeringClosed)
                    continue;
                const wtPath = run.worktree.path;
                const res = await this.reconcileSingleRun(run.runId, { autoClean });
                if (res.ok) {
                    if (res.outcome)
                        reconciled++;
                    if (res.cleaned)
                        cleaned.push(basename(wtPath));
                }
            }
        }
        const snapshot = await scanWorktreeStorage({
            baseDir: this.worktreeBaseDir ?? '',
            runs: this.tracker.list(),
            autoCleanDays: this.readAutoCleanDays(),
        });
        return { ok: true, reconciled, cleaned, snapshot };
    }
    async cleanupWorktreesAction(options) {
        return cleanupWorktrees({
            baseDir: this.worktreeBaseDir ?? '',
            runs: () => this.tracker.list(),
            autoCleanDays: this.readAutoCleanDays(),
            mode: options.mode,
            ...(options.mode === 'selected' ? { ids: options.ids } : {}),
            onItemCleaned: item => this.markCleanedRunInTracker(item),
        });
    }
    async runScheduledWorktreeMaintenance(now = Date.now()) {
        if (this.lifetime.signal.aborted)
            return { reconciled: 0, cleaned: [] };
        const result = await this.reconcileWorktrees({ autoClean: true });
        if (!result.ok || this.lifetime.signal.aborted)
            return { reconciled: 0, cleaned: [] };
        const cleaned = [...result.cleaned];
        const autoCleanDays = this.readAutoCleanDays();
        if (this.worktreeBaseDir && autoCleanDays > 0) {
            const cutoffMs = now - autoCleanDays * MS_PER_DAY;
            for (const item of result.snapshot.items) {
                if (this.lifetime.signal.aborted)
                    break;
                if (item.classification !== 'orphan_clean' || !item.safeToAutoClean)
                    continue;
                if (item.updatedAt > cutoffMs)
                    continue;
                try {
                    await cleanupWorktreeEntry({ path: item.path, branch: item.branch, repoRoot: item.repoRoot }, this.worktreeBaseDir);
                    cleaned.push(item.id);
                }
                catch { /* ignore individual orphan cleanup error during background sweep */ }
            }
        }
        return { reconciled: result.reconciled, cleaned };
    }
    stopMaintenanceTimers() {
        if (this.startupReconcileTimer) {
            clearTimeout(this.startupReconcileTimer);
            this.startupReconcileTimer = undefined;
        }
        if (this.periodicReconcileTimer) {
            clearInterval(this.periodicReconcileTimer);
            this.periodicReconcileTimer = undefined;
        }
        for (const timer of this.pendingReconcileTimers.values()) {
            clearImmediate(timer);
        }
        this.pendingReconcileTimers.clear();
    }
    async mergeWorktreeForRun(runId, options, via) {
        const run = this.tracker.get(runId, false);
        if (!run)
            return { ok: false, status: 404, error: 'Run not found' };
        if (isLocalAgentRunLive(run.phase))
            return { ok: false, status: 409, error: 'Wait for the active run to finish before merging' };
        if (!run.worktree)
            return { ok: false, status: 400, error: 'Run does not use an isolated worktree' };
        if (run.worktree.status !== 'active')
            return { ok: false, status: 409, error: `Worktree is already ${run.worktree.status}` };
        try {
            const result = await mergeLocalAgentWorktree(runId, run.worktree, options);
            if (!result.ok) {
                return {
                    ok: false,
                    status: result.conflict ? 409 : 500,
                    ...(result.conflict ? { conflict: true } : {}),
                    error: result.message,
                };
            }
            const now = Date.now();
            const updatedWorktree = {
                ...run.worktree,
                status: 'merged',
                mergedAt: now,
                mergedVia: via,
                reconciledAt: now,
                reconcileState: undefined,
                reconcileDetail: undefined,
                ...(result.commit ? { mergeCommit: result.commit } : {}),
                ...(result.strategy ? { mergeStrategy: result.strategy } : {}),
            };
            delete updatedWorktree.reconcileState;
            delete updatedWorktree.reconcileDetail;
            const updated = this.tracker.updateWorktree(runId, updatedWorktree);
            this.tracker.upsertTranscript(runId, {
                id: `worktree-merged-${now}`,
                kind: 'status',
                at: now,
                title: result.message,
                ...(result.commit ? { detail: `commit: ${result.commit}` } : {}),
                tone: 'success',
            });
            return { ok: true, result, ...(updated ? { run: updated } : {}) };
        }
        catch (err) {
            return { ok: false, status: 500, error: err instanceof Error ? err.message : String(err) };
        }
    }
    async discardWorktreeForRun(runId) {
        const run = this.tracker.get(runId, false);
        if (!run)
            return { ok: false, status: 404, error: 'Run not found' };
        if (isLocalAgentRunLive(run.phase))
            return { ok: false, status: 409, error: 'Stop the active run before discarding its worktree' };
        if (!run.worktree)
            return { ok: false, status: 400, error: 'Run does not use an isolated worktree' };
        if (run.worktree.status !== 'active')
            return { ok: false, status: 409, error: `Worktree is already ${run.worktree.status}` };
        try {
            await discardLocalAgentWorktree(run.worktree);
            const now = Date.now();
            const updated = this.tracker.updateWorktree(runId, {
                ...run.worktree,
                status: 'discarded',
                discardedAt: now,
                reconciledAt: now,
            });
            this.tracker.upsertTranscript(runId, {
                id: `worktree-discarded-${now}`,
                kind: 'status',
                at: now,
                title: `Discarded worktree branch ${run.worktree.branch}`,
                tone: 'warning',
            });
            return { ok: true, ...(updated ? { run: updated } : {}) };
        }
        catch (err) {
            return { ok: false, status: 500, error: err instanceof Error ? err.message : String(err) };
        }
    }
    activeAgents() {
        let config;
        try {
            config = this.access.config();
        }
        catch {
            return [];
        }
        if (config.reviewed)
            return [];
        const localCfg = effectiveLocalAgentsConfig(config.localAgents);
        return this.discovery.detectActiveAgents(localCfg);
    }
    localConfig() {
        return effectiveLocalAgentsConfig(this.access.config().localAgents);
    }
    forget(agent) {
        this.driver.release(agent);
        this.registry.set(agent, []);
    }
    refresh(agent) {
        if (!this.access.root(agent)) {
            this.registry.set(agent, []);
            return;
        }
        const active = this.activeAgents();
        const tools = active.length > 0 ? [LOCAL_AGENT_DELEGATE_TOOL, LOCAL_AGENT_STATUS_TOOL] : [];
        if (tools.length || this.tracker.list(String(agent.id)).length) {
            tools.push(LOCAL_AGENT_RESULT_TOOL, LOCAL_AGENT_CANCEL_TOOL, LOCAL_AGENT_WORKTREE_TOOL);
        }
        this.registry.set(agent, tools);
    }
    install() {
        this.stopMaintenanceTimers();
        this.startupReconcileTimer = setTimeout(() => {
            this.startupReconcileTimer = undefined;
            void this.runScheduledWorktreeMaintenance().catch(() => { });
        }, STARTUP_WORKTREE_RECONCILE_DELAY_MS);
        this.startupReconcileTimer.unref();
        this.periodicReconcileTimer = setInterval(() => {
            void this.runScheduledWorktreeMaintenance().catch(() => { });
        }, PERIODIC_WORKTREE_RECONCILE_INTERVAL_MS);
        this.periodicReconcileTimer.unref();
        this.ctx.effect(() => async () => {
            this.stopMaintenanceTimers();
            this.lifetime.abort();
            this.discovery.invalidate();
            await this.driver.dispose();
            await Promise.all([...this.uiRootHandles].map(handle => handle.dispose()));
            this.uiRootHandles.clear();
        }, 'teamRouter.localAgentsLifetime');
        const jsonOutput = {
            schema: { type: 'json' },
            render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
        };
        const turnKey = {
            run_id: { type: 'string', required: true, description: 'Local run ID from the delegation receipt.' },
            turn: { type: 'integer', required: true, description: 'Exact positive turn number from that receipt.' },
        };
        const ownedTurn = (agent, id, turn) => {
            if (!agent || !this.access.root(agent))
                throw new PreparationRefused('A live root assistant is required');
            if (!Number.isSafeInteger(turn) || turn < 1)
                throw new PreparationRefused('Expected a positive turn number');
            const run = this.tracker.get(id, false);
            if (!run || run.sessionId !== String(agent.id))
                throw new PreparationRefused('Local agent run not found in this session');
            return run;
        };
        this.registry.register(defineTool({
            name: LOCAL_AGENT_RESULT_TOOL,
            description: 'Read one retained local agent turn or its current status. Reading does not consume it.',
            parameters: { ...turnKey, offset: { type: 'integer', description: 'Pass nextOffset from the previous page for a long answer.' } },
            output: jsonOutput, isConcurrencySafe: () => true,
            execute: async ({ run_id, turn, offset }, exec) => {
                const run = ownedTurn(exec.agent, run_id, turn);
                const result = this.tracker.turnResult(run_id, turn);
                if (result)
                    return resultPage(result, offset ?? 0);
                if (run.turns === turn && isLocalAgentRunLive(run.phase))
                    return { runId: run_id, turn, status: run.phase, ...(run.evidence ? { evidence: run.evidence } : {}) };
                throw new PreparationRefused('No retained result for that turn (unknown, legacy, or expired)');
            },
        }));
        this.registry.register(defineTool({
            name: LOCAL_AGENT_CANCEL_TOOL,
            description: 'Stop a specific local agent turn in this session without affecting a later follow-up.',
            parameters: turnKey, output: jsonOutput, isConcurrencySafe: () => true,
            execute: async ({ run_id, turn }, exec) => {
                const run = ownedTurn(exec.agent, run_id, turn);
                if (run.turns !== turn)
                    throw new PreparationRefused('Not the current turn; no turn was stopped');
                return { runId: run_id, turn, status: this.tracker.cancel(run_id, 'Stopped by the owning agent', turn) };
            },
        }));
        this.registry.register(defineTool({
            name: LOCAL_AGENT_WORKTREE_TOOL,
            description: 'Merge, mark externally merged, discard, or reconcile a settled local agent run\'s isolated Git worktree.',
            parameters: {
                run_id: { type: 'string', required: true, description: 'Local run ID from the delegation receipt.' },
                action: { type: 'string', required: true, enum: ['merge', 'mark_merged', 'discard', 'reconcile'], description: 'Worktree lifecycle action.' },
                strategy: { type: 'string', enum: ['merge', 'squash'], description: 'Optional strategy for action "merge".' },
                commit_message: { type: 'string', description: 'Optional commit message for action "merge".' },
            },
            output: jsonOutput,
            execute: async ({ run_id, action, strategy, commit_message }, exec) => {
                if (!exec.agent || !this.access.root(exec.agent)) {
                    throw new PreparationRefused('A live root assistant is required');
                }
                const runId = typeof run_id === 'string' ? run_id.trim() : '';
                if (!runId)
                    throw new PreparationRefused('Expected a non-empty run_id');
                const run = this.tracker.get(runId, false);
                if (!run || run.sessionId !== String(exec.agent.id)) {
                    throw new PreparationRefused('Local agent run not found in this session');
                }
                if (isLocalAgentRunLive(run.phase)) {
                    throw new PreparationRefused('Wait for the active local agent run to finish before managing its worktree');
                }
                if (!run.worktree) {
                    throw new PreparationRefused('Local agent run does not use an isolated worktree');
                }
                const toJsonResult = (payload) => JSON.parse(JSON.stringify(payload));
                if (action === 'merge') {
                    const mergeStrategy = strategy === 'squash' ? 'squash' : strategy === 'merge' ? 'merge' : undefined;
                    const mergeOpts = (mergeStrategy || commit_message !== undefined)
                        ? { ...(mergeStrategy ? { strategy: mergeStrategy } : {}), ...(commit_message !== undefined ? { commitMessage: commit_message } : {}) }
                        : undefined;
                    const res = await this.mergeWorktreeForRun(runId, mergeOpts, 'agent');
                    if (!res.ok) {
                        return toJsonResult({ ok: false, runId, action, ...(res.conflict ? { conflict: true } : {}), error: res.error });
                    }
                    return toJsonResult({ ok: true, runId, action, result: res.result, ...(res.run?.worktree ? { worktree: res.run.worktree } : {}) });
                }
                if (action === 'mark_merged') {
                    if (run.worktree.status === 'merged' && !existsSync(run.worktree.path)) {
                        return toJsonResult({ ok: true, runId, action, alreadyMerged: true, worktree: run.worktree });
                    }
                    if (run.worktree.status !== 'active' && run.worktree.status !== 'merged') {
                        throw new PreparationRefused(`Worktree is already ${run.worktree.status}`);
                    }
                    const outcome = await reconcileLocalAgentWorktree(run.worktree);
                    await cleanupWorktreeEntry({ path: run.worktree.path, branch: run.worktree.branch, repoRoot: run.worktree.repoRoot, linkedPaths: run.worktree.setup?.linked }, this.worktreeBaseDir ?? dirname(run.worktree.path));
                    const now = Date.now();
                    const updated = this.tracker.updateWorktree(runId, {
                        ...run.worktree,
                        status: 'merged',
                        mergedVia: 'agent',
                        mergedAt: now,
                        reconciledAt: now,
                        reconcileState: outcome.state,
                        ...(outcome.detail ? { reconcileDetail: outcome.detail } : {}),
                    });
                    this.tracker.upsertTranscript(runId, {
                        id: `worktree-mark-merged-${now}`,
                        kind: 'status',
                        at: now,
                        title: `Marked worktree branch ${run.worktree.branch} as merged`,
                        ...(outcome.detail ? { detail: outcome.detail } : {}),
                        tone: 'success',
                    });
                    const verified = outcome.state === 'merged_external' || outcome.state === 'empty' || outcome.branchMerged === true;
                    return toJsonResult({ ok: true, runId, action, verified, reconcile: outcome, ...(updated?.worktree ? { worktree: updated.worktree } : {}) });
                }
                if (action === 'discard') {
                    const res = await this.discardWorktreeForRun(runId);
                    if (!res.ok)
                        return toJsonResult({ ok: false, runId, action, error: res.error });
                    return toJsonResult({ ok: true, runId, action, ...(res.run?.worktree ? { worktree: res.run.worktree } : {}) });
                }
                if (action === 'reconcile') {
                    const res = await this.reconcileSingleRun(runId, { autoClean: true });
                    if (!res.ok)
                        return toJsonResult({ ok: false, runId, action, error: res.error });
                    return toJsonResult({
                        ok: true,
                        runId,
                        action,
                        cleaned: res.cleaned,
                        ...(res.outcome ? { reconcile: res.outcome } : {}),
                        ...(res.run?.worktree ? { worktree: res.run.worktree } : {}),
                    });
                }
                throw new PreparationRefused(`Unsupported worktree action "${String(action)}"`);
            },
        }));
        this.registry.register(defineTool({
            name: LOCAL_AGENT_STATUS_TOOL,
            description: 'Inspect local CLI agents: readiness, live available models, channel priority (dsh-first or local-first), write policy, and model exception rules.',
            parameters: {
                refresh: { type: 'boolean', description: 'Set true to bypass cache and re-probe local CLI binaries and models.' },
            },
            output: jsonOutput,
            isConcurrencySafe: () => true,
            presentCall: presentLocalAgentStatusCall,
            presentResult: presentLocalAgentStatusResult,
            execute: async (args, exec) => {
                const agent = exec.agent;
                if (!agent || !this.access.root(agent)) {
                    throw new PreparationRefused('Local agent status requires the live root assistant');
                }
                const routing = this.access.config();
                const localCfg = effectiveLocalAgentsConfig(routing.localAgents);
                const signal = AbortSignal.any([exec.signal, this.lifetime.signal]);
                const agents = await this.discovery.probeAll(localCfg, {
                    forceRefresh: args.refresh === true,
                    signal,
                });
                const writePolicy = effectiveLocalAgentWritePolicy(localCfg);
                return JSON.parse(JSON.stringify({
                    priority: localCfg.priority,
                    writePolicy,
                    allowWrite: writePolicy === 'workspace-write',
                    timeoutSeconds: localCfg.timeoutSeconds,
                    sharedPreference: routing.preference ?? routing.reviewed?.priority ?? 'balanced',
                    sharedReviewer: routing.smart?.reviewer
                        ? { provider: routing.smart.reviewer.provider, model: routing.smart.reviewer.model }
                        : null,
                    exceptions: localCfg.exceptions,
                    agents: agents.map(s => ({
                        id: s.id,
                        label: s.label,
                        enabled: s.enabled,
                        available: s.available,
                        version: s.version ?? null,
                        signedIn: s.signedIn ?? null,
                        defaultServiceTier: s.defaultServiceTier ?? null,
                        fastMode: localCfg.agents[s.id]?.fastMode ?? null,
                        manifest: s.manifest ?? this.adapterRegistry.get(s.id).manifest,
                        ...(s.accounts ? { accounts: s.accounts.map(a => ({ ...a,
                                quotaState: s.manifest?.quotaGranularity === 'none' ? 'unknown' : a.quotaState ?? a.quota?.status ?? 'unknown' })) } : {}),
                        quotaState: s.manifest?.quotaGranularity === 'none' ? 'unknown' : s.quota?.status ?? 'unknown',
                        quota: s.manifest?.quotaGranularity === 'none' ? null : s.quota ?? null,
                        ...(s.coInstallConflict ? { coInstallConflict: s.coInstallConflict } : {}),
                        error: s.error ?? null,
                        models: s.models.map(m => ({
                            id: m.id,
                            label: m.label,
                            efforts: m.efforts,
                            defaultEffort: m.defaultEffort ?? null,
                            ...(m.serviceTiers ? { serviceTiers: m.serviceTiers } : {}),
                            ...(m.quotaGroup ? { quotaGroup: m.quotaGroup } : {}),
                        })),
                    })),
                }));
            },
        }));
        const delegateTool = () => defineTool({
            name: LOCAL_AGENT_DELEGATE_TOOL,
            description: 'Delegate a self-contained task to a local CLI agent, or continue an existing local agent session via resume_run_id. Automatically selects the best model and effort from live CLI catalogs using saved exception rules, capability evidence, and optional reviewer approval unless overridden. Runs in the background by default (returning runId and turn immediately with automatic completion and stall notices), and supports worktree: true for isolated Git branch edits with UI diff/merge.',
            parameters: {
                category: { type: 'string', required: true, description: 'Active task category ID (e.g. code-review, debugging, scout, deep, frontend-engineering).' },
                prompt: { type: 'string', required: true, description: 'Self-contained goal, scope, constraints, and acceptance criteria (or follow-up prompt when resume_run_id is provided).' },
                description: { type: 'string', required: true, description: 'Short user-facing task title displayed in the UI (up to 200 characters). Write it in the user\'s conversation language (e.g., concise Simplified Chinese when conversing in Chinese), plain and readable.' },
                workload: { type: 'string', enum: [...workloads], description: 'Workload kind for model ranking (defaults to repository-code).' },
                depth: { type: 'string', enum: ['routine', 'complex'], description: 'Reasoning complexity (defaults to routine).' },
                focus: { type: 'string', enum: [...focuses], description: 'Optional specific focus for model selection.' },
                constraints: { type: 'object', additionalProperties: false,
                    description: 'Required execution capabilities. A write mode must match the effective turn policy.',
                    properties: {
                        writeMode: { type: 'string', enum: ['read-only', 'worktree', 'workspace-write'] },
                        requiresResume: { type: 'boolean' }, requiresStrictReadOnly: { type: 'boolean' },
                        requiresImage: { type: 'boolean' }, requiresMcpBridge: { type: 'boolean' },
                    },
                },
                approval_policy: { type: 'string', enum: [...DELEGATED_APPROVAL_POLICIES], description: 'AGY tool approval policy. Resume inherits the previous policy unless overridden.' },
                account_id: { type: 'string', description: 'Pin an exact advertised account.' },
                accountId: { type: 'string', description: 'Pin an exact advertised account for this turn.' },
                agent: { type: 'string', enum: this.adapterRegistry.ids(), description: 'Optional explicit local agent. Omit to auto-select across ready enabled local agents.' },
                model: { type: 'string', description: 'Optional one-time model override explicitly requested by the user.' },
                effort: { type: 'string', description: 'Optional one-time reasoning effort override explicitly requested by the user.' },
                fast: { type: 'boolean', description: 'Optional one-time Codex Fast Mode override (true enables priority 2x speed tier when supported by the model; false forces standard speed).' },
                cwd: { type: 'string', description: 'Optional working directory; defaults to the current session working directory.' },
                worktree: { type: 'boolean', description: 'Set true to run inside an isolated Git worktree branch (enables safe workspace edits with UI diff/merge/discard without touching the main working tree).' },
                resume_run_id: { type: 'string', description: 'Optional existing runId to continue in the same CLI thread/conversation instead of starting a new session.' },
                run_in_background: { type: 'boolean', description: 'Defaults to true (returns runId and turn immediately; completion and stall notices are delivered to this session). Pass false only to wait synchronously for a short task (auto-detaches to background after 90s).' },
            },
            output: jsonOutput,
            isConcurrencySafe: () => true,
            presentCall: presentLocalAgentDelegateCall,
            presentResult: presentLocalAgentDelegateResult,
            execute: async (args, exec) => {
                const caller = exec.agent;
                if (!caller || !this.access.root(caller)) {
                    throw new PreparationRefused('Local agent delegation requires the live root assistant');
                }
                exec.signal.throwIfAborted();
                this.lifetime.signal.throwIfAborted();
                const routing = this.access.config();
                if (routing.reviewed) {
                    throw new PreparationRefused('Local agent delegation is unavailable while strict reviewed routing is active.');
                }
                const registry = resolveActiveRegistry(routing);
                const localCfg = effectiveLocalAgentsConfig(routing.localAgents);
                const categoryId = typeof args.category === 'string' ? args.category.trim() : '';
                const prompt = typeof args.prompt === 'string' ? args.prompt : '';
                const description = typeof args.description === 'string' ? args.description : '';
                validateDelegateArgs({ category: categoryId, prompt, description });
                const cat = registry.byId.get(categoryId);
                if (!cat) {
                    const activeIds = registry.entries.map(e => e.id).join(', ');
                    throw new PreparationRefused(`Inactive or unknown task category "${categoryId}". Active categories: ${activeIds}.`);
                }
                if (args.agent !== undefined && (!isLocalAgentId(args.agent) || !this.adapterRegistry.ids().includes(args.agent))) {
                    throw new PreparationRefused(`Unknown local agent "${String(args.agent)}". Expected: ${this.adapterRegistry.ids().join(', ')}.`);
                }
                if (args.accountId !== undefined && args.account_id !== undefined && args.accountId !== args.account_id)
                    throw new PreparationRefused('Conflicting account IDs.');
                const accountId = args.accountId ?? args.account_id;
                const requestedApproval = args.approval_policy;
                if (requestedApproval !== undefined && !isDelegatedApprovalPolicy(requestedApproval))
                    throw new PreparationRefused('Invalid delegated approval policy.');
                const approvalPolicy = requestedApproval ?? (localCfg.agyPermissionReview ? 'review' : 'auto');
                if (accountId !== undefined && (typeof accountId !== 'string' || !accountId.trim())) {
                    throw new PreparationRefused('Expected a non-empty accountId.');
                }
                if (requestedApproval && args.agent && args.agent !== 'agy')
                    throw new PreparationRefused('approval_policy requires the AGY executor.');
                const requestedAgent = (args.agent ?? (requestedApproval ? 'agy' : undefined));
                const requestedModel = typeof args.model === 'string' && args.model.trim() ? args.model.trim() : undefined;
                const requestedEffort = typeof args.effort === 'string' && args.effort.trim() ? args.effort.trim() : undefined;
                const explicitFast = typeof args.fast === 'boolean' ? args.fast : undefined;
                const resumeRunId = typeof args.resume_run_id === 'string' && args.resume_run_id.trim()
                    ? args.resume_run_id.trim()
                    : undefined;
                const runInBackground = args.run_in_background !== false;
                // Fast path: continue an existing local agent session via resume_run_id.
                if (resumeRunId) {
                    const existing = this.tracker.get(resumeRunId, false);
                    if (!existing || existing.sessionId !== String(caller.id)) {
                        throw new PreparationRefused(`Cannot resume local agent run "${resumeRunId}": run not found.`);
                    }
                    if (accountId !== undefined && accountId !== existing.accountId)
                        throw new PreparationRefused('Cannot switch account on an in-place resume; use handoff instead');
                    if (requestedAgent && requestedAgent !== existing.agent) {
                        throw new PreparationRefused('Resume must use the original agent and account.');
                    }
                    if (isLocalAgentRunLive(existing.phase)) {
                        throw new PreparationRefused(`Cannot resume local agent run "${resumeRunId}": it is currently active.`);
                    }
                    const blocker = resumeBlocker(existing);
                    if (blocker) {
                        throw new PreparationRefused(`Cannot resume local agent run "${resumeRunId}": ${blocker}`);
                    }
                    this.driver.checkAdmission(caller, resumeRunId);
                    const prepared = this.tracker.prepareResume(resumeRunId, prompt);
                    if (!prepared) {
                        throw new PreparationRefused(`Failed to prepare resume for local agent run "${resumeRunId}".`);
                    }
                    const resumeTurn = prepared.turn;
                    const evidence = {
                        approvalPolicy: requestedApproval ?? existing.evidence?.approvalPolicy ?? approvalPolicy,
                        writeBoundary: existing.worktree?.status === 'active' ? 'worktree' : existing.readOnly ? 'read-only' : 'workspace-write',
                        ...(existing.accountId ? { accountId: existing.accountId } : {}), ...(existing.threadId ? { threadId: existing.threadId } : {}),
                    };
                    this.tracker.updateMeta(resumeRunId, { evidence });
                    const resumeOpts = {
                        ...(requestedApproval ? { approvalPolicy: requestedApproval } : {}),
                        ...(accountId ? { accountId } : {}),
                        ...(args.constraints ? { constraints: args.constraints } : {}),
                        ...(requestedModel ? { model: requestedModel } : {}),
                        ...(requestedEffort ? { effort: requestedEffort } : {}),
                        ...(explicitFast !== undefined ? { fast: explicitFast } : {}),
                    };
                    const done = this.launchManagedTurn(caller, resumeRunId, resumeTurn, runInBackground, signal => this.executeResumedTurn(resumeRunId, prompt, resumeTurn, signal, resumeOpts), runInBackground ? undefined : exec.signal);
                    const bgReceipt = (detached = false) => JSON.parse(JSON.stringify({
                        status: 'background', ...(detached ? { detached: true } : {}), resumed: true, turn: resumeTurn, runId: resumeRunId, evidence,
                        category: existing.category, description, readOnly: existing.readOnly,
                        ...(existing.worktree ? { worktree: existing.worktree } : {}),
                        ...(existing.accountId ? { accountId: existing.accountId } : {}),
                        ...(existing.routeSummary ? { routeSummary: existing.routeSummary } : {}),
                        ...(existing.agent ? { agent: existing.agent, agentLabel: formatLocalAgentLabel(existing.agent, existing.agentLabel) } : {}),
                    }));
                    if (!runInBackground)
                        return await this.driver.waitOrDetach(resumeRunId, done, () => bgReceipt(true));
                    return bgReceipt();
                }
                return this.startPreparedTurn({
                    ...args, category: cat.id, prompt, description,
                    ...(requestedAgent ? { agent: requestedAgent } : {}),
                    ...(requestedApproval ? { approvalPolicy: requestedApproval } : {}),
                    ...(accountId ? { accountId } : {}),
                }, caller, String(exec.callId), runInBackground, exec.signal);
            },
        });
        let removeDelegate = this.registry.register(delegateTool());
        this.ctx.effect(() => this.adapterRegistry.onRegister(() => {
            removeDelegate();
            removeDelegate = this.registry.register(delegateTool());
            for (const agent of this.ctx.agents?.list?.() ?? [])
                this.refresh(agent);
        }), 'teamRouter.adapterRegistrations');
        this.ctx.tools.include(this.registry);
    }
}
//# sourceMappingURL=local-agent-tools.js.map