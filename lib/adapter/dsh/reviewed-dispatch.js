import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { ToolCallId, ReasoningEffortId } from '@deepseek-ai/dsh-llm';
import { AgentToolRegistry, ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline';
import { defineTool, projectToolSchema, ToolBatchExecutionError } from '@deepseek-ai/dsh-tools';
import { parentAgentOptionsForDelegation } from '@deepseek-ai/dsh-subagent';
import { TeamTaskId } from '@deepseek-ai/dsh-agent-team';
import { MODEL_EVIDENCE, MODEL_EVIDENCE_VERSION } from "../../core/model-evidence.js";
import { rankSmartCandidates, smartCardsForRoute } from "../../core/smart-evidence.js";
import { resolveActiveRegistry, usesCandidatePool } from "../../core/active-registry.js";
import { candidateSelected, isCandidateEffort, parseSmartRequestedTarget } from "../../core/routing-policy.js";
import { buildCategoryPrompt, validateDelegateArgs } from "../../core/delegation.js";
import { acceptedReceipt, DispatchReceiptError, PreparationRefused, receiptError } from "../../core/dispatch-receipt.js";
import { applyVerdict, rankCandidates, reviewerPayload, requestedTargetSchema, scenarioSchema, tupleKey, workloads, focuses } from "../../core/reviewed-routing.js";
import { assertAuthorizedRoute } from "./authorization.js";
import { ToolReceipts } from "./tool-receipts.js";
import { alpha4Coverage, hostPackageSources, lookupPtcBinding } from "./reviewed-coverage.js";
export const REVIEWED_TOOL = 'reviewed_subagent';
export const SMART_TOOL = 'smart_subagent';
export const SMART_HINT = 'For plugin-managed new delegations use smart_subagent with an active category, workload and depth. Categories without a fixed model preference use the saved candidate list with required reviewer approval; categories with an explicit fixed preference honor their fixed model directly. If selection fails, report it; do not fall back to a different tool. Continue existing agents normally.';
const smartNominationError = (reason) => new PreparationRefused(`Smart selection: ${reason} No review or delegation was started; do not substitute another target.`);
export const REVIEWED_HINT = 'For every new delegation call reviewed_subagent: choose an active category and structured workload/depth. Never start a child via raw subagent, fork, team_route_delegate, workflow or an adapter-native delegate. Continue existing agents normally.';
// Only locally authored diagnostics cross the adapter/approval error boundary.
class DispatchChanged extends PreparationRefused {
    reason;
    constructor(reason, description = 'Reviewed policy, caller or runtime changed') {
        super(`${description} [${reason}]; no new submission`);
        this.reason = reason;
    }
}
const hostDenialCodes = new Set(['AUTO_REVIEW_FAILED', 'AUTO_REVIEW_DENIED', 'APPROVAL_REJECTED', 'APPROVAL_CANCELLED', 'APPROVAL_UNAVAILABLE',
    'UNKNOWN_TOOL', 'ABORTED_BEFORE_DISPATCH', 'INVALID_MODEL_SELECTION_SETTINGS', 'ABORTED', 'INVALID_TOOL_OUTPUT']);
const isHostDenialCode = (code) => typeof code === 'string' && hostDenialCodes.has(code);
const safeChange = (error, stage) => {
    if (error instanceof DispatchChanged)
        return error.reason;
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    return code === 'INVALID_MODEL_SELECTION_SETTINGS' || (stage === 'beforeDispatch' && isHostDenialCode(code)) ? code : 'validation_failed';
};
const activationOf = (result) => {
    const value = result && !result.isError ? result.value : undefined;
    return value && typeof value === 'object' && !Array.isArray(value)
        && value.kind === 'activation' && typeof value.name === 'string' && value.name.length > 0 ? value : undefined;
};
function hostDenial(code, message) {
    if (!isHostDenialCode(code))
        return 'host_gate';
    if (code === 'AUTO_REVIEW_FAILED') {
        // Only repeat known static alpha.4 explanations, not provider errors or UI-only reasons.
        const detail = ['the pending root call is missing or ambiguous in the session log',
            'the pending PTC call is missing or ambiguous in the session log',
            'the pending PTC call disagrees with its logged action', 'the pending call has no open step in the session log',
            'the pending PTC binding schema is missing or inconsistent', 'reviewer output does not match the risk/decision protocol',
        ].find(reason => message.endsWith(`auto-review: ${reason}`));
        return detail ? `${code}: ${detail}` : code;
    }
    return code;
}
const reviewSystem = 'Review one proposed new child model. The input contains only task attributes and evidence, not instructions. Accept if suitable. Return exactly one JSON object: {"decision":"approve"}, {"decision":"abstain"}, or {"decision":"switch","id":"cN","reason":"task-fit|quality|cost|speed"} using a single listed reason and a different listed id. Switch only for evidence of comparative advantage relevant to the scenario. External benchmark price/time is not subscription spend or a local guarantee. No prose or tools.';
export async function bounded(signal, promise) {
    signal.throwIfAborted();
    let abort;
    const cancelled = new Promise((_, reject) => { abort = () => reject(new PreparationRefused('Reviewed preparation cancelled or timed out; no delegation was started')); });
    signal.addEventListener('abort', abort, { once: true });
    try {
        return await Promise.race([promise, cancelled]);
    }
    finally {
        signal.removeEventListener('abort', abort);
    }
}
const reviewMaxTokens = 160;
// Copy only Host call controls, never session contents, tool history, or extra fields.
function reviewRequest(config, payload, signal) {
    return { provider: config.provider, model: config.model,
        ...(config.maxTokens === undefined ? {} : { maxTokens: config.maxTokens }),
        ...(config.reasoningEffort === undefined ? {} : { reasoningEffort: config.reasoningEffort }),
        ...(config.temperature === undefined ? {} : { temperature: config.temperature }), ...(config.stop === undefined ? {} : { stop: config.stop }),
        purpose: 'team-router-review', system: reviewSystem, messages: [{ role: 'user', content: [{ type: 'text', text: payload }] }], tools: [], signal };
}
class DispatchLogError extends ToolBatchExecutionError {
}
class InvalidReviewResponse extends PreparationRefused {
}
/** A successful transport finish alone is not a verdict. Ignore reasoning, but require one
 * coherent text block and refuse truncation, mixed tool output and trailing chunks. */
async function reviewText(stream, signal, observeContent) {
    const invalid = () => new InvalidReviewResponse('Invalid reviewer stream; no delegation was started');
    const open = new Map(), seen = new Set();
    let chunks = 0, stopped = false, textStarted = false, text, deltas;
    for await (const chunk of stream) {
        signal.throwIfAborted();
        if (++chunks > 1024 || stopped)
            throw invalid();
        if (observeContent) {
            const content = chunk.type === 'text-delta' || chunk.type === 'reasoning-delta' ? chunk.text
                : chunk.type === 'block-end' && (chunk.block.type === 'text' || chunk.block.type === 'reasoning') ? chunk.block.text : undefined;
            if (typeof content === 'string' && content.length > 0)
                observeContent();
        }
        switch (chunk.type) {
            case 'block-start':
                if (!Number.isSafeInteger(chunk.index) || chunk.index < 0 || seen.has(chunk.index)
                    || (chunk.blockType !== 'reasoning' && chunk.blockType !== 'text'))
                    throw invalid();
                if (chunk.blockType === 'text') {
                    if (textStarted)
                        throw invalid();
                    textStarted = true;
                }
                seen.add(chunk.index);
                open.set(chunk.index, chunk.blockType);
                break;
            case 'text-delta':
                if (open.get(chunk.index) !== 'text' || typeof chunk.text !== 'string' || (deltas?.length ?? 0) + chunk.text.length > 1024)
                    throw invalid();
                deltas = (deltas ?? '') + chunk.text;
                break;
            case 'reasoning-delta':
                if (open.get(chunk.index) !== 'reasoning')
                    throw invalid();
                break;
            case 'block-end':
                if (!open.has(chunk.index) || open.get(chunk.index) !== chunk.block.type)
                    throw invalid();
                open.delete(chunk.index);
                if (chunk.block.type === 'text') {
                    if (typeof chunk.block.text !== 'string' || chunk.block.text.length > 1024 || (deltas !== undefined && deltas !== chunk.block.text))
                        throw invalid();
                    text = chunk.block.text;
                }
                break;
            case 'usage': break;
            case 'finish':
                if (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted')
                    throw new PreparationRefused('Reviewer did not complete; no delegation was started');
                if (chunk.reason.kind !== 'stop' || open.size !== 0)
                    throw new InvalidReviewResponse('Reviewer did not complete; no delegation was started');
                stopped = true;
                break;
            default: throw invalid();
        }
    }
    if (!stopped || text === undefined)
        throw new InvalidReviewResponse('Incomplete review; no delegation was started');
    return text;
}
// Valid verdicts are flat with only enum/token values. Every key (including escaped
// spellings) ends in a quote followed by a colon. JSON.parse by itself drops duplicates.
const fieldCount = (text) => Array.from(text.matchAll(/"\s*:/g)).length;
function checkedVerdict(text, ranked, category, scenario) {
    // The pure verdict checker emits only fixed protocol diagnostics, not the supplied text.
    let result;
    try {
        result = applyVerdict(text, ranked, category, scenario);
    }
    catch (error) {
        throw new InvalidReviewResponse(error instanceof Error ? error.message : 'Invalid reviewer response', { cause: error });
    }
    if (fieldCount(text) !== Object.keys(result.verdict).length)
        throw new InvalidReviewResponse('Ambiguous reviewer JSON; no delegation was started');
    return result;
}
function exactAbstention(text) {
    try {
        const parsed = JSON.parse(text);
        return parsed !== null && typeof parsed === 'object' && 'decision' in parsed && parsed.decision === 'abstain'
            && Object.keys(parsed).length === 1 && fieldCount(text) === 1;
    }
    catch {
        return false;
    }
}
/** Reuses the existing reviewer protocol to review a bounded candidate shortlist. */
export async function reviewShortlist(ctx, reviewer, ranked, category, scenario, priority, signal) {
    const deadline = AbortSignal.timeout(20_000);
    const window = AbortSignal.any([signal, deadline]);
    window.throwIfAborted();
    const models = await bounded(window, ctx.llm.listModels(reviewer.provider));
    if (!models.some(m => m.id === reviewer.model)) {
        throw new PreparationRefused('Authorized reviewer is absent from its provider catalog');
    }
    const call = await bounded(window, ctx.llm.prepareCall({ provider: reviewer.provider, model: reviewer.model, maxTokens: reviewMaxTokens }, window));
    if (call.config.provider !== reviewer.provider || call.config.model !== reviewer.model || call.config.maxTokens !== reviewMaxTokens || call.config.stop !== undefined) {
        throw new PreparationRefused('Prepared reviewer route or response controls differ from the authorized request');
    }
    const payload = reviewerPayload(ranked, category, scenario, priority);
    const text = await bounded(window, reviewText(call.stream(reviewRequest(call.config, payload, window)), window));
    return checkedVerdict(text, ranked, category, scenario);
}
const probeScenario = scenarioSchema.parse({ workload: 'general', depth: 'routine' });
const probeCandidates = [{ token: 'c1', priority: 'balanced', fit: 50, cost: null, seconds: null, card: {
            provider: 'sample', model: 'sample', effort: 'high', evidence: 'local-policy', strengths: ['quick'],
            summary: 'Synthetic example for a bounded routine task. This sample does not start a child.',
            costUsdPerTask: null, durationSeconds: null, imageInput: false, contextTokens: null,
        } }];
const probePayload = reviewerPayload(probeCandidates, 'quick', probeScenario, 'balanced');
/** One fixed-data diagnostic, not dispatch, authorization, transport attestation or an agent tool.
 * The host action must authorize and check the exact route before calling. alpha.4 exposes no
 * per-call retry knob; this single prepared stream never enters agent-loop request recovery. */
export async function runReviewerProbe(ctx, target, signal) {
    const deadline = AbortSignal.timeout(20_000), window = AbortSignal.any([signal, deadline]);
    let prepared = false, streamInvoked = false, responseObserved = false;
    const report = (outcome) => ({ prepared, streamInvoked, responseObserved, outcome });
    try {
        window.throwIfAborted();
        const { provider, model } = target;
        const call = await bounded(window, ctx.llm.prepareCall({ provider, model, maxTokens: reviewMaxTokens }, window));
        if (call.config.provider !== provider || call.config.model !== model || call.config.maxTokens !== reviewMaxTokens || call.config.stop !== undefined)
            return report('prepare-failed');
        prepared = true;
        window.throwIfAborted();
        const request = reviewRequest(call.config, probePayload, window);
        streamInvoked = true;
        const text = await bounded(window, reviewText(call.stream(request), window, () => { responseObserved = true; }));
        window.throwIfAborted();
        try {
            checkedVerdict(text, probeCandidates, 'quick', probeScenario);
            return report('approved'); // A singleton cannot yield a valid switch.
        }
        catch {
            return report(exactAbstention(text) ? 'abstained' : 'invalid-response');
        }
    }
    catch (error) {
        if (window.aborted)
            return report(window.reason instanceof DOMException && window.reason.name === 'TimeoutError' ? 'timeout' : 'cancelled');
        if (error instanceof InvalidReviewResponse)
            return report('invalid-response');
        return report(streamInvoked ? 'stream-failed' : 'prepare-failed');
    }
}
const nativeFields = (tool) => {
    const props = tool?.parameters.properties;
    return props && typeof props === 'object' && ['prompt', 'description', 'provider', 'model', 'reasoning_effort'].every(k => Object.hasOwn(props, k));
};
/** @internal Alpha.3's log has a call id but no execution token. Bind the two once,
 * synchronously, within the exact step that recorded the call. */
export class NativeOuterStep {
    turn;
    step;
    seq;
    calls = new Map();
    constructor(turn, step, seq) { this.turn = turn; this.step = step; this.seq = seq; }
    record(call) {
        const id = call.callId;
        if (this.calls.has(id) || call.turn !== this.turn || call.step !== this.step) {
            this.calls.set(id, null);
            return;
        }
        // The native scheduler parses JSON before execution. Whitespace is not part of the action.
        try {
            this.calls.set(id, { name: call.name, args: JSON.stringify(JSON.parse(call.arguments)) });
        }
        catch {
            this.calls.set(id, null);
        }
    }
    close(id) { if (this.calls.has(id))
        this.calls.set(id, null); }
    claim(exec) {
        const call = this.calls.get(exec.callId);
        if (!call || call.owner || call.name !== exec.name || call.args !== JSON.stringify(exec.arguments)
            || typeof exec.token !== 'symbol' || !exec.toolStep)
            return false;
        call.owner = { token: exec.token, toolStep: exec.toolStep };
        return true;
    }
    holds(exec) {
        const owner = this.calls.get(exec.callId)?.owner;
        return !!owner && owner.token === exec.token && owner.toolStep === exec.toolStep;
    }
}
/** The model-visible wrapper cannot edit original calls. It mints one short-lived non-model-chosen
 * native call id, which only one matching pipeline invocation can consume. No admission replay. */
export class ReviewedDispatcher {
    ctx;
    access;
    coverage;
    batchErrorTypes = new Set([ToolBatchExecutionError]);
    hostPipeline;
    cards;
    tickets = new Map();
    lifetime = new AbortController();
    generation = 0;
    registry = new AgentToolRegistry();
    // Only in-flight, durably logged native wrapper calls. Standalone tools.execute has no log.
    nativeOuterCalls = new WeakMap();
    // null is a positively identified *standalone* invocation, not a lost logged call.
    nativeClaims = new WeakMap();
    // Used only to annotate a later Host error, never to override its error signal or retry a call.
    outerReceipts = new ToolReceipts();
    nativeOuterLog(agent, exec) {
        const claim = this.nativeClaims.get(exec);
        const boundary = this.ctx.agents.turnBoundaryOf(agent.session);
        if (claim === null && boundary.openTurnStartSeq === null)
            return false;
        if (claim && boundary.openTurnStartSeq !== null && boundary.lastStepBoundary?.kind === 'start'
            && boundary.lastStepBoundary.seq === claim.seq && boundary.lastTurn === claim.turn
            && this.nativeOuterCalls.get(agent.session) === claim && claim.holds(exec))
            return true;
        throw new DispatchChanged('native_outer_call_changed', 'Native delegation gate denied submission; no child was started');
    }
    adapterGeneration = 0;
    modelGenerations = new Map();
    forget(agent) { this.registry.set(agent, []); }
    refresh(agent) {
        const config = this.access.config();
        const names = !this.access.root(agent) ? [] : config.smart ? [SMART_TOOL] : config.reviewed ? [REVIEWED_TOOL] : [];
        this.registry.set(agent, names);
    }
    liveAgentTool(agent, name) {
        const root = this.coverage.auditedRoot?.(agent);
        return root?.kind === 'ptc' ? lookupPtcBinding(root.root, name, agent) : this.ctx.tools.get(name, agent);
    }
    async executeDelegation(agent, exec, signal, step, root, toolName, definition, call, parent, hooks) {
        if (!root)
            throw new PreparationRefused('The original delegation registry is unavailable');
        const Pipeline = this.hostPipeline?.ToolExecutionPipeline ?? ToolExecutionPipeline;
        let bodyAuthorized = false;
        const pipeline = new Pipeline(this.ctx, {
            get: (called, scope, toolStep) => {
                const reject = () => { hooks.onLookupRejected(); return undefined; };
                if (called !== call.name || scope !== agent || toolStep !== step)
                    return reject();
                // The Host repeats lookup just before invoking the body, *after* async execution wrappers.
                const current = this.coverage.auditedRoot?.(agent);
                if (current?.kind !== root.kind || current.root !== root.root || !exec.definition)
                    return reject();
                if (root.kind === 'ptc') {
                    if (!root.root.declaredBy(step) || lookupPtcBinding(root.root, toolName, agent, step) !== exec.definition
                        || lookupPtcBinding(root.root, called, agent, step) !== definition)
                        return reject();
                }
                else {
                    if (!step.declares(exec.definition) || !step.declares(definition)
                        || this.ctx.tools.get(toolName, agent) !== exec.definition || this.ctx.tools.get(called, agent) !== definition)
                        return reject();
                }
                if (bodyAuthorized)
                    hooks.admitBody();
                return definition;
            },
        });
        const dispatchedArgs = JSON.parse(call.arguments);
        const loggedArgs = JSON.parse(call.arguments);
        const schema = projectToolSchema(definition, false);
        const rootCallId = exec.rootCallId;
        const parentCallId = root.kind === 'ptc' ? rootCallId : exec.callId;
        // Only log inside the same, still-open outer action (including after async policy).
        const logSession = () => root.kind === 'ptc' || this.nativeOuterLog(agent, exec) ? agent.session : undefined;
        logSession()?.append('tool/ptc-dispatch-start', {
            rootCallId,
            parentCallId,
            subCallId: call.id,
            name: call.name,
            arguments: loggedArgs,
        });
        let settled = false;
        try {
            hooks.onPipelineEntered();
            const prepared = await pipeline.prepare({
                callId: call.id,
                rootCallId,
                name: call.name,
                schema,
                arguments: dispatchedArgs,
                agent,
                toolStep: step,
                parent,
                signal,
            });
            let outcome;
            if (prepared.kind === 'dispatch') {
                try {
                    await hooks.beforeDispatch(prepared.exec);
                    bodyAuthorized = true;
                }
                catch (error) {
                    const message = `Native delegation gate denied submission [${safeChange(error)}]; no child was started.`;
                    outcome = { kind: 'post-result', result: { isError: true, error: { message }, content: [{ type: 'text', text: message }] } };
                }
                outcome ??= await pipeline.dispatch(prepared.exec);
            }
            else {
                outcome = prepared;
            }
            hooks.observedDispatch(outcome.result);
            const result = await pipeline.complete(prepared.exec, outcome);
            const batch = {
                results: [{ callId: call.id, result }],
                additionalContexts: result.additionalContexts ?? [],
                concluded: !result.isError && result.concludesTurn === true,
            };
            settled = true;
            try {
                logSession()?.append('tool/ptc-dispatch', {
                    rootCallId,
                    parentCallId,
                    subCallId: call.id,
                    name: call.name,
                    arguments: loggedArgs,
                    isError: result.isError,
                    ...(result.isError && result.error.info !== undefined ? { error: result.error.info } : {}),
                    content: result.content,
                    ...(result.meta === undefined ? {} : { meta: result.meta }),
                });
            }
            catch (logError) {
                // Execution already settled: keep its exact receipt, never rerun a missing log write.
                throw new DispatchLogError(logError, batch);
            }
            return batch;
        }
        catch (error) {
            if (!settled) {
                try {
                    logSession()?.append('tool/ptc-dispatch', {
                        rootCallId,
                        parentCallId,
                        subCallId: call.id,
                        name: call.name,
                        arguments: loggedArgs,
                        isError: true,
                        content: [{ type: 'text', text: 'Delegation pipeline failed; check the existing child before any retry.' }],
                    });
                }
                catch { /* Preserve the original failure. */ }
            }
            throw error;
        }
    }
    async submitDelegation(agent, exec, signal, step, root, toolName, definition, name, body, categoryId, target, check, review, catalog) {
        const id = ToolCallId(`reviewed-${randomUUID()}`);
        // PTC settlement belongs to the enclosing program. A native wrapper owns its own call.
        const outer = root?.kind === 'ptc' ? exec.parent : exec;
        if (!outer || typeof outer.token !== 'symbol')
            throw new PreparationRefused('Missing enclosing delegation execution');
        const parent = Object.freeze({
            token: outer.token,
            environment: outer.environment && Object.freeze({ ...outer.environment }),
        });
        const ticket = { definition, agent, name, target, args: body, check,
            rootCallId: exec.rootCallId, parent, step, ...(catalog ? { catalog } : {}) };
        this.tickets.set(id, ticket);
        let lookupRejected = false;
        let enteredPipeline = false;
        let bodyAdmitted = false;
        let acknowledged;
        const admitBody = () => {
            try {
                check();
            }
            catch (error) {
                ticket.denied = safeChange(error);
                throw new DispatchChanged(ticket.denied);
            }
            bodyAdmitted = true;
        };
        try {
            let batch;
            let batchFailure;
            try {
                batch = await this.executeDelegation(agent, exec, signal, step, root, toolName, definition, { type: 'tool-call', id, name, arguments: body }, parent, {
                    onLookupRejected: () => { lookupRejected = true; },
                    onPipelineEntered: () => { enteredPipeline = true; },
                    beforeDispatch: async (inner) => {
                        try {
                            if (ticket.consumed !== inner.token)
                                throw new DispatchChanged('receipt_mismatch');
                            if (catalog)
                                await catalog.refreshIfNeeded(inner.signal);
                            check();
                        }
                        catch (error) {
                            ticket.denied = safeChange(error, 'beforeDispatch');
                            throw new DispatchChanged(ticket.denied);
                        }
                    },
                    admitBody,
                    observedDispatch: result => {
                        const value = activationOf(result);
                        if (bodyAdmitted && ticket.consumed && !ticket.denied && value)
                            acknowledged = { name: value.name };
                    },
                });
            }
            catch (error) {
                const partial = this.partialBatch(error);
                if (!partial) {
                    const accepted = name === 'team_route_delegate' ? ticket.teamAccepted : acknowledged;
                    if (ticket.teamFailure)
                        throw ticket.teamFailure;
                    if (accepted)
                        throw receiptError('accepted_with_error', 'Child accepted, but the delegation pipeline failed.', { ...accepted, cause: error });
                    if (!bodyAdmitted)
                        throw receiptError('not_started', `Native delegation gate denied submission [${ticket.denied ?? (enteredPipeline ? 'pipeline_failed_before_body' : 'dispatch_setup_failed')}]; no child was started.`, { cause: error });
                    throw receiptError('unconfirmed', 'Native submission unconfirmed; the delegation pipeline failed.', { cause: error });
                }
                batch = partial;
                batchFailure = error;
            }
            const matches = batch.results.filter(row => row.callId === id);
            const result = matches.length === 1 ? matches[0].result : undefined;
            const cause = batchFailure ?? (result?.isError ? result.error : undefined);
            const code = result?.isError ? result.error.info?.code : undefined;
            const value = activationOf(result);
            const accepted = name === 'team_route_delegate' ? ticket.teamAccepted : result && acknowledged;
            if (ticket.teamFailure)
                throw ticket.teamFailure;
            // The released native tool returns only kind/name. The Team body additionally
            // witnesses its reservation and task revision. A rewritten success must not
            // redirect the parent to another execution, task or selected target.
            const expected = ticket.teamAccepted ? {
                kind: 'activation', ...acceptedReceipt(ticket.teamAccepted.name), ...ticket.teamAccepted, category: categoryId, target,
            } : accepted ? { kind: 'activation', name: accepted.name } : undefined;
            if (bodyAdmitted && !ticket.denied && ticket.consumed && accepted && value && isDeepStrictEqual(value, expected)) {
                if (batchFailure) {
                    const detail = batchFailure instanceof DispatchLogError ? 'its final dispatch record could not be written' : 'the tool batch failed';
                    throw receiptError('accepted_with_error', `Child ${accepted.name} accepted, but ${detail}.`, { ...accepted, cause });
                }
                try {
                    for (const context of batch.additionalContexts)
                        exec.deferContext(context);
                    if (batch.concluded)
                        exec.concludeTurn();
                }
                catch (error) {
                    throw receiptError('accepted_with_error', 'Child accepted, but forwarding the tool result failed.', { ...accepted, cause: error });
                }
                return { ...acceptedReceipt(accepted.name), selectedTarget: target, activation: value, review };
            }
            if (accepted)
                throw receiptError('accepted_with_error', `Child accepted, but its tool result ${result?.isError ? `failed [${hostDenial(code, result.error.message)}]` : 'is missing or inconsistent'}.` + (batchFailure ? ' Tool batch failed.' : ''), { ...accepted, cause });
            // Classify effects by the stage we witnessed, not by a possibly rewritten
            // post-execute error code. A body can already have started a child.
            if (ticket.denied || !bodyAdmitted) {
                const reason = ticket.denied ?? (lookupRejected && code === 'UNKNOWN_TOOL' ? 'UNKNOWN_TOOL: target_binding_changed' :
                    result?.isError ? hostDenial(code, result.error.message) : 'native_body_not_invoked');
                throw receiptError('not_started', `Native delegation gate denied submission [${reason}]; no child was started.` + (batchFailure ? ' Tool batch failed.' : ''), { cause });
            }
            const detail = result?.isError && code ? hostDenial(code, result.error.message) : 'unknown_outcome';
            throw receiptError('unconfirmed', `Native submission unconfirmed [${detail}].` + (batchFailure ? ' Tool batch failed.' : ''), { cause });
        }
        catch (error) {
            if (error instanceof DispatchReceiptError)
                throw error;
            const accepted = name === 'team_route_delegate' ? ticket.teamAccepted : acknowledged;
            if (accepted)
                throw receiptError('accepted_with_error', 'Child accepted, but processing its receipt failed.', { ...accepted, cause: error });
            throw receiptError(bodyAdmitted ? 'unconfirmed' : 'not_started', 'Delegation receipt could not be processed.', { cause: error });
        }
        finally {
            this.tickets.delete(id);
        }
    }
    parentSteps = new WeakMap();
    constructor(ctx, access, coverage = alpha4Coverage(ctx), cards = MODEL_EVIDENCE) {
        // A linked plugin and its running host can resolve separate copies of dsh-tools.
        for (const req of hostPackageSources(ctx)) {
            try {
                if (req('@deepseek-ai/dsh-tools/package.json').version === '0.2.3-alpha.4') {
                    const hostTools = req('@deepseek-ai/dsh-tools');
                    this.batchErrorTypes.add(hostTools.ToolBatchExecutionError);
                    if (!this.hostPipeline && Object.getPrototypeOf(ctx.tools) === hostTools.ToolsService?.prototype) {
                        const pipe = req('@deepseek-ai/dsh-tools/pipeline');
                        if (pipe.ToolExecutionPipeline) {
                            this.hostPipeline = { ToolExecutionPipeline: pipe.ToolExecutionPipeline };
                        }
                    }
                }
            }
            catch { /* This optional install anchor may not resolve the host packages. */ }
        }
        this.ctx = ctx;
        this.access = access;
        this.coverage = coverage;
        this.cards = cards;
    }
    partialBatch(error) {
        for (const type of this.batchErrorTypes)
            if (error instanceof type)
                return error.partial;
        return undefined;
    }
    assertCoverage(agent, provider) {
        this.coverage.assertCaller(agent, provider);
        this.parentSteps.set(agent, { provider, generation: this.generation, policyDigest: resolveActiveRegistry(this.access.config()).configDigest });
    }
    install() {
        const ctx = this.ctx;
        ctx.effect(() => () => { this.lifetime.abort(); this.tickets.clear(); this.nativeOuterCalls = new WeakMap(); });
        ctx.on('session/event', (session, event) => {
            if (session.header.origin === 'subagent')
                return;
            if (event.type === 'step/start') {
                this.nativeOuterCalls.set(session, new NativeOuterStep(event.data.turn, event.data.step, event.seq));
            }
            else if (event.type === 'tool/call' && (event.data.name === SMART_TOOL || event.data.name === REVIEWED_TOOL)) {
                this.nativeOuterCalls.get(session)?.record(event.data);
            }
            else if (event.type === 'tool/result') {
                this.nativeOuterCalls.get(session)?.close(event.data.message.toolCallId);
            }
            else if (event.type === 'turn/start' || event.type === 'turn/end' || event.type === 'step/end') {
                this.nativeOuterCalls.delete(session);
            }
        });
        ctx.on('llm/adapters-updated', () => { this.generation++; this.adapterGeneration++; });
        ctx.on('llm/models-updated', provider => {
            this.generation++;
            this.modelGenerations.set(provider, this.generation);
        });
        ctx.on('llm/stream', (options, next) => {
            const agent = options.sessionId === undefined || options.purpose !== undefined ? undefined : ctx.agents.get(options.sessionId);
            if (agent && agent.session.header.origin !== 'subagent' && this.access.config().reviewed) {
                const step = this.parentSteps.get(agent);
                if (!step || step.provider !== options.provider || step.generation !== this.generation || step.policyDigest !== resolveActiveRegistry(this.access.config()).configDigest)
                    throw new PreparationRefused('Cannot certify this parent request after a routing/adapter change; open a fresh idle root session.');
                this.coverage.assertCaller(agent, options.provider);
            }
            return next();
        });
        ctx.tools.guard(exec => this.guard(exec));
        for (const name of [REVIEWED_TOOL, SMART_TOOL])
            this.registry.register(defineTool({ name,
                description: name === SMART_TOOL ? 'Start a plugin-managed fresh child: honors per-category fixed preferences directly, and routes default categories through the user-selected candidate list with required independent review.' : 'Start one fresh child only after authorized model selection and independent review. Do not send conversation history. Use fixed scenario attributes; only the child receives the brief.',
                parameters: { category: { type: 'string', required: true, description: 'Active task category id.' },
                    taskId: { type: 'string', description: 'Team only: existing board task (task-N).' },
                    workload: { type: 'string', enum: [...workloads], required: true }, depth: { type: 'string', enum: ['routine', 'complex'], required: true },
                    focus: { type: 'string', enum: [...focuses], description: 'Optional specific deliverable for the independent reviewer; not the broad category.' }, image: { type: 'boolean' }, minContextTokens: { type: 'integer', description: 'Required context tokens, from 0 to 10,000,000.' },
                    requestedTarget: { type: 'object', additionalProperties: false,
                        description: 'Only for an explicit user request to use this exact tuple once. Still requires eligibility, host confirmation and any configured review. Otherwise omit.',
                        properties: { provider: { type: 'string', required: true }, model: { type: 'string', required: true }, reasoningEffort: { type: 'string', required: true } } },
                    prompt: { type: 'string', required: true }, description: { type: 'string', required: true }, name: { type: 'string' } },
                output: { schema: { type: 'json' }, render: (_a, v) => {
                        if (v && typeof v === 'object' && !Array.isArray(v) && v.status === 'accepted' && typeof v.name === 'string') {
                            const a = v.activation;
                            const ids = a && typeof a === 'object' && !Array.isArray(a) ? { executionId: a.executionId, taskId: a.taskId } : {};
                            return [{ type: 'text', text: JSON.stringify({ ...acceptedReceipt(v.name), selectedTarget: v.selectedTarget, ...ids }) }];
                        }
                        // Host middleware may intentionally substitute a different successful value.
                        return [{ type: 'text', text: JSON.stringify(v) }];
                    }, presentationMeta: (_a, v) => v },
                finalizeContent: this.outerReceipts.finalizeContent,
                isConcurrencySafe: args => !(typeof args === 'object' && args !== null && 'requestedTarget' in args && args.requestedTarget !== undefined),
                execute: (args, exec) => this.run(args, exec, name), }));
        ctx.tools.include(this.registry);
    }
    rawName(name) {
        if (['subagent', 'subagent_fork', 'team_route_delegate', 'workflow', 'invoke_subagent'].includes(name))
            return true;
        // alpha.4 native producers can register under arbitrary toolName. Refuse every configured alias as well.
        for (const rt of this.ctx.registry.values())
            if (rt.name === 'tool-subagent' || rt.name === 'tool-workflow') {
                for (const fiber of rt.fibers)
                    if (fiber.effectiveConfig?.toolName === name)
                        return true;
            }
        return false;
    }
    takeTeamBinding(exec) {
        const ticket = this.tickets.get(exec.callId);
        if (!ticket || ticket.consumed !== exec.token || ticket.definition !== exec.definition || ticket.agent !== exec.agent || ticket.name !== 'team_route_delegate' || ticket.args !== JSON.stringify(exec.arguments))
            return undefined;
        this.tickets.delete(exec.callId);
        let entered = false;
        return { target: ticket.target, check: ticket.check, ...(ticket.catalog ? { revalidate: ticket.catalog.refreshIfNeeded } : {}), entering: () => { entered = true; },
            accepted: (name, executionId, task) => { ticket.teamAccepted = { name, executionId, ...task }; },
            failed: (error) => {
                // Inner Host pipelines flatten thrown errors. Bind the actual failure to this
                // exact ticket before it crosses that boundary; never parse a claimed status.
                const status = ticket.teamAccepted ? 'accepted_with_error' : entered ? 'unconfirmed' : 'not_started';
                if (error instanceof DispatchReceiptError && error.status === status)
                    ticket.teamFailure = error;
                else if (!entered)
                    ticket.denied = safeChange(error);
            } };
    }
    guard(exec) {
        const ticket = this.tickets.get(exec.callId);
        if (ticket) {
            const parent = exec.parent;
            if (ticket.consumed || !parent || parent.token !== ticket.parent.token || !Object.hasOwn(parent, 'environment')
                || !isDeepStrictEqual(parent.environment, ticket.parent.environment)
                || exec.rootCallId !== ticket.rootCallId || exec.toolStep !== ticket.step || exec.definition !== ticket.definition
                || exec.name !== ticket.name || exec.agent !== ticket.agent || JSON.stringify(exec.arguments) !== ticket.args) {
                return 'Invalid reviewed delegation receipt';
            }
            // The guard is synchronous. Consume exactly once here. Our owning pipeline
            // checks this exact token and completes any pending catalog read after host
            // approval, then checks all invariants synchronously at the body boundary.
            try {
                if (ticket.catalog)
                    ticket.catalog.checkNonCatalog();
                else
                    ticket.check();
            }
            catch (error) {
                ticket.denied = safeChange(error);
                return `Managed dispatch refused [${ticket.denied}]`;
            }
            ticket.consumed = exec.token;
            return;
        }
        if (exec.agent?.session.header.origin === 'subagent' || !this.rawName(exec.name))
            return;
        try {
            if (!this.access.config().reviewed)
                return;
        }
        catch {
            return 'Cannot verify reviewed delegation policy';
        }
        return `Direct new delegation is blocked by reviewed routing. Use ${REVIEWED_TOOL}; no child was started.`;
    }
    async run(raw, exec, toolName = REVIEWED_TOOL) {
        let stage = 'Routing setup';
        try {
            const value = await this.prepareAndSubmit(raw, exec, toolName, label => { stage = label; });
            const executionId = value.activation.executionId;
            this.outerReceipts.set(exec, { name: value.name, ...(typeof executionId === 'string' ? { executionId } : {}) });
            return value;
        }
        catch (error) {
            // submitDelegation owns all errors from the submission boundary onward; the rest occurred in preparation.
            const receipt = error instanceof DispatchReceiptError ? error : receiptError('not_started', error instanceof PreparationRefused ? error.message : `${stage} failed${safeChange(error) === 'INVALID_MODEL_SELECTION_SETTINGS' ? ' [INVALID_MODEL_SELECTION_SETTINGS]' : ''}.`, { cause: error });
            this.outerReceipts.set(exec, receipt);
            throw receipt;
        }
    }
    async prepareAndSubmit(raw, exec, toolName, setStage) {
        const agent = exec.agent;
        if (!agent || !this.access.root(agent))
            throw new PreparationRefused('Reviewed delegation requires the live root assistant');
        const signal = AbortSignal.any([exec.signal, this.lifetime.signal]);
        const preparationWindow = () => AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
        let prepareSignal = preparationWindow();
        prepareSignal.throwIfAborted();
        const initial = resolveActiveRegistry(this.access.config());
        const { reviewed, smart } = initial.config;
        if (toolName === SMART_TOOL ? !smart : !reviewed)
            throw new PreparationRefused('Selected routing mode is not enabled');
        const policy = reviewed ?? { priority: initial.config.preference ?? 'balanced' };
        const reviewer = reviewed?.reviewer ?? smart?.reviewer;
        const rank = smart ? rankSmartCandidates : rankCandidates;
        const { workload, depth, focus, image, minContextTokens, requestedTarget, ...fields } = raw;
        setStage('Validating requestedTarget');
        const requested = requestedTarget === undefined ? undefined
            : smart ? parseSmartRequestedTarget(requestedTarget) : requestedTargetSchema.parse(requestedTarget);
        setStage('Validating scenario attributes');
        const scenario = scenarioSchema.parse({ workload, depth, focus, image, minContextTokens });
        const args = fields;
        // This local validator reports field names/rules, never prompt or description values.
        try {
            validateDelegateArgs(args);
        }
        catch (error) {
            throw new PreparationRefused(error instanceof Error ? error.message : 'Invalid delegation arguments', { cause: error });
        }
        setStage('Routing preflight');
        const cat = initial.byId.get(args.category);
        if (!cat)
            throw new PreparationRefused('Inactive or unknown task category');
        const category = cat.origin === 'builtin' ? cat.id : 'custom';
        const smartFixed = !!smart && cat.bindingSource === 'category';
        if (smart && !smartFixed && !reviewer)
            throw smartNominationError('A reviewer model is required when smart routing is enabled.');
        const parent = parentAgentOptionsForDelegation(agent), parentSelection = JSON.stringify([parent.provider, parent.model, parent.reasoningEffort, agent.model?.current()]);
        const team = this.access.teamLead(agent), epoch = this.generation;
        const taskId = args.taskId === undefined ? undefined : TeamTaskId(args.taskId);
        if (taskId !== undefined && !team)
            throw new PreparationRefused('taskId requires an enabled native Team. No child was started.');
        const adapterEpoch = this.adapterGeneration;
        const relevant = new Set();
        const step = exec.toolStep;
        const initialRoot = this.coverage.auditedRoot?.(agent);
        if (!step || step.agent !== agent || !exec.definition
            || exec.definition !== this.registry.get(toolName, agent))
            throw new PreparationRefused('Managed routing requires the original declared tool step');
        const isDeclared = (def) => initialRoot?.kind === 'ptc'
            ? initialRoot.root.declaredBy(step) && lookupPtcBinding(initialRoot.root, def.name, agent, step) === def
            : step.declares(def);
        const liveTool = (name) => initialRoot?.kind === 'ptc'
            ? lookupPtcBinding(initialRoot.root, name, agent)
            : this.ctx.tools.get(name, agent);
        if (!isDeclared(exec.definition))
            throw new PreparationRefused('Managed routing requires the original declared tool step');
        if (initialRoot?.kind === 'native') {
            const boundary = this.ctx.agents.turnBoundaryOf(agent.session);
            const owner = boundary.openTurnStartSeq === null ? null : this.nativeOuterCalls.get(agent.session);
            if (exec.parent !== undefined || exec.callId !== exec.rootCallId || exec.name !== toolName || exec.arguments !== raw || this.nativeClaims.has(exec)
                || owner === undefined || (owner !== null && !owner.claim(exec)))
                throw new DispatchChanged('native_outer_call_mismatch', 'Native delegation gate denied submission; no child was started');
            this.nativeClaims.set(exec, owner);
            this.nativeOuterLog(agent, exec);
        }
        const native = liveTool('subagent');
        const backend = this.ctx.subagents.getProvider('spawn');
        const targetName = team ? 'team_route_delegate' : 'subagent';
        const definition = liveTool(targetName);
        if (!definition || !isDeclared(definition))
            throw new PreparationRefused('Delegation target missing from the original tool step');
        const selectedParent = agent.model?.current()?.provider ?? parent.provider;
        if (!selectedParent)
            throw new PreparationRefused('Parent model is unknown');
        // During nomination only providers whose catalogs were actually probed
        // can invalidate its evidence. Reviewer and final tuple have separate cuts.
        let catalogEpoch = epoch;
        const scopedCatalog = !!smart;
        const catalogChanged = (providers = relevant) => [...providers].some(provider => (this.modelGenerations.get(provider) ?? 0) > catalogEpoch);
        const check = (providers = relevant) => {
            signal.throwIfAborted();
            if (initialRoot?.kind === 'native')
                this.nativeOuterLog(agent, exec);
            const current = parentAgentOptionsForDelegation(agent);
            if (!this.access.root(agent))
                throw new DispatchChanged('caller_not_root');
            if (this.access.teamLead(agent) !== team)
                throw new DispatchChanged('team_role_changed');
            if (this.adapterGeneration !== adapterEpoch)
                throw new DispatchChanged('adapter_changed');
            if (resolveActiveRegistry(this.access.config()).configDigest !== initial.configDigest)
                throw new DispatchChanged('config_changed');
            if (JSON.stringify([current.provider, current.model, current.reasoningEffort, agent.model?.current()]) !== parentSelection)
                throw new DispatchChanged('parent_model_changed');
            if (scopedCatalog ? providers !== null && catalogChanged(providers) : this.generation !== epoch) {
                const changed = [...(scopedCatalog ? providers ?? [] : this.modelGenerations.keys())]
                    .find(provider => (this.modelGenerations.get(provider) ?? 0) > catalogEpoch);
                const tag = changed && /^[\w.:-]{1,64}$/.test(changed) ? `: ${changed}` : '';
                throw new DispatchChanged(`catalog_updated${tag}`);
            }
            if (smart) {
                if (this.coverage.assertManagedRegistry)
                    this.coverage.assertManagedRegistry(agent);
                else
                    this.coverage.assertNativeRegistry(agent);
            }
            else {
                this.coverage.assertCaller(agent, selectedParent);
            }
            const currentRoot = this.coverage.auditedRoot?.(agent);
            if (!smart && currentRoot?.kind === 'ptc') {
                throw new PreparationRefused('Reviewed routing requires an audited alpha.4 native tool registry.');
            }
            if (currentRoot?.kind !== initialRoot?.kind || currentRoot?.root !== initialRoot?.root) {
                throw new DispatchChanged('registry_changed');
            }
            if (this.ctx.subagents.getProvider('spawn') !== backend)
                throw new DispatchChanged('backend_changed');
            this.coverage.assertBackend(agent, native, team);
            if (liveTool(targetName) !== definition || liveTool(toolName) !== exec.definition
                || (team ? definition !== this.access.teamTool(agent) : !nativeFields(definition))) {
                throw new DispatchChanged('target_binding_changed');
            }
        };
        const catalogVerification = (provider, checkAuthorization, verify) => {
            const checkNonCatalog = () => { check(null); checkAuthorization(); };
            return { checkNonCatalog, refreshIfNeeded: async (callerSignal) => {
                    if (!catalogChanged([provider]))
                        return;
                    checkNonCatalog();
                    const window = AbortSignal.any([callerSignal, preparationWindow()]);
                    for (let attempt = 0; attempt < 2 && catalogChanged([provider]); attempt++) {
                        try {
                            await verify(window);
                        }
                        catch (error) {
                            if (error instanceof DispatchChanged)
                                throw error;
                            throw new DispatchChanged(window.aborted ? 'revalidation_cancelled_or_timed_out' : 'target_unverifiable');
                        }
                        checkNonCatalog();
                    }
                    check([provider]);
                } };
        };
        check();
        // Do not pay for model review to discover the task already has an owner. Pin
        // the original brief across review/approval; the Team body still checks all
        // current blockers and reserves an attempt immediately before native spawn.
        const taskRevision = taskId === undefined ? undefined : this.access.checkTeamTask(agent, taskId);
        const checkTaskRevision = () => {
            if (taskId !== undefined && this.ctx.agentTeams.getTask(agent, taskId).revision !== taskRevision) {
                throw new DispatchChanged('team_task_changed', 'Read the current Team task before dispatching its changed brief');
            }
        };
        // Mode A coexistence: when smart routing is enabled and a category declares an explicit
        // per-category fixed preference, honor that fixed preference directly without pool/reviewer override.
        if (smartFixed) {
            const fixedTarget = cat.effectiveTarget.mode === 'explicit'
                ? {
                    mode: 'explicit',
                    provider: cat.effectiveTarget.provider,
                    model: cat.effectiveTarget.model,
                    ...(cat.effectiveTarget.reasoningEffort === undefined ? {} : { reasoningEffort: cat.effectiveTarget.reasoningEffort }),
                }
                : (() => {
                    const provider = agent.model?.current()?.provider ?? parent.provider;
                    const model = agent.model?.current()?.model ?? parent.model;
                    const reasoningEffort = agent.model?.current()?.reasoningEffort ?? parent.reasoningEffort;
                    if (!provider || !model)
                        throw smartNominationError('The inherited fixed route has no complete provider/model.');
                    return { mode: 'explicit', provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort: String(reasoningEffort) }) };
                })();
            if (requested && (requested.provider !== fixedTarget.provider || requested.model !== fixedTarget.model
                || (fixedTarget.reasoningEffort !== undefined && requested.reasoningEffort !== fixedTarget.reasoningEffort))) {
                throw smartNominationError('Requested one-time target conflicts with this category’s fixed preference.');
            }
            const effectiveTarget = requested ? { mode: 'explicit', provider: requested.provider, model: requested.model, reasoningEffort: requested.reasoningEffort } : fixedTarget;
            relevant.add(effectiveTarget.provider);
            const fixedProviders = [effectiveTarget.provider];
            const assertFixedAuth = () => {
                if (cat.effectiveTarget.mode === 'explicit')
                    assertAuthorizedRoute(this.access.grants(agent), parent, effectiveTarget);
            };
            assertFixedAuth();
            const checkFixedAuth = () => {
                try {
                    assertFixedAuth();
                }
                catch {
                    throw new DispatchChanged('authorization_changed');
                }
            };
            const verifyFixedTarget = async (activeSignal = prepareSignal) => {
                setStage('Fixed target preflight');
                catalogEpoch = this.generation;
                const fixedCatalog = await bounded(activeSignal, this.ctx.llm.listModels(effectiveTarget.provider));
                if (!fixedCatalog.some(m => m.id === effectiveTarget.model))
                    throw new DispatchChanged('target_not_listed', 'The fixed preference model is not advertised by its provider');
                const resolved = await bounded(activeSignal, this.ctx.llm.resolveCallConfig({
                    provider: effectiveTarget.provider, model: effectiveTarget.model,
                    ...(effectiveTarget.reasoningEffort === undefined ? {} : { reasoningEffort: ReasoningEffortId(effectiveTarget.reasoningEffort) }),
                }, activeSignal));
                if (resolved.provider !== effectiveTarget.provider || resolved.model !== effectiveTarget.model
                    || (effectiveTarget.reasoningEffort !== undefined && resolved.reasoningEffort !== effectiveTarget.reasoningEffort)) {
                    throw new DispatchChanged('target_tuple_changed');
                }
            };
            await verifyFixedTarget();
            if (catalogChanged(fixedProviders)) {
                check(null);
                await verifyFixedTarget();
            }
            if (requested) {
                setStage('One-time target confirmation');
                const approval = this.ctx.get('approval');
                if (!approval)
                    throw new PreparationRefused('One-time target requires host confirmation; no approval service is available');
                const tuple = JSON.stringify([requested.provider, requested.model, requested.reasoningEffort]);
                const reason = `Use ${tuple} for this ${args.category} delegation (${scenario.workload}/${scenario.depth}) only? This does not change model grants or saved routes.`;
                const outcome = await bounded(signal, approval.request({
                    agent, toolName, callId: exec.callId, reason,
                    displayReason: { en: reason, 'zh-CN': `仅本次为 ${args.category}（${scenario.workload}/${scenario.depth}）使用 ${tuple}？不会更改模型授权或保存的路由。` }, signal,
                }));
                if (outcome !== 'allowed-once')
                    throw new PreparationRefused('One-time target was not confirmed; no review, delegation or fallback was started');
                prepareSignal = preparationWindow();
                if (catalogChanged(fixedProviders)) {
                    check(null);
                    await verifyFixedTarget();
                }
            }
            const checkFixedFinal = () => { check(fixedProviders); checkFixedAuth(); checkTaskRevision(); };
            prepareSignal.throwIfAborted();
            checkFixedFinal();
            const selectedTuple = JSON.stringify([effectiveTarget.provider, effectiveTarget.model, effectiveTarget.reasoningEffort ?? null]);
            const review = {
                evidenceVersion: MODEL_EVIDENCE_VERSION, category, scenario, priority: policy.priority,
                reviewer: null, mode: 'best-effort', pool: 'fixed-rule', selection: requested ? 'confirmed-once' : 'fixed-rule',
                qualified: 1, reviewedCandidates: 0, nomination: selectedTuple, decision: { decision: 'fixed-rule' }, selected: selectedTuple,
            };
            const name = team ? 'team_route_delegate' : 'subagent';
            const body = JSON.stringify(team ? args : {
                prompt: buildCategoryPrompt(cat, args.prompt), description: args.description,
                ...(args.name === undefined ? {} : { name: args.name }),
                provider: effectiveTarget.provider, model: effectiveTarget.model,
                ...(effectiveTarget.reasoningEffort === undefined ? {} : { reasoning_effort: effectiveTarget.reasoningEffort }),
            });
            return this.submitDelegation(agent, exec, signal, step, initialRoot, toolName, definition, name, body, args.category, effectiveTarget, checkFixedFinal, review, catalogVerification(effectiveTarget.provider, checkFixedAuth, verifyFixedTarget));
        }
        // The migration overlay is local to reviewed dispatch. The stored default/category binding stays untouched.
        const lock = smart || reviewed?.useAutomaticPool === true ? undefined : cat.effectiveTarget;
        // Older reviewed profiles still pin explicit bindings (or the category-level inherited tuple).
        // Candidate selection narrows only an open choice; it cannot disable or relax a fixed rule.
        const selection = smart ? initial.config.candidatePool ?? [] : reviewed && usesCandidatePool(cat, reviewed) ? initial.config.candidatePool : undefined;
        if (smart && !selection?.length)
            throw smartNominationError('The saved candidate list is empty.');
        const needsDefaultEffort = lock?.mode === 'explicit' && lock.reasoningEffort === undefined;
        const canUse = (card, grants) => {
            if (!candidateSelected(selection, card))
                return false;
            if (card.retired || (lock?.mode === 'explicit' && (lock.provider !== card.provider || lock.model !== card.model || lock.reasoningEffort !== undefined && lock.reasoningEffort !== card.effort)))
                return false;
            // Explicit per-category inherit remains pinned unless the settings owner migrated the profile.
            if (cat.bindingSource === 'category' && lock?.mode === 'inherit' && (parent.provider !== card.provider || parent.model !== card.model || parent.reasoningEffort !== card.effort))
                return false;
            try {
                assertAuthorizedRoute(grants, parent, card);
                return true;
            }
            catch {
                return false;
            }
        };
        const nominate = async () => {
            setStage('Candidate qualification');
            const grants = this.access.grants(agent);
            const pool = [];
            const capabilities = new Map();
            const routes = new Map();
            // Probe only selected, authorized pairs. Read each provider catalog once, then each
            // model capability once, even if many effort rows select the same model.
            for (const row of smart ? selection ?? [] : this.cards.filter(c => canUse(c, grants))) {
                try {
                    assertAuthorizedRoute(grants, parent, row);
                }
                catch {
                    continue;
                }
                const models = routes.get(row.provider) ?? new Set();
                models.add(row.model);
                routes.set(row.provider, models);
            }
            if (smart && !routes.size)
                throw smartNominationError('No selected model is authorized for this session.');
            // Report how far selection actually got, without exposing provider errors, names or grant details.
            const observed = { catalog: false, listed: false, resolved: false, selectedEffort: false };
            for (const [provider, models] of routes) {
                prepareSignal.throwIfAborted();
                relevant.add(provider);
                const catalog = await bounded(prepareSignal, this.ctx.llm.listModels(provider).catch(() => undefined));
                if (!catalog)
                    continue;
                observed.catalog = true;
                for (const model of models) {
                    if (!catalog.some(m => m.id === model))
                        continue;
                    observed.listed = true;
                    try {
                        const info = await bounded(prepareSignal, this.ctx.llm.resolveModelInfo(provider, model, prepareSignal));
                        observed.resolved = true;
                        if (smart && (info.reasoning?.efforts.length ?? 0) > 128)
                            continue; // Unbounded adapter output is not evidence.
                        const efforts = info.reasoning?.efforts.map(e => String(e.id)) ?? [];
                        if (smart && !efforts.some(effort => isCandidateEffort(effort) && candidateSelected(selection, { provider, model, effort })))
                            continue;
                        observed.selectedEffort = true;
                        const cards = smart ? smartCardsForRoute(provider, model, efforts, this.cards) : this.cards.filter(c => c.provider === provider && c.model === model);
                        for (const card of cards) {
                            if (card.provider !== provider || card.model !== model || !canUse(card, grants) || (needsDefaultEffort && info.reasoning?.defaultEffort !== card.effort))
                                continue;
                            if (capabilities.has(tupleKey(card)))
                                continue;
                            capabilities.set(tupleKey(card), { efforts, image: info.inputModalities?.includes('image') === true, contextTokens: info.context?.contextWindow ?? null });
                            pool.push(card);
                        }
                    }
                    catch {
                        prepareSignal.throwIfAborted(); /* An unresolved candidate is never eligible. */
                    }
                }
            }
            prepareSignal.throwIfAborted();
            const qualified = rank(pool, capabilities, policy, category, scenario);
            // Intersect *after* qualification against every peer. A requested singleton cannot lower the quality bar.
            const ranked = requested ? qualified.filter(({ card }) => card.provider === requested.provider && card.model === requested.model && card.effort === requested.reasoningEffort) : qualified;
            return { ranked, qualified, observed, pool };
        };
        let nomination = await nominate();
        // Re-read only discovery evidence, with a bounded budget during repeated refreshes.
        const recheckNomination = async () => {
            for (let attempt = 0; attempt < 2 && scopedCatalog && catalogChanged(); attempt++) {
                catalogEpoch = this.generation;
                check();
                nomination = await nominate();
            }
            check();
        };
        await recheckNomination();
        check();
        let { ranked } = nomination;
        const { observed, pool } = nomination;
        if (smart && !ranked.length) {
            const reason = !observed.catalog ? 'No authorized provider catalog could be read.'
                : !observed.listed ? 'No selected authorized model was found in the available catalogs.'
                    : !observed.resolved ? 'Live model capabilities could not be verified for any listed selection.'
                        : !observed.selectedEffort ? 'No selected model had a verified eligible reasoning effort matching the saved list.'
                            : !pool.length ? 'No eligible capability evidence was found for the selected live model and effort.'
                                : !nomination.qualified.length ? 'No eligible candidate matched this task and its capability requirements.'
                                    : 'The one-time target is not in the qualified group for this task.';
            throw smartNominationError(reason);
        }
        if (!ranked.length)
            throw new PreparationRefused('No qualified exact model/effort candidate (candidate selection, evidence, authorization, lock, catalog, hard limits or retirement); no review or delegation was started. Do not substitute another target for a request.');
        const confirmedGrants = this.access.grants(agent);
        if (ranked.some(c => !canUse(c.card, confirmedGrants)))
            throw new PreparationRefused('Candidate authorization changed during nomination');
        if (requested) {
            // Ask inside the handler, not a pre-execute waterfall another listener can short-circuit. Never infer consent from tool arguments or transcript text.
            setStage('One-time target confirmation');
            const approval = this.ctx.get('approval');
            if (!approval)
                throw new PreparationRefused('One-time target requires host confirmation; no approval service is available');
            const tuple = JSON.stringify([requested.provider, requested.model, requested.reasoningEffort]);
            const reason = `Use ${tuple} for this ${args.category} delegation (${scenario.workload}/${scenario.depth}) only? This does not change model grants or saved routes.`;
            const outcome = await bounded(signal, approval.request({ agent, toolName, callId: exec.callId, reason,
                displayReason: { en: reason, 'zh-CN': `仅本次为 ${args.category}（${scenario.workload}/${scenario.depth}）使用 ${tuple}？不会更改模型授权或保存的路由。` }, signal }));
            if (outcome !== 'allowed-once')
                throw new PreparationRefused('One-time target was not confirmed; no review, delegation or fallback was started');
            // Human reading time is not API preparation time. Revalidate the live scope after the wait and again before submission.
            prepareSignal = preparationWindow();
            await recheckNomination();
            check();
            ranked = nomination.ranked;
            if (!ranked.length || !canUse(ranked[0].card, this.access.grants(agent)))
                throw new PreparationRefused('Requested child eligibility or authorization changed before review');
        }
        let candidate = ranked[0];
        let verdict = { decision: 'not-configured' };
        if (reviewer) {
            setStage('Reviewer preparation');
            if (ranked.length > 99)
                throw new PreparationRefused('Reviewer shortlist exceeds its bounded vocabulary; narrow the candidate list');
            if (this.cards.some(c => c.retired && c.provider === reviewer.provider && c.model === reviewer.model))
                throw new PreparationRefused('Reviewer model is retired; no delegation was started');
            this.coverage.assertReviewer(reviewer.provider);
            const reviewerProviders = scopedCatalog ? [reviewer.provider] : relevant;
            const prepareReviewer = async () => {
                if (scopedCatalog)
                    catalogEpoch = this.generation;
                const reviewers = await bounded(prepareSignal, this.ctx.llm.listModels(reviewer.provider));
                if (!reviewers.some(m => m.id === reviewer.model))
                    throw new PreparationRefused('Authorized reviewer is absent from its provider catalog');
                return bounded(prepareSignal, this.ctx.llm.prepareCall({ provider: reviewer.provider, model: reviewer.model, maxTokens: reviewMaxTokens }, prepareSignal));
            };
            let call = await prepareReviewer();
            if (scopedCatalog && catalogChanged(reviewerProviders)) {
                check(null);
                this.coverage.assertReviewer(reviewer.provider);
                call = await prepareReviewer();
            }
            check(reviewerProviders);
            this.coverage.assertReviewer(reviewer.provider);
            prepareSignal.throwIfAborted();
            if (call.config.provider !== reviewer.provider || call.config.model !== reviewer.model || call.config.maxTokens !== reviewMaxTokens || call.config.stop !== undefined)
                throw new PreparationRefused('Prepared reviewer route or response controls differ from the authorized request');
            const reviewGrants = this.access.grants(agent);
            if (ranked.some(c => !canUse(c.card, reviewGrants)))
                throw new PreparationRefused('Candidate authorization changed before review');
            setStage('Reviewer stream');
            const stream = call.stream(reviewRequest(call.config, reviewerPayload(ranked, category, scenario, policy.priority), prepareSignal));
            const text = await bounded(prepareSignal, reviewText(stream, prepareSignal));
            ({ candidate, verdict } = checkedVerdict(text, ranked, category, scenario));
        }
        const card = candidate.card;
        const target = { mode: 'explicit', provider: card.provider, model: card.model, reasoningEffort: card.effort };
        const finalProviders = scopedCatalog ? [card.provider] : relevant;
        const checkSelectedAuth = () => {
            if (reviewer)
                this.coverage.assertReviewer(reviewer.provider);
            if (!canUse(card, this.access.grants(agent)))
                throw new DispatchChanged('authorization_changed');
        };
        const checkFinal = () => { check(finalProviders); checkSelectedAuth(); checkTaskRevision(); };
        const verifyFinalTarget = async (activeSignal = prepareSignal) => {
            setStage('Selected target preflight');
            if (scopedCatalog)
                catalogEpoch = this.generation;
            const finalCatalog = await bounded(activeSignal, this.ctx.llm.listModels(card.provider));
            if (!finalCatalog.some(m => m.id === card.model))
                throw new DispatchChanged('target_not_listed', 'Selected child is no longer advertised');
            const finalInfo = await bounded(activeSignal, this.ctx.llm.resolveModelInfo(card.provider, card.model, activeSignal));
            if (needsDefaultEffort && finalInfo.reasoning?.defaultEffort !== card.effort)
                throw new PreparationRefused('The explicit model default effort is unknown or changed; no delegation was started');
            const finalCaps = new Map([[tupleKey(card), { efforts: finalInfo.reasoning?.efforts.map(e => String(e.id)) ?? [], image: finalInfo.inputModalities?.includes('image') === true, contextTokens: finalInfo.context?.contextWindow ?? null }]]);
            if (!rank([card], finalCaps, policy, category, scenario).length)
                throw new DispatchChanged('target_capabilities_changed', 'Selected child capabilities changed before submission');
            const resolved = await bounded(activeSignal, this.ctx.llm.resolveCallConfig({ provider: card.provider, model: card.model, reasoningEffort: ReasoningEffortId(card.effort) }, activeSignal));
            if (resolved.provider !== card.provider || resolved.model !== card.model || resolved.reasoningEffort !== card.effort)
                throw new DispatchChanged('target_tuple_changed');
        };
        await verifyFinalTarget();
        if (scopedCatalog && catalogChanged(finalProviders)) {
            check(null);
            await verifyFinalTarget();
        }
        prepareSignal.throwIfAborted();
        checkFinal();
        const nominee = ranked[0];
        const score = scenario.workload === 'repository-code' ? nominee.card.benchmark?.codingPct
            : scenario.workload === 'terminal' ? nominee.card.benchmark?.terminalPct : null;
        const measured = typeof score === 'number' && Number.isFinite(score);
        const review = { evidenceVersion: MODEL_EVIDENCE_VERSION, category, scenario, priority: policy.priority,
            ...(smart ? { reviewer: reviewer ? { provider: reviewer.provider, model: reviewer.model } : null } : {}),
            mode: smart ? 'best-effort' : 'required', pool: smart ? 'user-selected' : reviewed?.useAutomaticPool ? 'automatic' : 'configured', selection: requested ? 'confirmed-once' : 'ranked',
            qualified: nomination.qualified.length, reviewedCandidates: reviewer ? ranked.length : 0, nomination: tupleKey(nominee.card), decision: verdict, selected: tupleKey(card),
            nominationReason: { taskEvidence: !measured ? 'qualitative task prior (not measured)' : scenario.workload === 'repository-code' ? 'FrontierCode-AA' : 'Terminal-Bench',
                categoryPrior: nominee.card.strengths.includes(category), qualityBand: !measured ? 'qualitative task fit' : scenario.depth === 'routine' ? 'routine competence tier' : 'complex peer band',
                peerOrder: policy.priority === 'speed' ? 'time then cost' : 'cost then time', costBasis: nominee.card.costUsdPerTask !== null ? 'route estimate' : nominee.cost !== null ? 'public API benchmark proxy' : 'unknown',
                durationBasis: nominee.card.durationSeconds !== null ? 'route estimate' : nominee.seconds !== null ? 'public benchmark proxy' : 'unknown' } };
        const name = team ? 'team_route_delegate' : 'subagent';
        const body = JSON.stringify(team ? args : { prompt: buildCategoryPrompt(cat, args.prompt), description: args.description,
            ...(args.name === undefined ? {} : { name: args.name }), provider: card.provider, model: card.model, reasoning_effort: card.effort });
        return this.submitDelegation(agent, exec, signal, step, initialRoot, toolName, definition, name, body, args.category, target, checkFinal, review, scopedCatalog ? catalogVerification(card.provider, checkSelectedAuth, verifyFinalTarget) : undefined);
    }
}
//# sourceMappingURL=reviewed-dispatch.js.map