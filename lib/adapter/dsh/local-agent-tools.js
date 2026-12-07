import { join } from 'node:path';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { AgentToolRegistry } from '@deepseek-ai/dsh-tools/pipeline';
import { resolveActiveRegistry } from "../../core/active-registry.js";
import { isBuiltinId } from "../../core/categories.js";
import { buildCategoryPrompt, validateDelegateArgs } from "../../core/delegation.js";
import { PreparationRefused } from "../../core/dispatch-receipt.js";
import { canResumeLocalAgentRun, formatRunDuration, isLocalAgentRunLive, summarizeRunTokens, truncateRunText, } from "../../core/local-agent-runs.js";
import { LOCAL_AGENT_IDS, LOCAL_AGENT_LABELS, effectiveLocalAgentWritePolicy, effectiveLocalAgentsConfig, isLocalAgentId, isLocalAgentWritePolicy, resolveCliModelInvocation, selectLocalAgentTarget, shouldAutoWorktree, } from "../../core/local-agents.js";
import { scenarioSchema, tupleKey, workloads, focuses } from "../../core/reviewed-routing.js";
import { LocalAgentDiscovery } from "./local-agent-discovery.js";
import { runLocalAgentTask, } from "./local-agent-executor.js";
import { getDshJobRegistry } from "./local-agent-jobs.js";
import { LocalAgentRunTracker } from "./local-agent-tracker.js";
import { createLocalAgentWorktree, discardLocalAgentWorktree, getLocalAgentWorktreeDiff, mergeLocalAgentWorktree, } from "./local-agent-worktree.js";
import { reviewShortlist } from "./reviewed-dispatch.js";
export const LOCAL_AGENT_DELEGATE_TOOL = 'local_agent_delegate';
export const LOCAL_AGENT_STATUS_TOOL = 'local_agent_status';
export const LOCAL_AGENT_JOB_KIND = 'local-agent';
const READ_ONLY_BOUNDARY = 'Execution policy: READ-ONLY. Do not modify, create, or delete workspace files or run mutating commands; inspect and report findings only.';
const WORKTREE_BOUNDARY = 'Execution policy: ISOLATED GIT WORKTREE. You are working inside a dedicated Git worktree branch; you may safely edit files and run checks here. Do not push to remotes or modify files outside this worktree directory.';
function resolveWorkingDirectory(ctx, agent, requestedCwd) {
    if (typeof requestedCwd === 'string' && requestedCwd.trim())
        return requestedCwd.trim();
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
        ? LOCAL_AGENT_LABELS[input.agent]
        : 'Local Agent';
    const category = typeof input.category === 'string' && input.category.trim() ? input.category.trim() : 'task';
    const description = typeof input.description === 'string' && input.description.trim()
        ? truncateRunText(input.description, 88)
        : '';
    const bg = input.run_in_background === true ? ' [bg]' : '';
    const title = description
        ? `${agent} · ${category}${bg}: ${description}`
        : `${agent} · ${category}${bg}`;
    const rawInput = {
        category,
        ...(typeof input.agent === 'string' ? { agent: input.agent } : {}),
        ...(typeof input.model === 'string' ? { model: input.model } : {}),
        ...(typeof input.effort === 'string' ? { effort: input.effort } : {}),
        ...(typeof input.workload === 'string' ? { workload: input.workload } : {}),
        ...(typeof input.depth === 'string' ? { depth: input.depth } : {}),
        ...(input.run_in_background === true ? { run_in_background: true } : {}),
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
        : (typeof data.agent === 'string' && isLocalAgentId(data.agent) ? LOCAL_AGENT_LABELS[data.agent] : 'Local Agent');
    const model = typeof data.model === 'string' ? data.model : '';
    const effort = typeof data.effort === 'string' && data.effort ? data.effort : '';
    const category = typeof data.category === 'string' ? data.category : String(input.category ?? '');
    const readOnly = data.readOnly !== false;
    const reviewBadge = formatReviewBadge(data.review);
    if (status === 'background') {
        const jobId = typeof data.jobId === 'string' ? data.jobId : '';
        const runId = typeof data.runId === 'string' ? data.runId : '';
        const desc = typeof data.description === 'string' ? data.description : '';
        const lines = [
            `Started background local agent job \`${jobId}\` (run \`${runId}\`).`,
            `- **Category:** \`${category}\` · **Mode:** ${readOnly ? 'read-only' : 'workspace-write'}`,
            ...(desc ? [`- **Task:** ${desc}`] : []),
            '- Live progress and steps are streaming in the Session Panel (**Local Agents** & **Background Jobs**).',
            '- Collect results via `job_output` or stop via `job_kill` (or the UI stop button).',
        ];
        return {
            card: 'generic',
            title: `Local Agent · ${category} (background · ${jobId})`,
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
function formatStreamEventLog(event) {
    const prefix = event.kind === 'thinking'
        ? '💭'
        : event.kind === 'tool'
            ? '🔧'
            : event.kind === 'message'
                ? '💬'
                : event.kind === 'error'
                    ? '✖'
                    : '▸';
    return `${prefix} ${event.summary}\n`;
}
export class LocalAgentTools {
    ctx;
    access;
    discovery;
    tracker;
    runner;
    worktreeBaseDir;
    registry = new AgentToolRegistry();
    lifetime = new AbortController();
    constructor(ctx, access, dependencies) {
        this.ctx = ctx;
        this.access = access;
        this.discovery = dependencies?.discovery ?? new LocalAgentDiscovery();
        const storagePath = dependencies?.stateDir ? join(dependencies.stateDir, 'local-agent-runs.json') : undefined;
        this.worktreeBaseDir = dependencies?.stateDir ? join(dependencies.stateDir, 'worktrees') : undefined;
        this.tracker = dependencies?.tracker ?? new LocalAgentRunTracker(storagePath ? { storagePath } : undefined);
        this.runner = dependencies?.runner ?? runLocalAgentTask;
    }
    async executeResumedTurn(runId, prompt, turn, runSignal, jobHandle) {
        const existing = this.tracker.get(runId, true);
        if (!existing || !existing.agent || !existing.threadId) {
            throw new PreparationRefused(`Cannot resume local agent run "${runId}": missing agent or threadId.`);
        }
        const localCfg = this.localConfig();
        const statuses = await this.discovery.probeAll(localCfg, { signal: runSignal });
        const chosenStatus = statuses.find(s => s.id === existing.agent);
        if (!chosenStatus?.command) {
            throw new PreparationRefused(`Local agent ${LOCAL_AGENT_LABELS[existing.agent]} has no executable path.`);
        }
        const effectiveCwd = existing.worktree?.status === 'active'
            ? existing.worktree.path
            : (existing.cwd ?? process.cwd());
        const effectiveAllowWrite = existing.worktree?.status === 'active'
            ? true
            : !existing.readOnly;
        const cliModel = existing.cliModel ?? existing.model ?? '';
        const cliEffort = existing.cliEffort ?? (existing.effort ?? undefined);
        const wrappedPrompt = effectiveAllowWrite
            ? prompt
            : `${READ_ONLY_BOUNDARY}\n\n${prompt}`;
        const label = `${LOCAL_AGENT_LABELS[existing.agent]} · ${existing.model ?? cliModel} (turn ${turn}) running…`;
        this.tracker.setPhase(runId, 'running', label, false);
        jobHandle?.updateProgress(label);
        jobHandle?.append(`▸ Resuming ${LOCAL_AGENT_LABELS[existing.agent]} (${existing.threadId}) turn ${turn}\n`, { channel: 'log' });
        const execution = await this.runner({
            agent: existing.agent,
            command: chosenStatus.command,
            cliModel,
            ...(cliEffort ? { cliEffort } : {}),
            prompt: wrappedPrompt,
            cwd: effectiveCwd,
            allowWrite: effectiveAllowWrite,
            timeoutMs: localCfg.timeoutSeconds * 1000,
            signal: runSignal,
            resumeThreadId: existing.threadId,
            turnIndex: turn,
            onEvent: event => {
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
                jobHandle?.updateProgress(truncateRunText(event.summary, 120));
                jobHandle?.append(formatStreamEventLog(event), { channel: 'log' });
            },
        });
        const latest = this.tracker.get(runId, false);
        const payload = JSON.parse(JSON.stringify({
            status: 'completed',
            runId,
            resumed: true,
            turn,
            ...(jobHandle ? { jobId: jobHandle.id } : {}),
            agent: existing.agent,
            agentLabel: LOCAL_AGENT_LABELS[existing.agent],
            model: existing.model ?? cliModel,
            effort: existing.effort ?? null,
            cliModel,
            category: existing.category,
            readOnly: !effectiveAllowWrite,
            ...(latest?.worktree ? { worktree: latest.worktree } : {}),
            durationMs: execution.durationMs,
            ...(execution.threadId ? { threadId: execution.threadId } : {}),
            ...(execution.usage ? { usage: execution.usage } : {}),
            response: execution.response,
        }));
        this.tracker.finish(runId, {
            phase: 'completed',
            phaseDetail: `Turn ${turn} completed in ${formatRunDuration(execution.durationMs)}`,
            durationMs: execution.durationMs,
            ...(execution.threadId ? { threadId: execution.threadId } : {}),
            ...(execution.usage ? { usage: execution.usage } : {}),
            response: execution.response,
        });
        jobHandle?.append(`✓ Turn ${turn} completed in ${formatRunDuration(execution.durationMs)}\n`, { channel: 'log' });
        return payload;
    }
    /** Resume an existing run asynchronously (used by the interactive right-sidebar UI composer). */
    async resumeRunFromUi(runId, prompt) {
        const existing = this.tracker.get(runId, false);
        if (!existing)
            return { ok: false, status: 404, error: 'Run not found' };
        if (isLocalAgentRunLive(existing.phase)) {
            return { ok: false, status: 409, error: 'Run is currently active' };
        }
        if (!canResumeLocalAgentRun(existing)) {
            return { ok: false, status: 400, error: 'This run cannot be resumed (missing threadId or worktree closed)' };
        }
        const prepared = this.tracker.prepareResume(runId, prompt);
        if (!prepared) {
            return { ok: false, status: 409, error: 'Run could not enter resumed state' };
        }
        const abort = new AbortController();
        const combinedSignal = AbortSignal.any([abort.signal, this.lifetime.signal]);
        let cancelledReason;
        this.tracker.setCancel(runId, (reason) => {
            if (cancelledReason === undefined)
                cancelledReason = reason ?? 'Stopped by user';
            abort.abort(new Error(cancelledReason));
        });
        void this.executeResumedTurn(runId, prompt, prepared.turn, combinedSignal).catch((err) => {
            const message = err instanceof Error ? err.message : String(err);
            this.tracker.finish(runId, {
                phase: cancelledReason !== undefined || abort.signal.aborted ? 'killed' : 'failed',
                phaseDetail: cancelledReason ?? truncateRunText(message, 140),
                error: message,
            });
        });
        return { ok: true, runId, turn: prepared.turn };
    }
    routeActions() {
        return {
            resume: (runId, prompt) => this.resumeRunFromUi(runId, prompt),
            diff: async (runId) => {
                const run = this.tracker.get(runId, false);
                if (!run)
                    return { ok: false, status: 404, error: 'Run not found' };
                if (!run.worktree)
                    return { ok: false, status: 400, error: 'Run does not use an isolated worktree' };
                try {
                    const diff = await getLocalAgentWorktreeDiff(runId, run.worktree);
                    return { ok: true, diff };
                }
                catch (err) {
                    return { ok: false, status: 500, error: err instanceof Error ? err.message : String(err) };
                }
            },
            merge: async (runId) => {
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
                    const result = await mergeLocalAgentWorktree(runId, run.worktree);
                    if (!result.ok) {
                        return {
                            ok: false,
                            status: result.conflict ? 409 : 500,
                            ...(result.conflict ? { conflict: true } : {}),
                            error: result.message,
                        };
                    }
                    const updatedWorktree = {
                        ...run.worktree,
                        status: 'merged',
                        mergedAt: Date.now(),
                        ...(result.commit ? { mergeCommit: result.commit } : {}),
                    };
                    const updated = this.tracker.updateWorktree(runId, updatedWorktree);
                    this.tracker.upsertTranscript(runId, {
                        id: `worktree-merged-${Date.now()}`,
                        kind: 'status',
                        at: Date.now(),
                        title: result.message,
                        ...(result.commit ? { detail: `commit: ${result.commit}` } : {}),
                        tone: 'success',
                    });
                    return { ok: true, result, ...(updated ? { run: updated } : {}) };
                }
                catch (err) {
                    return { ok: false, status: 500, error: err instanceof Error ? err.message : String(err) };
                }
            },
            discard: async (runId) => {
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
                    const updated = this.tracker.updateWorktree(runId, {
                        ...run.worktree,
                        status: 'discarded',
                        discardedAt: Date.now(),
                    });
                    this.tracker.upsertTranscript(runId, {
                        id: `worktree-discarded-${Date.now()}`,
                        kind: 'status',
                        at: Date.now(),
                        title: `Discarded worktree branch ${run.worktree.branch}`,
                        tone: 'warning',
                    });
                    return { ok: true, ...(updated ? { run: updated } : {}) };
                }
                catch (err) {
                    return { ok: false, status: 500, error: err instanceof Error ? err.message : String(err) };
                }
            },
        };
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
        this.registry.set(agent, []);
    }
    refresh(agent) {
        if (!this.access.root(agent)) {
            this.registry.set(agent, []);
            return;
        }
        const active = this.activeAgents();
        this.registry.set(agent, active.length > 0 ? [LOCAL_AGENT_DELEGATE_TOOL, LOCAL_AGENT_STATUS_TOOL] : []);
    }
    install() {
        this.ctx.effect(() => () => this.lifetime.abort(), 'teamRouter.localAgentsLifetime');
        const jsonOutput = {
            schema: { type: 'json' },
            render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
        };
        this.registry.register(defineTool({
            name: LOCAL_AGENT_STATUS_TOOL,
            description: 'Inspect local CLI agents (Codex / AGY): readiness, live available models, channel priority (dsh-first or local-first), write policy, and model exception rules.',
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
                        error: s.error ?? null,
                        models: s.models.map(m => ({ id: m.id, label: m.label, efforts: m.efforts, defaultEffort: m.defaultEffort ?? null })),
                    })),
                }));
            },
        }));
        this.registry.register(defineTool({
            name: LOCAL_AGENT_DELEGATE_TOOL,
            description: 'Delegate a self-contained task to a local CLI agent (Codex or AGY), or continue an existing local agent session via resume_run_id. Automatically selects the best model and effort from live CLI catalogs using saved exception rules, capability evidence, and optional reviewer approval unless overridden. Supports run_in_background for async execution and worktree: true for isolated Git branch edits with UI diff/merge.',
            parameters: {
                category: { type: 'string', required: true, description: 'Active task category ID (e.g. code-review, debugging, scout, deep, frontend-engineering).' },
                prompt: { type: 'string', required: true, description: 'Self-contained goal, scope, constraints, and acceptance criteria (or follow-up prompt when resume_run_id is provided).' },
                description: { type: 'string', required: true, description: 'Short task summary (up to 200 characters).' },
                workload: { type: 'string', enum: [...workloads], description: 'Workload kind for model ranking (defaults to repository-code).' },
                depth: { type: 'string', enum: ['routine', 'complex'], description: 'Reasoning complexity (defaults to routine).' },
                focus: { type: 'string', enum: [...focuses], description: 'Optional specific focus for model selection.' },
                agent: { type: 'string', enum: [...LOCAL_AGENT_IDS], description: 'Optional explicit local agent (codex or agy). Omit to auto-select across ready enabled local agents.' },
                model: { type: 'string', description: 'Optional one-time model override explicitly requested by the user.' },
                effort: { type: 'string', description: 'Optional one-time reasoning effort override explicitly requested by the user.' },
                cwd: { type: 'string', description: 'Optional working directory; defaults to the current session working directory.' },
                worktree: { type: 'boolean', description: 'Set true to run inside an isolated Git worktree branch (enables safe workspace edits with UI diff/merge/discard without touching the main working tree).' },
                resume_run_id: { type: 'string', description: 'Optional existing runId to continue in the same CLI thread/conversation instead of starting a new session.' },
                run_in_background: { type: 'boolean', description: 'Set true to run asynchronously as a DSH background job and return jobId immediately (collect with job_output, stop with job_kill).' },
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
                if (args.agent !== undefined && !isLocalAgentId(args.agent)) {
                    throw new PreparationRefused(`Unknown local agent "${String(args.agent)}". Expected: ${LOCAL_AGENT_IDS.join(', ')}.`);
                }
                const requestedAgent = args.agent;
                const requestedModel = typeof args.model === 'string' && args.model.trim() ? args.model.trim() : undefined;
                const requestedEffort = typeof args.effort === 'string' && args.effort.trim() ? args.effort.trim() : undefined;
                const explicitWorktree = typeof args.worktree === 'boolean' ? args.worktree : undefined;
                const writePolicy = effectiveLocalAgentWritePolicy(localCfg);
                const requestedWorktree = shouldAutoWorktree(writePolicy, cat.id, explicitWorktree);
                const autoWorktree = requestedWorktree && explicitWorktree !== true;
                const resumeRunId = typeof args.resume_run_id === 'string' && args.resume_run_id.trim()
                    ? args.resume_run_id.trim()
                    : undefined;
                const runInBackground = args.run_in_background === true;
                const scenario = scenarioSchema.parse({
                    workload: typeof args.workload === 'string' ? args.workload : 'repository-code',
                    depth: typeof args.depth === 'string' ? args.depth : 'routine',
                    ...(typeof args.focus === 'string' ? { focus: args.focus } : {}),
                });
                const priority = routing.preference ?? 'balanced';
                const baseCwd = resolveWorkingDirectory(this.ctx, caller, args.cwd);
                const jobs = getDshJobRegistry(this.ctx);
                if (runInBackground && !jobs) {
                    throw new PreparationRefused('Background execution requires DSH background jobs service (ctx.jobs), which is unavailable in this host.');
                }
                // Fast path: continue an existing local agent session via resume_run_id.
                if (resumeRunId) {
                    const existing = this.tracker.get(resumeRunId, false);
                    if (!existing) {
                        throw new PreparationRefused(`Cannot resume local agent run "${resumeRunId}": run not found.`);
                    }
                    if (isLocalAgentRunLive(existing.phase)) {
                        throw new PreparationRefused(`Cannot resume local agent run "${resumeRunId}": it is currently active.`);
                    }
                    if (!canResumeLocalAgentRun(existing)) {
                        throw new PreparationRefused(`Cannot resume local agent run "${resumeRunId}": missing threadId or its worktree is closed.`);
                    }
                    const prepared = this.tracker.prepareResume(resumeRunId, prompt);
                    if (!prepared) {
                        throw new PreparationRefused(`Failed to prepare resume for local agent run "${resumeRunId}".`);
                    }
                    const resumeTurn = prepared.turn;
                    if (runInBackground && jobs) {
                        const jobAbort = new AbortController();
                        const combinedSignal = AbortSignal.any([jobAbort.signal, this.lifetime.signal]);
                        let killedReason;
                        const jobId = jobs.start({
                            kind: LOCAL_AGENT_JOB_KIND,
                            label: `${existing.agentLabel ?? 'Local Agent'} · resume (turn ${resumeTurn}): ${truncateRunText(description, 80)}`,
                            owner: caller.id,
                            toolCall: { callId: String(exec.callId), rootCallId: String(exec.rootCallId) },
                            run: (jobHandle) => {
                                this.tracker.updateMeta(resumeRunId, { jobId: jobHandle.id });
                                const cancelFn = (reason) => {
                                    if (killedReason === undefined)
                                        killedReason = reason ?? 'Stopped';
                                    jobAbort.abort(new Error(killedReason));
                                };
                                this.tracker.setCancel(resumeRunId, (reason) => {
                                    try {
                                        jobs.kill(jobHandle.id, caller.id, reason ?? 'Stopped from UI');
                                    }
                                    catch {
                                        cancelFn(reason);
                                    }
                                });
                                const done = this.executeResumedTurn(resumeRunId, prompt, resumeTurn, combinedSignal, jobHandle).then((payload) => ({
                                    status: 'completed',
                                    detail: `${existing.agentLabel ?? 'Local Agent'} · turn ${resumeTurn}`,
                                    result: JSON.stringify(payload),
                                }), (err) => {
                                    const message = err instanceof Error ? err.message : String(err);
                                    const isKilled = killedReason !== undefined || jobAbort.signal.aborted;
                                    this.tracker.finish(resumeRunId, {
                                        phase: isKilled ? 'killed' : 'failed',
                                        phaseDetail: isKilled ? (killedReason ?? 'Stopped') : truncateRunText(message, 140),
                                        error: message,
                                    });
                                    return isKilled
                                        ? { status: 'killed', detail: killedReason ?? 'Stopped' }
                                        : { status: 'failed', detail: truncateRunText(message, 180) };
                                });
                                return { cancel: cancelFn, done };
                            },
                        });
                        return JSON.parse(JSON.stringify({
                            status: 'background',
                            resumed: true,
                            turn: resumeTurn,
                            jobId,
                            runId: resumeRunId,
                            category: existing.category,
                            description,
                            readOnly: existing.readOnly,
                            ...(existing.worktree ? { worktree: existing.worktree } : {}),
                            ...(existing.agent ? { agent: existing.agent, agentLabel: existing.agentLabel ?? LOCAL_AGENT_LABELS[existing.agent] } : {}),
                        }));
                    }
                    const runAbort = new AbortController();
                    const combinedSignal = AbortSignal.any([exec.signal, this.lifetime.signal, runAbort.signal]);
                    let cancelledReason;
                    this.tracker.setCancel(resumeRunId, (reason) => {
                        if (cancelledReason === undefined)
                            cancelledReason = reason ?? 'Stopped';
                        runAbort.abort(new Error(cancelledReason));
                    });
                    try {
                        return await this.executeResumedTurn(resumeRunId, prompt, resumeTurn, combinedSignal);
                    }
                    catch (err) {
                        const message = err instanceof Error ? err.message : String(err);
                        this.tracker.finish(resumeRunId, {
                            phase: cancelledReason !== undefined || runAbort.signal.aborted ? 'killed' : 'failed',
                            phaseDetail: cancelledReason ?? truncateRunText(message, 140),
                            error: message,
                        });
                        throw err;
                    }
                }
                const initialAllowWrite = requestedWorktree ? true : writePolicy === 'workspace-write';
                const categoryPrompt = buildCategoryPrompt(cat, prompt);
                const runId = this.tracker.start({
                    sessionId: String(caller.id),
                    callId: String(exec.callId),
                    background: runInBackground,
                    category: cat.id,
                    description,
                    prompt,
                    readOnly: !initialAllowWrite,
                    cwd: baseCwd,
                    ...(requestedAgent ? { agent: requestedAgent, agentLabel: LOCAL_AGENT_LABELS[requestedAgent] } : {}),
                    ...(requestedModel ? { model: requestedModel } : {}),
                    ...(requestedEffort ? { effort: requestedEffort } : {}),
                });
                // Core execution pipeline shared across foreground, job-backed foreground, and background modes.
                const executePipeline = async (runSignal, jobHandle) => {
                    const logJob = (line) => {
                        jobHandle?.append(line, { channel: 'log' });
                    };
                    const setProgress = (line) => {
                        jobHandle?.updateProgress(line);
                    };
                    let effectiveCwd = baseCwd;
                    let useWorktree = requestedWorktree;
                    let effectiveAllowWrite = initialAllowWrite;
                    let worktreeInfo;
                    if (useWorktree) {
                        const wtLabel = 'Creating isolated Git worktree…';
                        this.tracker.setPhase(runId, 'selecting', wtLabel, false);
                        setProgress(wtLabel);
                        logJob(`▸ ${wtLabel}\n`);
                        try {
                            worktreeInfo = await createLocalAgentWorktree(baseCwd, runId, this.worktreeBaseDir);
                            effectiveCwd = worktreeInfo.path;
                            this.tracker.updateMeta(runId, { cwd: effectiveCwd, worktree: worktreeInfo });
                            this.tracker.upsertTranscript(runId, {
                                id: 'worktree-created',
                                kind: 'status',
                                at: Date.now(),
                                title: `Isolated Git worktree ready (${worktreeInfo.branch})`,
                                detail: worktreeInfo.path,
                                tone: 'info',
                            });
                            logJob(`▸ Worktree branch ${worktreeInfo.branch} @ ${worktreeInfo.path}\n`);
                        }
                        catch (err) {
                            const reason = err instanceof Error ? err.message : String(err);
                            if (autoWorktree && /requires a Git repository/i.test(reason)) {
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
                                logJob(`▸ Auto-worktree skipped (${baseCwd} is not a Git repo); falling back to read-only\n`);
                            }
                            else {
                                throw err;
                            }
                        }
                    }
                    const fullPrompt = useWorktree
                        ? `${WORKTREE_BOUNDARY}\n\n${categoryPrompt}`
                        : (effectiveAllowWrite ? categoryPrompt : `${READ_ONLY_BOUNDARY}\n\n${categoryPrompt}`);
                    setProgress('Probing local CLI agents…');
                    logJob(`▸ Task: ${description} [${cat.id} · ${useWorktree ? 'worktree' : effectiveAllowWrite ? 'workspace-write' : 'read-only'}]\n`);
                    logJob('▸ Probing local CLI agents & selecting model…\n');
                    const statuses = await this.discovery.probeAll(localCfg, { signal: runSignal });
                    const selection = selectLocalAgentTarget(localCfg, statuses, {
                        ...(requestedAgent ? { agent: requestedAgent } : {}),
                        category: cat.id,
                        scenario,
                        priority,
                        ...(requestedModel ? { requestedModel } : {}),
                        ...(requestedEffort ? { requestedEffort } : {}),
                    });
                    let finalAgent = selection.agent;
                    let finalModel = selection.model;
                    let finalEffort = selection.effort;
                    let finalCliModel = selection.cliModel;
                    let finalCliEffort = selection.cliEffort;
                    let reviewInfo = { status: 'not-configured' };
                    this.tracker.updateMeta(runId, {
                        agent: finalAgent,
                        agentLabel: LOCAL_AGENT_LABELS[finalAgent],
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
                        setProgress(reviewLabel);
                        logJob(`▸ ${reviewLabel}\n`);
                        try {
                            const outcome = await reviewShortlist(this.ctx, reviewer, selection.candidates, categoryForRank, scenario, priority, runSignal);
                            const chosenRef = selection.candidateMap.get(tupleKey(outcome.candidate.card));
                            if (chosenRef) {
                                const inv = resolveCliModelInvocation(chosenRef.entry, chosenRef.effort);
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
                            const verdictLine = `Review ${verdict}: ${LOCAL_AGENT_LABELS[finalAgent]} · ${finalModel}${finalEffort ? ` (${finalEffort})` : ''}`;
                            this.tracker.upsertTranscript(runId, {
                                id: 'phase-reviewing',
                                kind: 'status',
                                at: Date.now(),
                                title: verdictLine,
                                detail: `reviewer: ${reviewer.provider}/${reviewer.model}`,
                                tone: 'success',
                            });
                            logJob(`▸ ${verdictLine}\n`);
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
                                title: `Review fallback (${LOCAL_AGENT_LABELS[finalAgent]} · ${finalModel})`,
                                detail: reason,
                                tone: 'warning',
                            });
                            logJob(`▸ Review fallback (${reason}); keeping ${LOCAL_AGENT_LABELS[finalAgent]} · ${finalModel}\n`);
                        }
                    }
                    this.tracker.updateMeta(runId, {
                        agent: finalAgent,
                        agentLabel: LOCAL_AGENT_LABELS[finalAgent],
                        model: finalModel,
                        effort: finalEffort ?? null,
                        cliModel: finalCliModel,
                        ...(finalCliEffort ? { cliEffort: finalCliEffort } : {}),
                        selectionMode: selection.selectionMode,
                        review: reviewInfo,
                    });
                    const chosenStatus = statuses.find(s => s.id === finalAgent);
                    if (!chosenStatus?.command) {
                        throw new PreparationRefused(`Resolved local agent ${LOCAL_AGENT_LABELS[finalAgent]} has no executable path.`);
                    }
                    const runningLabel = `${LOCAL_AGENT_LABELS[finalAgent]} · ${finalModel}${finalEffort ? ` (${finalEffort})` : ''} running…`;
                    this.tracker.setPhase(runId, 'running', runningLabel);
                    setProgress(runningLabel);
                    logJob(`▸ Launching ${LOCAL_AGENT_LABELS[finalAgent]} (${finalCliModel}${finalCliEffort ? ` · ${finalCliEffort}` : ''})\n`);
                    const execution = await this.runner({
                        agent: finalAgent,
                        command: chosenStatus.command,
                        cliModel: finalCliModel,
                        ...(finalCliEffort ? { cliEffort: finalCliEffort } : {}),
                        prompt: fullPrompt,
                        cwd: effectiveCwd,
                        allowWrite: effectiveAllowWrite,
                        timeoutMs: localCfg.timeoutSeconds * 1000,
                        signal: runSignal,
                        turnIndex: 1,
                        onEvent: event => {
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
                            setProgress(truncateRunText(event.summary, 120));
                            logJob(formatStreamEventLog(event));
                        },
                    });
                    const payload = JSON.parse(JSON.stringify({
                        status: 'completed',
                        runId,
                        ...(jobHandle ? { jobId: jobHandle.id } : {}),
                        agent: finalAgent,
                        agentLabel: LOCAL_AGENT_LABELS[finalAgent],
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
                        response: execution.response,
                    }));
                    this.tracker.finish(runId, {
                        phase: 'completed',
                        phaseDetail: `Completed in ${formatRunDuration(execution.durationMs)}`,
                        durationMs: execution.durationMs,
                        ...(execution.threadId ? { threadId: execution.threadId } : {}),
                        ...(execution.usage ? { usage: execution.usage } : {}),
                        response: execution.response,
                    });
                    logJob(`✓ Completed in ${formatRunDuration(execution.durationMs)}\n`);
                    return payload;
                };
                // Helper to start a DSH job wrapping executePipeline.
                const startAsJob = (jobRegistry) => {
                    const jobAbort = new AbortController();
                    const combinedSignal = AbortSignal.any([jobAbort.signal, this.lifetime.signal]);
                    let finalPayload;
                    let finalError;
                    let killedReason;
                    const labelPrefix = requestedAgent ? LOCAL_AGENT_LABELS[requestedAgent] : 'Local Agent';
                    const jobLabel = `${labelPrefix} · ${cat.id}: ${truncateRunText(description, 90)}`;
                    const jobId = jobRegistry.start({
                        kind: LOCAL_AGENT_JOB_KIND,
                        label: jobLabel,
                        owner: caller.id,
                        toolCall: { callId: String(exec.callId), rootCallId: String(exec.rootCallId) },
                        run: (jobHandle) => {
                            this.tracker.updateMeta(runId, { jobId: jobHandle.id });
                            const cancelFn = (reason) => {
                                if (killedReason === undefined)
                                    killedReason = reason ?? 'Stopped';
                                jobAbort.abort(new Error(killedReason));
                            };
                            this.tracker.setCancel(runId, (reason) => {
                                try {
                                    jobRegistry.kill(jobHandle.id, caller.id, reason ?? 'Stopped from UI');
                                }
                                catch {
                                    cancelFn(reason);
                                }
                            });
                            const done = executePipeline(combinedSignal, jobHandle).then((payload) => {
                                finalPayload = payload;
                                const agentLbl = typeof payload.agentLabel === 'string' ? payload.agentLabel : labelPrefix;
                                const mdl = typeof payload.model === 'string' ? payload.model : '';
                                const dur = typeof payload.durationMs === 'number' ? formatRunDuration(payload.durationMs) : '';
                                return {
                                    status: 'completed',
                                    detail: [agentLbl, mdl, dur].filter(Boolean).join(' · '),
                                    result: JSON.stringify(payload),
                                };
                            }, (err) => {
                                finalError = err;
                                const message = err instanceof Error ? err.message : String(err);
                                if (killedReason !== undefined || jobAbort.signal.aborted) {
                                    const reason = killedReason ?? 'Stopped';
                                    this.tracker.finish(runId, {
                                        phase: 'killed',
                                        phaseDetail: reason,
                                        error: message,
                                    });
                                    jobHandle.append(`■ Stopped: ${reason}\n`, { channel: 'log' });
                                    return { status: 'killed', detail: reason };
                                }
                                this.tracker.finish(runId, {
                                    phase: 'failed',
                                    phaseDetail: truncateRunText(message, 140),
                                    error: message,
                                });
                                jobHandle.append(`✖ Failed: ${message}\n`, { channel: 'log' });
                                return { status: 'failed', detail: truncateRunText(message, 180) };
                            });
                            return {
                                cancel: cancelFn,
                                done,
                            };
                        },
                    });
                    return {
                        jobId,
                        getResult: () => finalPayload,
                        getError: () => finalError,
                        wasKilled: () => killedReason,
                    };
                };
                // 1) Explicit background dispatch: return jobId immediately while live progress streams.
                if (runInBackground && jobs) {
                    const started = startAsJob(jobs);
                    return JSON.parse(JSON.stringify({
                        status: 'background',
                        jobId: started.jobId,
                        runId,
                        category: cat.id,
                        description,
                        readOnly: !initialAllowWrite,
                        ...(requestedWorktree ? { worktreeRequested: true } : {}),
                        ...(requestedAgent ? { agent: requestedAgent, agentLabel: LOCAL_AGENT_LABELS[requestedAgent] } : {}),
                    }));
                }
                // 2) Foreground dispatch with DSH job visibility (live in Jobs & Local Agents panels, killable from UI).
                if (jobs) {
                    let started;
                    try {
                        started = startAsJob(jobs);
                    }
                    catch {
                        // Admission refused (e.g., job limit or unattached controller) — fall back cleanly to direct execution.
                    }
                    if (started) {
                        const waitTimeoutMs = Math.max(localCfg.timeoutSeconds * 1000 + 30_000, 60_000);
                        try {
                            const view = await jobs.wait(started.jobId, waitTimeoutMs, caller.id, exec.signal);
                            if (view.status !== 'running' && view.status !== 'stopping') {
                                try {
                                    jobs.remove(started.jobId, caller.id);
                                }
                                catch { /* already removed */ }
                            }
                        }
                        catch (waitErr) {
                            // Caller aborted the foreground tool call — stop the underlying job cleanly.
                            try {
                                jobs.kill(started.jobId, caller.id, 'Tool call aborted');
                                const settled = await jobs.wait(started.jobId, 10_000, caller.id);
                                if (settled.status !== 'running' && settled.status !== 'stopping') {
                                    try {
                                        jobs.remove(started.jobId, caller.id);
                                    }
                                    catch { /* ignore */ }
                                }
                            }
                            catch { /* ignore teardown wait failures */ }
                            throw waitErr;
                        }
                        const payload = started.getResult();
                        if (payload)
                            return payload;
                        const err = started.getError();
                        if (err instanceof Error)
                            throw err;
                        const killed = started.wasKilled();
                        throw new Error(killed ? `Local agent stopped: ${killed}` : 'Local agent execution failed');
                    }
                }
                // 3) Direct foreground fallback when ctx.jobs is unavailable (e.g. unit tests or minimal hosts).
                const runAbort = new AbortController();
                const combinedSignal = AbortSignal.any([exec.signal, this.lifetime.signal, runAbort.signal]);
                let cancelledReason;
                this.tracker.setCancel(runId, (reason) => {
                    cancelledReason = reason ?? 'Stopped';
                    runAbort.abort(new Error(cancelledReason));
                });
                try {
                    return await executePipeline(combinedSignal);
                }
                catch (err) {
                    const message = err instanceof Error ? err.message : String(err);
                    this.tracker.finish(runId, {
                        phase: cancelledReason !== undefined || runAbort.signal.aborted ? 'killed' : 'failed',
                        phaseDetail: cancelledReason ?? truncateRunText(message, 140),
                        error: message,
                    });
                    throw err;
                }
            },
        }));
        this.ctx.tools.include(this.registry);
    }
}
//# sourceMappingURL=local-agent-tools.js.map