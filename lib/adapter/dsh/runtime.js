import { installOctopusCommand } from "./octopus-command.js";
import { formatAgyStatusReport } from "../engines/agy/runtime/doctor.js";
import { createAgyAcpEngine } from "../engines/agy/engine.js";
import { createEmbeddedAgyAdapter } from "../agents/agy-adapter.js";
import { createCodexAdapter } from "../agents/codex-adapter.js";
import { AgentAdapterRegistry } from "../agents/registry.js";
/**
 * DSH host adapter: the ONLY place that wires routing onto DSH runtime services.
 * Every host touchpoint used here is inventoried in docs/ARCHITECTURE.md (T1–T15).
 * Host-agnostic rules (validation, prompts, outcome mapping) live in core/.
 */
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { SessionId } from '@deepseek-ai/dsh-session';
import { createUserMessage, ReasoningEffortId } from '@deepseek-ai/dsh-llm';
import { parentAgentOptionsForDelegation } from '@deepseek-ai/dsh-subagent';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { NativeTeams } from "./native-team.js";
import { ReviewedDispatcher, REVIEWED_HINT, SMART_TOOL } from "./reviewed-dispatch.js";
import { alpha4Coverage } from "./reviewed-coverage.js";
import { installActivationPreflight } from "./activation-preflight.js";
import { installReviewedReadiness } from "./reviewed-readiness.js";
import { installLocalAgentStatusRoute } from "./local-agent-discovery.js";
import { installLocalAgentRunRoutes } from "./local-agent-tracker.js";
import { LocalAgentTools } from "./local-agent-tools.js";
import { buildLocalAgentsGuidance, effectiveLocalAgentWritePolicy, effectiveLocalAgentsConfig } from "../../core/local-agents.js";
import { Config, installConfigValidation, readRoutingConfig } from "./config.js";
import { resolveActiveCategory, resolveActiveRegistry } from "../../core/active-registry.js";
import { DIAGNOSTICS, buildCategoryPrompt, outcomeState, validateDelegateArgs } from "../../core/delegation.js";
import { REMINDER_REFRESH_TURNS, REMINDER_SOURCE, SMART_REMINDER_REFRESH_TURNS, buildNativeSubagentGuidance, buildNativeSubagentReminder, buildSmartSubagentGuidance, buildSmartSubagentReminder, buildTeamFallbackGuidance, shouldEmitNativeSubagentReminder, validateNativeSubagentCall } from "../../core/native-subagent.js";
import { liveAuthorization, assertAuthorizedRoute } from "./authorization.js";
import { ExecutionStore, policyDigest } from "../../core/execution-store.js";
import { acceptedReceipt, DispatchReceiptError, PreparationRefused, receiptError } from "../../core/dispatch-receipt.js";
import { TeamTasks, boundTaskBrief } from "./team-task.js";
import { ToolReceipts } from "./tool-receipts.js";
export { Config } from "./config.js";
export const name = 'team-router';
export const inject = ['agents', 'agentTeams', 'subagents', 'tools', 'llm'];
const NATIVE_SUBAGENT_TOOL = 'subagent';
const READ_WINDOW_GUIDANCE = 'When reading a file for context, omit `limit` by default; `read` returns up to 2000 lines. For larger files, read 250–500 lines or more per call instead of paging in 30–80-line slices. Use a smaller range for a known, specific target.';
// Just before the deployment persona suffix on the supported host; use the
// same late placement if the host cannot look up its suffix order.
const FALLBACK_SECTION_ORDER = 10_199;
function visibleReminderHistory(agent) {
    try {
        return agent.session.deriveMessages().map(({ role, source, content }) => {
            const block = source.kind === REMINDER_SOURCE && content.length === 1 ? content[0] : undefined;
            return { role, sourceKind: source.kind, ...(block?.type === 'text' ? { text: block.text } : {}) };
        });
    }
    catch {
        return [];
    } // Missing/unreadable history must not suppress an otherwise eligible reminder.
}
function toolSupportsModelSelection(definition) {
    const properties = definition?.parameters?.properties;
    if (typeof properties !== 'object' || properties === null)
        return false;
    return Object.hasOwn(properties, 'provider') && Object.hasOwn(properties, 'model');
}
function requireActiveCategory(registry, id) {
    const category = resolveActiveCategory(registry, id);
    if (category)
        return category;
    const activeIds = registry.entries.map(entry => entry.id);
    throw receiptError('not_started', activeIds.length === 0
        ? 'No active routing categories. Enable at least one category in Team Router settings first.'
        : `Requested category is inactive or unknown. Active category IDs: ${activeIds.join(', ')}. Check team_route_status for current routing.`);
}
const modelTuple = ({ provider, model, reasoningEffort }) => [provider, model, reasoningEffort];
function parentModelDigest(agent, options) {
    const current = agent.model?.current();
    // Native delegation uses the last request tuple, but a live selection can also
    // change during preflight before the parent has dispatched another request.
    return policyDigest([modelTuple(options), current === undefined ? null : modelTuple(current)]);
}
function teamReceiptFailure(cause, witness) {
    if (cause instanceof DispatchReceiptError)
        return cause;
    if (witness.name)
        return receiptError('accepted_with_error', 'Team dispatch failed after native acceptance.', { ...witness, cause });
    if (witness.executionId)
        return receiptError('unconfirmed', 'The native submission did not return a confirmed activation.', { ...witness, cause });
    return receiptError('not_started', cause instanceof PreparationRefused ? cause.message
        : 'Could not verify the Team caller, delegation arguments, model configuration or execution audit.', { cause });
}
export class TeamRouter {
    agyEngine;
    teams;
    store;
    tasks;
    ownedTeamTools = new WeakMap();
    registrations = new Map();
    active = new Map();
    stopped = false;
    reviewed;
    localAgents;
    ctx;
    configuration;
    constructor(ctx, configuration, dependencies) {
        this.ctx = ctx;
        this.configuration = configuration;
        this.teams = new NativeTeams(ctx);
        const stateDir = configuration.stateDir === undefined
            ? join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'storages', 'team-router')
            : resolve(configuration.stateDir);
        this.agyEngine = createAgyAcpEngine(ctx, configuration.agyAcp, configuration.stateDir);
        this.store = new ExecutionStore(stateDir);
        this.tasks = new TeamTasks(ctx, this.store);
        const effectiveCoverage = dependencies?.coverage ?? alpha4Coverage(ctx);
        this.reviewed = new ReviewedDispatcher(ctx, { config: () => readRoutingConfig(configuration), root: a => this.isLiveRoot(a),
            teamLead: a => this.teams.tryMembership(a)?.role === 'lead', teamTool: a => this.ownedTeamTools.get(a), grants: () => liveAuthorization(ctx),
            checkTeamTask: (a, id, revision) => { this.caller(a, true); return this.tasks.check(a, id, revision).revision; },
        }, effectiveCoverage, dependencies?.cards);
        this.localAgents = new LocalAgentTools(ctx, {
            config: () => readRoutingConfig(configuration),
            root: a => this.isLiveRoot(a),
        }, {
            adapterRegistry: dependencies?.adapterRegistry ?? dependencies?.localAgentDiscovery?.adapterRegistry ?? new AgentAdapterRegistry([createCodexAdapter(), createEmbeddedAgyAdapter(this.agyEngine)]),
            ...(dependencies?.adapters ? { adapters: dependencies.adapters } : {}),
            stateDir,
            policy: configuration.localAgentExecution,
            coverage: effectiveCoverage,
            ...(dependencies?.localAgentDiscovery ? { discovery: dependencies.localAgentDiscovery } : {}),
            ...(dependencies?.localAgentRunner ? { runner: dependencies.localAgentRunner } : {}),
        });
    }
    caller(agent, leadOnly = false) {
        if (this.stopped || agent === undefined)
            throw new PreparationRefused('A live native Agent Teams caller is required');
        const membership = this.teams.tryMembership(agent);
        if (membership === undefined)
            throw new PreparationRefused('Caller is not a live native Agent Teams member');
        if (leadOnly && membership.role !== 'lead')
            throw new PreparationRefused('Only the Team Lead may delegate or cancel routed tasks');
        return membership;
    }
    async preflight(options, signal) {
        if (!options.provider || !options.model)
            throw receiptError('not_started', 'The selected native target has no complete provider/model route');
        const timeout = AbortSignal.timeout(5000);
        const checkSignal = AbortSignal.any([signal, timeout]);
        let abort;
        try {
            await Promise.race([
                (async () => {
                    const models = await this.ctx.llm.listModels(options.provider);
                    checkSignal.throwIfAborted();
                    if (!models.some(model => model.id === options.model))
                        throw receiptError('not_started', 'The configured model is not advertised by its provider; review the category settings');
                    await this.ctx.llm.resolveCallConfig({ provider: options.provider, model: options.model,
                        ...(options.reasoningEffort === undefined ? {} : { reasoningEffort: options.reasoningEffort }) }, checkSignal);
                })(),
                new Promise((_resolve, reject) => {
                    abort = () => reject(receiptError('not_started', signal.aborted ? 'Routing preparation cancelled' : 'Model catalog preflight timed out'));
                    if (checkSignal.aborted)
                        abort();
                    else
                        checkSignal.addEventListener('abort', abort, { once: true });
                }),
            ]);
        }
        finally {
            if (abort)
                checkSignal.removeEventListener('abort', abort);
        }
    }
    async delegate(agent, args, signal, witness, reviewed) {
        const membership = this.caller(agent, true);
        const registry = resolveActiveRegistry(readRoutingConfig(this.configuration));
        const category = requireActiveCategory(registry, args?.category);
        validateDelegateArgs(args);
        const { config, configDigest } = registry;
        const requiresManaged = Boolean(config.reviewed) || (Boolean(config.smart) && category.bindingSource === 'default');
        if (requiresManaged && !reviewed)
            throw receiptError('not_started', `Managed Team delegation must enter via ${config.smart ? SMART_TOOL : 'reviewed_subagent'}`);
        if (!config.reviewed && !config.smart && reviewed)
            throw receiptError('not_started', 'Managed Team delegation is not enabled');
        const initialTask = args.taskId === undefined ? undefined : this.tasks.check(agent, args.taskId);
        const target = reviewed?.target ?? category.effectiveTarget;
        const provider = this.ctx.subagents.getProvider('spawn');
        if (!provider?.prepareContinuable || !provider.capabilities.agentOptions || !provider.capabilities.depthLimit) {
            throw receiptError('not_started', 'The native spawn provider with model selection and depth enforcement is required');
        }
        const parentOptions = parentAgentOptionsForDelegation(agent);
        const parentDigest = parentModelDigest(agent, parentOptions);
        const options = target.mode === 'inherit' ? { ...parentOptions } : {
            provider: target.provider, model: target.model,
            reasoningEffort: target.reasoningEffort === undefined ? undefined : ReasoningEffortId(target.reasoningEffort),
        };
        if (target.mode === 'explicit')
            assertAuthorizedRoute(liveAuthorization(this.ctx), parentOptions, target);
        await this.preflight(options, signal);
        if (reviewed?.revalidate)
            await reviewed.revalidate(signal);
        signal.throwIfAborted();
        if (this.caller(agent, true).root !== membership.root)
            throw receiptError('not_started', 'Team identity changed during routing preparation');
        const currentRegistry = resolveActiveRegistry(readRoutingConfig(this.configuration));
        requireActiveCategory(currentRegistry, category.id);
        const currentParent = parentAgentOptionsForDelegation(agent);
        if (currentRegistry.configDigest !== configDigest || parentModelDigest(agent, currentParent) !== parentDigest) {
            throw receiptError('not_started', 'Routing configuration or inherited model changed before submission; inspect settings first');
        }
        if (this.ctx.subagents.getProvider('spawn') !== provider)
            throw receiptError('not_started', 'Native spawn provider changed during preparation');
        reviewed?.check();
        // Recheck authorization after metadata I/O, then submit without another await.
        if (target.mode === 'explicit')
            assertAuthorizedRoute(liveAuthorization(this.ctx), currentParent, target);
        const maxDepth = this.ctx.subagents.resolveMaxDepth(undefined);
        const teamId = String(membership.id);
        // No awaits between this board+audit re-read, durable reservation and native
        // submission. Concurrent calls in this Host cannot both reserve the same task.
        const task = initialTask && this.tasks.check(agent, initialTask.id, initialTask.revision);
        const prompt = buildCategoryPrompt(category, task ? `${boundTaskBrief(task)}\n\n${args.prompt}` : args.prompt);
        const record = this.store.begin(teamId, {
            categoryId: category.id, categoryNameAtStart: category.nameEn, categoryOrigin: category.origin,
            source: config.smart ? (category.bindingSource === 'category' ? 'category' : 'smart-pool') : config.reviewed?.useAutomaticPool ? 'automatic-pool' : category.bindingSource, target, policyDigest: configDigest,
            ...(task ? { task: { id: task.id, revision: task.revision, writeScopes: task.writeScopes } } : {}),
        }, config.historyLimit);
        let activation;
        try {
            reviewed?.entering();
            witness.executionId = record.id;
            activation = await this.ctx.subagents.startActivation({
                provider: 'spawn', parent: agent, label: args.description,
                // A correlation ID the Lead can inspect even if the Host never returns a
                // receipt. Requesting it is not evidence that the child exists or ran.
                ...(task ? { childId: SessionId(record.id) } : {}),
                ...(args.name === undefined ? {} : { name: args.name }),
                ...(maxDepth === undefined ? {} : { maxDepth }),
                agentOptions: options,
                prompt: [{ type: 'text', text: prompt }],
                signal, delivery: 'parent',
            });
        }
        catch (error) {
            // rc.3 can reject after inbox admission if activation publication fails;
            // even cleanup failure is only logged by the manager. Never claim no effects.
            try {
                this.store.update(teamId, record.id, { state: 'unknown', diagnostic: DIAGNOSTICS.uncertainStartup }, config.historyLimit);
            }
            catch {
                this.ctx.logger.warn(`Could not persist uncertain startup for ${record.id}`);
            }
            throw receiptError('unconfirmed', DIAGNOSTICS.uncertainStartup, { executionId: record.id, cause: error });
        }
        witness.name = activation.name;
        reviewed?.accepted(activation.name, record.id, task ? { taskId: task.id, taskRevision: task.revision } : undefined);
        const running = { teamId, id: record.id, activation, historyLimit: config.historyLimit };
        this.active.set(record.id, running);
        const executor = { childId: String(activation.childId), name: activation.name };
        void activation.result.then(result => {
            this.store.update(teamId, record.id, {
                ...executor,
                state: outcomeState(result.stopReason),
                stopReason: result.stopReason,
            }, config.historyLimit);
        }, () => {
            this.store.update(teamId, record.id, { ...executor, state: 'unknown', diagnostic: DIAGNOSTICS.unknownOutcome }, config.historyLimit);
        }).catch(() => {
            this.ctx.logger.warn(`Could not persist routing outcome for ${record.id}; inspect the native child outcome`);
        }).finally(() => { this.active.delete(record.id); });
        // Observe completion before any fallible post-start persistence or teardown.
        try {
            this.store.update(teamId, record.id, { ...executor, state: 'running' }, config.historyLimit);
        }
        catch (error) {
            try {
                await activation.dispose();
            }
            catch {
                throw receiptError('accepted_with_error', 'Audit write failed; child cleanup is unconfirmed. Inspect the native child and partial effects.', { name: activation.name, executionId: record.id, cause: error });
            }
            throw receiptError('accepted_with_error', 'Audit write failed; managed teardown finished. Inspect partial effects.', { name: activation.name, executionId: record.id, cause: error });
        }
        return { kind: 'activation', ...acceptedReceipt(activation.name), executionId: record.id, category: category.id, target,
            ...(task ? { taskId: task.id, taskRevision: task.revision } : {}) };
    }
    install(agent) {
        if (this.stopped)
            return;
        this.reviewed.refresh(agent);
        this.localAgents.refresh(agent);
        const membership = this.teams.tryMembership(agent);
        if (this.registrations.has(agent)) {
            if (membership && (membership.role === 'lead') === this.ownedTeamTools.has(agent))
                return;
            this.release(agent);
        }
        if (!membership)
            return;
        const disposers = [];
        this.registrations.set(agent, disposers);
        const output = { schema: { type: 'json' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }] };
        const caller = (candidate, leadOnly = false) => {
            if (candidate !== agent)
                throw new PreparationRefused('Routing tool caller does not match its registered Agent');
            this.caller(candidate, leadOnly);
            return candidate;
        };
        disposers.push(agent.ctx.tools.register(defineTool({
            name: 'team_route_status', description: 'Inspect a Team task or execution by ID: current board owner is separate from the worker on that attempt. Omit IDs for routing settings, categories and execution history. Does not start tasks.',
            parameters: { taskId: { type: 'string', description: 'Native Team board ID, e.g. task-1; reports its latest retained attempt.' },
                executionId: { type: 'string', description: 'Execution ID from a Team dispatch. If both IDs are given, they must match.' } }, output,
            execute: async (args, exec) => {
                const current = caller(exec.agent);
                const membership = this.caller(current);
                if (args.taskId !== undefined || args.executionId !== undefined)
                    return this.tasks.status(current, String(membership.id), args);
                const registry = resolveActiveRegistry(readRoutingConfig(this.configuration));
                // Normalize optional audit fields to the tool's JSON-only wire contract.
                return JSON.parse(JSON.stringify({
                    teamId: String(membership.id), routing: registry.config,
                    categories: registry.entries.map(entry => ({
                        id: entry.id, origin: entry.origin, group: entry.group, name: entry.nameEn, purpose: entry.purposeEn,
                        proactive: entry.proactive, ...(registry.config.reviewed?.useAutomaticPool || (registry.config.smart && entry.bindingSource === 'default')
                            ? { source: registry.config.smart ? 'smart-pool' : 'automatic-pool', target: null, savedSource: entry.bindingSource, savedTarget: entry.effectiveTarget }
                            : { source: entry.bindingSource, target: entry.effectiveTarget }),
                    })),
                    executions: this.store.list(String(membership.id)).map(record => {
                        const active = this.active.get(record.id);
                        const child = active ? this.ctx.agents.get(active.activation.childId) : undefined;
                        const actual = child?.session.requestHeader()?.config;
                        return { ...record, actualModel: actual === undefined ? null : {
                                provider: actual.provider, model: actual.model,
                                ...(actual.reasoningEffort === undefined ? {} : { reasoningEffort: actual.reasoningEffort }),
                            } };
                    }),
                }));
            },
        })));
        if (membership.role !== 'lead')
            return;
        const receipts = new ToolReceipts();
        const delegateTool = defineTool({
            name: 'team_route_delegate',
            description: 'Delegate a self-contained task using one active category. Choose by the main deliverable. In managed smart mode use smart_subagent; in strict reviewed mode use reviewed_subagent. Use team_route_status for live settings and existing executions.',
            parameters: {
                category: { type: 'string', required: true, description: 'Active category ID. Read team_route_status for the current active category list.' },
                prompt: { type: 'string', required: true, description: 'Self-contained goal, scope, constraints and acceptance criteria. The child does not inherit conversation history.' },
                description: { type: 'string', required: true, description: 'Short user-facing task title displayed in the UI (at most 200 characters). Write it in the user\'s conversation language (e.g., concise Simplified Chinese when conversing in Chinese), plain and readable.' },
                name: { type: 'string', description: 'Optional native child name; lowercase words joined by hyphens, not lead.' },
                taskId: { type: 'string', description: 'Optional existing Team task ID (e.g. task-1). Checks ownership, readiness and advisory write overlaps before starting.' },
            }, output,
            finalizeContent: receipts.finalizeContent,
            isConcurrencySafe: () => true,
            execute: async (args, exec) => {
                const binding = this.reviewed.takeTeamBinding(exec);
                const witness = {};
                try {
                    const result = await this.delegate(caller(exec.agent, true), args, exec.signal, witness, binding);
                    receipts.set(exec, { name: result.name, executionId: result.executionId });
                    return result;
                }
                catch (cause) {
                    const failure = teamReceiptFailure(cause, witness);
                    receipts.set(exec, failure);
                    binding?.failed(failure);
                    throw failure;
                }
            },
        });
        disposers.push(agent.ctx.tools.register(delegateTool));
        this.ownedTeamTools.set(agent, delegateTool);
        disposers.push(agent.ctx.tools.register(defineTool({
            name: 'team_route_cancel', description: 'Lead only: request cancellation of one active routed execution. Cancellation does not undo edits or commands. A returned cancelled status requires managed teardown to finish.',
            parameters: { executionId: { type: 'string', required: true, description: 'Execution ID from team_route_delegate or team_route_status.' } }, output,
            execute: async (args, exec) => {
                const lead = caller(exec.agent, true);
                const teamId = String(this.caller(lead).id);
                const running = this.active.get(args.executionId);
                if (!running || running.teamId !== teamId)
                    throw new Error('No active routed execution with that ID in this team');
                try {
                    this.store.update(teamId, running.id, { state: 'cancelling' }, running.historyLimit);
                }
                catch {
                    this.ctx.logger.warn(`Could not persist cancellation request for ${running.id}; cancellation will still be attempted`);
                }
                try {
                    await running.activation.dispose();
                }
                catch {
                    throw new Error('Cancellation has not been confirmed; inspect the native execution before retrying');
                }
                return { executionId: running.id, stopped: true, sideEffectsRolledBack: false };
            },
        })));
    }
    release(agent) {
        for (const dispose of this.registrations.get(agent) ?? [])
            dispose();
        this.ownedTeamTools.delete(agent);
        this.registrations.delete(agent);
    }
    isLiveRoot(agent) {
        if (this.ctx.agents.get(agent.id) !== agent || agent.session.header.origin === 'subagent')
            return false;
        try {
            return this.ctx.subagents.rootOf(agent) === agent;
        }
        catch {
            return false;
        }
    }
    sessionAuthorization() {
        try {
            return { authorizedRoutes: liveAuthorization(this.ctx) };
        }
        catch (error) {
            const invalid = error instanceof Error && 'code' in error && error.code === 'INVALID_MODEL_SELECTION_SETTINGS';
            return invalid ? { authorizationUnavailable: true, invalidSettings: true } : { authorizationUnavailable: true };
        }
    }
    guidanceState(agent) {
        let config;
        try {
            config = readRoutingConfig(this.configuration);
        }
        catch {
            return undefined;
        }
        if (config.behavior.guidance)
            return { config, authorization: this.sessionAuthorization() };
        return undefined;
    }
    localPromptContext(config) {
        if (config.reviewed)
            return undefined;
        const readyAgents = this.localAgents.activeAgents();
        if (readyAgents.length === 0)
            return undefined;
        const localCfg = effectiveLocalAgentsConfig(config.localAgents);
        return {
            readyAgents,
            writePolicy: effectiveLocalAgentWritePolicy(localCfg),
        };
    }
    renderPromptGuidance(agent, modelSelection) {
        if (this.stopped || agent === undefined || this.ctx.agents.get(agent.id) !== agent)
            return '';
        const current = readRoutingConfig(this.configuration);
        const localAgents = this.localPromptContext(current);
        const forTeamTask = (base, tool) => {
            if (!base || !current.behavior.guidance || !this.ownedTeamTools.has(agent) || !this.reviewed.liveAgentTool(agent, tool))
                return base;
            return `${base}\nExisting Team task: pass taskId to ${tool}; team_route_status finds its current owner. Separate write scopes; verify the deliverable.`;
        };
        if (current.smart && this.isLiveRoot(agent)) {
            if (typeof this.ctx.tools.guard !== 'function')
                return 'Managed model selection is unavailable on this host; do not substitute a fixed-model delegation.';
            return forTeamTask(buildSmartSubagentGuidance(current, localAgents), SMART_TOOL);
        }
        if (current.reviewed && this.isLiveRoot(agent)) {
            const pool = current.reviewed.useAutomaticPool ? 'Saved category/default model bindings are dormant; use the authorized automatic pool.' : 'Respect saved model bindings.';
            return forTeamTask(`${REVIEWED_HINT} ${pool} Leave model choice automatic unless the user requests a specific tuple for this task; if refused do not retry with a different target or omit it. Active category IDs: ${resolveActiveRegistry(current).entries.map(e => e.id).join(', ')}.`, 'reviewed_subagent');
        }
        const state = this.guidanceState(agent);
        if (state === undefined)
            return '';
        const isRoot = this.isLiveRoot(agent);
        const session = {
            ...state.authorization,
            parentRoute: modelSelection ?? agent.model?.current() ?? parentAgentOptionsForDelegation(agent),
            isRoot,
            ...(isRoot && localAgents ? { localAgents } : {}),
        };
        if (toolSupportsModelSelection(this.reviewed.liveAgentTool(agent, NATIVE_SUBAGENT_TOOL))) {
            return forTeamTask(buildNativeSubagentGuidance(state.config, session), 'team_route_delegate');
        }
        if (session.isRoot && this.teams.tryMembership(agent)?.role === 'lead') {
            return forTeamTask(buildTeamFallbackGuidance(state.config, session), 'team_route_delegate');
        }
        return '';
    }
    async start() {
        // Legacy hosts keep V3 unaffected. Required mode refuses the root step without alpha.4 coverage.
        if (typeof this.ctx.tools.guard === 'function')
            this.reviewed.install();
        this.localAgents.install();
        installOctopusCommand(this.ctx, this.localAgents, () => readRoutingConfig(this.configuration), () => this.agyEngine.active ? formatAgyStatusReport(this.agyEngine.pool.getStatus()) : this.agyEngine.getCoInstallConflict().reason);
        this.ctx.inject(['systemPrompt'], child => {
            let order = FALLBACK_SECTION_ORDER;
            try {
                const suffixOrder = child.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_SUFFIX');
                if (Number.isFinite(suffixOrder))
                    order = suffixOrder - 1;
            }
            catch { /* Older hosts may not expose getSectionOrder. */ }
            child.effect(() => child.systemPrompt.section({
                name: 'team-router:policy',
                order,
                interpolate: false,
                text: ({ agent, modelSelection }) => this.renderPromptGuidance(agent, modelSelection),
            }), 'teamRouter.systemPrompt');
            child.effect(() => child.systemPrompt.section({
                name: 'team-router:local-agents',
                order,
                interpolate: false,
                text: ({ agent }) => {
                    if (this.stopped || !agent || !this.isLiveRoot(agent))
                        return '';
                    let config;
                    try {
                        config = readRoutingConfig(this.configuration);
                    }
                    catch {
                        return '';
                    }
                    if (!config.behavior.guidance || config.reviewed)
                        return '';
                    const ready = this.localAgents.activeAgents();
                    const localCfg = effectiveLocalAgentsConfig(config.localAgents);
                    const unifiedInPolicy = localCfg.priority === 'local-first'
                        && ready.length > 0
                        && (Boolean(config.smart && typeof this.ctx.tools.guard === 'function')
                            || (config.behavior.delegationMode !== 'passive'
                                && toolSupportsModelSelection(this.reviewed.liveAgentTool(agent, NATIVE_SUBAGENT_TOOL))
                                && resolveActiveRegistry(config).entries.some(entry => entry.proactive)));
                    return buildLocalAgentsGuidance(localCfg, ready, { compact: unifiedInPolicy });
                },
            }), 'teamRouter.localAgentsPrompt');
            // Independent of role, grants and routing tools: this also applies to children without a route table.
            child.effect(() => child.systemPrompt.section({
                name: 'team-router:read-window', order, interpolate: false,
                text: () => !this.stopped && readRoutingConfig(this.configuration).behavior.guidance ? READ_WINDOW_GUIDANCE : '',
            }), 'teamRouter.readWindow');
        });
        this.ctx.on('agent/pre-step', async ({ agent, step, messages, signal, modelSelection }, next) => {
            // An external agentic adapter may launch its own children without a host tool call.
            // Reject the root step before such a transport can receive an instruction or a brief.
            if (agent.session.header.origin !== 'subagent' && readRoutingConfig(this.configuration).reviewed) {
                if (!this.isLiveRoot(agent) || typeof this.ctx.tools.guard !== 'function')
                    throw new Error('Cannot verify the live root and reviewed native gate');
                this.reviewed.assertCoverage(agent, modelSelection.provider);
                return next();
            }
            // The host starts each turn at step 1. Only a new human input (not a
            // retry, subagent result, or synthetic context) should gain a reminder.
            if (step !== 1 || !messages.some(message => message.source.kind === 'user'))
                return next();
            const decision = await next();
            if (decision.kind !== 'enter' || signal.aborted || this.stopped
                || !this.isLiveRoot(agent) || !decision.messages.some(message => message.source.kind === 'user'))
                return decision;
            const state = this.guidanceState(agent);
            if (state === undefined || state.authorization.authorizationUnavailable || state.config.behavior.delegationMode === 'passive')
                return decision;
            const localAgents = this.localPromptContext(state.config);
            let text = '';
            let refreshTurns = REMINDER_REFRESH_TURNS;
            if (state.config.smart) {
                if (typeof this.ctx.tools.guard !== 'function')
                    return decision;
                text = buildSmartSubagentReminder(state.config, localAgents);
                refreshTurns = SMART_REMINDER_REFRESH_TURNS;
            }
            else {
                // Do not gate on the unnamespaced tool's presence: a provider bridge
                // can expose the model-selecting host tool under its own namespace.
                text = buildNativeSubagentReminder(state.config, {
                    ...state.authorization,
                    parentRoute: modelSelection ?? agent.model?.current() ?? parentAgentOptionsForDelegation(agent), isRoot: true,
                    ...(localAgents ? { localAgents } : {}),
                });
            }
            if (text === '' || !shouldEmitNativeSubagentReminder(text, visibleReminderHistory(agent), refreshTurns))
                return decision;
            const reminder = createUserMessage({
                content: [{ type: 'text', text }], source: { kind: REMINDER_SOURCE, form: 'instructions' },
            });
            return { ...decision, messages: [...decision.messages, reminder] };
        });
        this.ctx.on('tools/pre-execute', (exec, next) => {
            if (this.stopped || exec.name !== NATIVE_SUBAGENT_TOOL)
                return next();
            const agent = exec.agent;
            if (agent === undefined || this.ctx.agents.get(agent.id) !== agent)
                return next();
            if (!toolSupportsModelSelection(exec.definition))
                return next();
            let config;
            try {
                config = readRoutingConfig(this.configuration);
            }
            catch {
                return next();
            }
            if (((config.reviewed || config.smart) && this.isLiveRoot(agent)) || !config.behavior.strict)
                return next(); // managed tickets do not inherit old fixed bindings
            const authorization = this.sessionAuthorization();
            const verdict = validateNativeSubagentCall(config, exec.arguments, {
                ...authorization, parentRoute: parentAgentOptionsForDelegation(agent),
            });
            if (!verdict.ok)
                return Promise.resolve({ kind: 'deny', reason: verdict.reason,
                    ...(authorization.invalidSettings ? { info: { name: 'SubagentError', code: 'INVALID_MODEL_SELECTION_SETTINGS' } } : {}) });
            return next();
        });
        this.ctx.on('agent/created', ({ agent }) => { this.install(agent); return undefined; });
        this.ctx.on('subagent/start', info => { const agent = this.ctx.agents.get(info.id); if (agent)
            this.install(agent); });
        this.ctx.on('agent/disposed', ({ agent }) => { this.reviewed.forget(agent); this.localAgents.forget(agent); this.release(agent); });
        this.ctx.on('loader/volatile-update', () => {
            for (const agent of this.ctx.agents.list()) {
                this.reviewed.refresh(agent);
                this.localAgents.refresh(agent);
            }
        });
        this.ctx.on('session/event', (session, event) => {
            if (String(event.type) === 'agent-preset/selected') {
                for (const agent of this.ctx.agents.list())
                    if (agent.session === session)
                        this.install(agent);
            }
            if (event.type !== 'team/mode')
                return;
            for (const agent of [...this.registrations.keys()]) {
                if (this.ctx.subagents.rootOf(agent).session === session && !event.data.enabled)
                    this.release(agent);
            }
            if (event.data.enabled)
                for (const agent of this.ctx.agents.list())
                    this.install(agent);
        });
        this.ctx.effect(() => () => this.stop(), 'teamRouter.cleanup');
        for (const agent of this.ctx.agents.list())
            this.install(agent);
    }
    stop() {
        this.stopped = true;
        this.localAgents.stopMaintenanceTimers();
        for (const agent of [...this.registrations.keys()])
            this.release(agent);
        // Already admitted activations belong to the native manager, not the settings
        // plugin. They keep their chosen model and finish/notify normally after unload.
    }
}
export async function apply(ctx, config) {
    readRoutingConfig(config);
    const router = new TeamRouter(ctx, config);
    installConfigValidation(ctx);
    installReviewedReadiness(ctx);
    installActivationPreflight(ctx);
    installLocalAgentStatusRoute(ctx, () => effectiveLocalAgentsConfig(readRoutingConfig(config).localAgents), router.localAgents.discovery, () => router.localAgents.listShareableHostTools());
    installLocalAgentRunRoutes(ctx, router.localAgents.tracker, router.localAgents.routeActions());
    ctx.inject(['settings'], child => {
        child.effect(() => child.settings.configure({ auto: false }, ctx.fiber), 'teamRouter.settingsPresentation');
    });
    await router.start();
}
//# sourceMappingURL=runtime.js.map