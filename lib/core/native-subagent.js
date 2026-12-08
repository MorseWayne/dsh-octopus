import { resolveActiveRegistry } from "./active-registry.js";
import { isBuiltinId } from "./categories.js";
import { effectiveLocalAgentsConfig, localAgentWritePolicySummary, } from "./local-agents.js";
import { HANDOFF } from "./handoff.js";
import { CATEGORY_METADATA_BOUNDARY, promptString } from "./prompt-metadata.js";
const routeKey = (route) => JSON.stringify([route?.provider, route?.model, route?.reasoningEffort ?? null]);
function isAuthorized(route, session) {
    const allowed = session?.authorizedRoutes;
    if (allowed === undefined)
        return true;
    if (allowed === null)
        return session?.parentRoute?.provider === route.provider && session.parentRoute.model === route.model;
    return allowed.some(({ provider, model }) => provider === route.provider && model === route.model);
}
export function projectSessionPlan(registry, session) {
    if (session?.authorizationUnavailable)
        throw new Error(AUTHORIZATION_UNAVAILABLE);
    const entries = [];
    const groups = new Map();
    let inheritAllowed = false;
    for (const entry of registry.entries) {
        const identity = { category: entry.id, entry };
        const target = entry.effectiveTarget;
        if (target.mode === 'inherit') {
            entries.push({ ...identity, mode: 'inherit' });
            inheritAllowed = true;
            continue;
        }
        const { provider, model, reasoningEffort } = target;
        const route = { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) };
        if (!isAuthorized(route, session)) {
            entries.push({ ...identity, mode: 'unauthorized', route });
            inheritAllowed = true;
            continue;
        }
        const selected = { ...identity, mode: 'explicit', route };
        entries.push(selected);
        const key = routeKey(route);
        const group = groups.get(key);
        if (group)
            group.entries.push(selected);
        else
            groups.set(key, { route, entries: [selected] });
    }
    const explicitGroups = [...groups.values()];
    return { entries, explicitGroups, explicitRoutes: explicitGroups.map(({ route }) => route), inheritAllowed };
}
export function buildNativeRoutingPlan(config, session) {
    return projectSessionPlan(resolveActiveRegistry(config), session);
}
const AUTHORIZATION_UNAVAILABLE = 'authorization-unavailable: Cannot read Session model grants; explicit specialist routes are unverified.';
const NO_AUTHORIZED_ROUTES = 'No explicit specialist route is authorized in this Session.';
const LIVE_GRANT_HINT = 'For explicit routes, allow the needed models in the current host settings.';
const OWNER = 'One owner/deliverable, not keywords. Reuse fit owner: host `send_message` = delegation, even idle/approved implementation/small asks/needed history. Read-only stays read-only.';
const NEW_NATIVE = 'New host `subagent` (namespaced/bridged, not adapter-local): separately testable output, independent review or unfit/unresumable owner.';
const PHASE_RELAY = 'Relay (fresh `subagent`, not fork) only if heavy mostly irrelevant history + usable brief + likely multi-turn phase. No summary-only wakeup. Confirm old owner/writes settled; pass goal/done/evidence refs/constraints/next check.';
const BRIEF = 'Scope, checks, stop/hand-back criteria.';
const RECEIPT = 'Check unclear receipt/final & effects via child/files/messages before retry/sign-off.';
const SCOUT_HINT = 'Broad unknowns? May scout read-only. Clear scope/same model: owner.';
const WAIT_GUIDANCE = 'After delegation, continue independent work if available. If only waiting remains, briefly say what is pending and end the turn; child completion wakes you automatically. Never poll with `wait_agent` or `list_agents`. Only if the result is required in this turn, call `wait_agent` once with `timeout_ms` ≥ 180000.';
const WAIT_GUIDANCE_LOCAL = 'After delegation, continue independent work if available. If only waiting remains, briefly say what is pending and end the turn; completion wakes you automatically. Never poll with `wait_agent`, `list_agents`, or repeated `local_agent_result`. Only if a DSH subagent result is required in this turn, call `wait_agent` once with `timeout_ms` ≥ 180000.';
const WAIT_REMINDER = 'Only waiting? Say what is pending and end the turn; completion wakes you. No `wait_agent`/`list_agents` polling. Same-turn result required: one `wait_agent`, `timeout_ms` ≥ 180000.';
const WAIT_REMINDER_LOCAL = 'Only waiting? Say what is pending and end the turn; completion wakes you. No polling. Same-turn DSH result required: one `wait_agent`, `timeout_ms` ≥ 180000.';
function isLocalFirstActive(config, local) {
    return Boolean(local
        && local.readyAgents.length > 0
        && !config.reviewed
        && effectiveLocalAgentsConfig(config.localAgents).priority === 'local-first');
}
function localFirstLine(local, dshFallback) {
    const ready = local.readyAgents.join(', ');
    const write = localAgentWritePolicySummary(local.writePolicy);
    return `Local-first (${ready}; ${write}): omit \`agent\` to auto-select, runs in the background by default, and use \`resume_run_id\` to continue an existing local thread. Use ${dshFallback} for Team \`taskId\`, forks, or explicit DSH requests.`;
}
// Inherited routes still allow delegation, even when there is no route table to show.
function withRootWait(text, session, localFirst = false) {
    if (session?.isRoot !== true)
        return text;
    const wait = localFirst ? WAIT_GUIDANCE_LOCAL : WAIT_GUIDANCE;
    return text ? `${text}\n${wait}` : wait;
}
function tuple({ provider, model, reasoningEffort }) {
    return `(${promptString(provider)}, ${promptString(model)}${reasoningEffort === undefined ? '' : `, ${promptString(reasoningEffort)}`})`;
}
function specialistGroups(config, plan, session) {
    if (!config.behavior.guidance || session?.isRoot !== true || config.behavior.delegationMode === 'passive')
        return [];
    return plan.explicitGroups.filter(group => routeKey(group.route) !== routeKey(session?.parentRoute))
        .map(({ route, entries }) => ({ route, entries: entries.filter(({ entry }) => entry.proactive) }))
        .filter(({ entries }) => entries.length > 0);
}
function scoutHint(groups, localFirst = false, hasLocalScout = false) {
    if (localFirst && hasLocalScout) {
        return ['Broad unknowns? Delegate read-only `scout` via `local_agent_delegate` to isolate heavy exploration; read single known files directly.'];
    }
    return groups.some(({ entries }) => entries.some(({ category }) => category === 'scout')) ? [SCOUT_HINT] : [];
}
function proactiveInstruction(mode, localFirst = false) {
    const via = localFirst ? ' via `local_agent_delegate`' : '';
    if (mode === 'orchestrator') {
        return `Delegate substantive work by default${via} (plan, parallelize, verify/summarize). Direct only: trivial 1-step tasks or explicit user request.`;
    }
    return `Direct: simple/known/requested/unclear gain. If expertise/review/parallel work beats brief/wait/check costs: delegate${via}; verify/summarize.`;
}
function formatRoutes(plan, showBuiltinPurpose, proactive) {
    const labels = (entries) => entries.map(({ entry }) => {
        const purpose = showBuiltinPurpose && entry.origin === 'builtin' ? ` (${entry.shortPurposeEn})` : '';
        return `${entry.id}${purpose}${proactive?.has(entry.id) ? '*' : ''}`;
    }).join(', ');
    const lines = plan.explicitGroups.map(({ route, entries }) => `${tuple(route)}: ${labels(entries)}`);
    const inherit = plan.entries.filter(entry => entry.mode === 'inherit');
    const unauthorized = plan.entries.filter(entry => entry.mode === 'unauthorized');
    if (inherit.length || unauthorized.length) {
        const parts = [inherit.length ? labels(inherit) : '', unauthorized.length ? `${labels(unauthorized)} (configured route unauthorized)` : ''];
        lines.push(`Omit provider/model/reasoning_effort for host defaults or a compatible parent model: ${parts.filter(Boolean).join('; ')}`);
    }
    return lines;
}
function customMetadata({ entry }) {
    const fields = [entry.id, entry.purposeEn];
    if (entry.avoidEn !== undefined)
        fields.push(entry.avoidEn);
    return `[${fields.map(promptString).join(',')}]`;
}
function guidancePlan(config, session) {
    if (!config.behavior.guidance)
        return '';
    const registry = resolveActiveRegistry(config);
    if (!registry.entries.length)
        return '';
    if (session?.authorizationUnavailable)
        return AUTHORIZATION_UNAVAILABLE;
    return projectSessionPlan(registry, session);
}
export function buildNativeSubagentGuidance(config, session) {
    const plan = guidancePlan(config, session);
    if (typeof plan === 'string')
        return plan;
    const mode = config.behavior.delegationMode;
    const localFirst = session?.isRoot === true && isLocalFirstActive(config, session.localAgents)
        ? session.localAgents
        : undefined;
    if (!plan.explicitRoutes.length) {
        const unauthorizedNote = plan.entries.some(e => e.mode === 'unauthorized')
            ? `${NO_AUTHORIZED_ROUTES} New assignments: Omit provider/model/reasoning_effort on host \`subagent\` for host defaults or a compatible parent model. ${LIVE_GRANT_HINT}`
            : '';
        if (localFirst && mode !== 'passive') {
            const proactiveEntries = plan.entries.filter(({ entry }) => entry.proactive);
            if (proactiveEntries.length > 0) {
                const onDemandEntries = plan.entries.filter(({ entry }) => !entry.proactive);
                const lines = [
                    `${mode === 'orchestrator' ? 'Orchestrator' : 'Specialist-first'}: ${proactiveInstruction(mode, true)}`,
                    localFirstLine(localFirst, 'host `subagent`'),
                    `${BRIEF} ${HANDOFF} ${RECEIPT}`,
                    `Active category IDs: ${plan.entries.map(({ entry }) => entry.id).join(', ')}.${onDemandEntries.length ? ` On-demand only (prefer direct): ${onDemandEntries.map(({ entry }) => entry.id).join(', ')}.` : ''}`,
                    ...scoutHint([], true, proactiveEntries.some(({ category }) => category === 'scout')),
                    ...(unauthorizedNote ? [unauthorizedNote] : []),
                ];
                return withRootWait(lines.join('\n'), session, true);
            }
        }
        return withRootWait(unauthorizedNote, session);
    }
    const groups = specialistGroups(config, plan, session);
    const proactive = localFirst
        ? new Set(plan.entries.filter(({ entry }) => entry.proactive).map(({ category }) => category))
        : new Set(groups.flatMap(({ entries }) => entries.map(({ category }) => category)));
    const lines = [
        ...(proactive.size && mode !== 'passive' ? [`* ${mode === 'orchestrator' ? 'Orchestrator' : 'Specialist-first'}: ${proactiveInstruction(mode, Boolean(localFirst))}`] : []),
        ...(localFirst ? [localFirstLine(localFirst, 'host `subagent`')] : []),
        OWNER, NEW_NATIVE, PHASE_RELAY,
        'Full tuple. No disguises/rerouting `subagent_fork` or existing agents.',
        BRIEF, HANDOFF, RECEIPT,
        'Routes (provider, model, reasoning_effort); missing effort = omit it:',
        ...formatRoutes(plan, true, proactive),
    ];
    const custom = plan.entries.filter(({ entry }) => entry.origin === 'custom');
    if (custom.length)
        lines.push(`JSON [id,purpose,avoid?]. ${CATEGORY_METADATA_BOUNDARY}`, ...custom.map(customMetadata));
    lines.push(...scoutHint(groups, Boolean(localFirst), proactive.has('scout')));
    return withRootWait(lines.join('\n'), session, Boolean(localFirst));
}
export const REMINDER_SOURCE = 'team-router:reminder';
export const REMINDER_REFRESH_TURNS = 4;
export const SMART_REMINDER_REFRESH_TURNS = 4;
/** Called for a pending human turn. Its input is not yet part of visibleMessages. */
export function shouldEmitNativeSubagentReminder(nextReminderText, visibleMessages, refreshTurns = REMINDER_REFRESH_TURNS) {
    if (nextReminderText === '')
        return false;
    let turns = 1; // Include the pending turn once, even if its inbox contains several human inputs.
    let countedHuman = false;
    for (let i = visibleMessages.length - 1; i >= 0; i--) {
        const message = visibleMessages[i];
        if (message.sourceKind === REMINDER_SOURCE)
            return message.text !== nextReminderText || turns >= refreshTurns;
        if (message.role === 'assistant')
            countedHuman = false;
        else if (message.role === 'user' && message.sourceKind === 'user' && !countedHuman) {
            turns++;
            countedHuman = true;
        }
    }
    return true; // First reminder on this surface, including after compaction.
}
// The reminder can stand alone on a bridge. HANDOFF covers evidence, gaps and effects for every
// row; show the role-specific checks here, leaving the full checklist in the child's prompt.
const REMINDER_CHECK = {
    'visual-engineering': 'Screenshot/UI check; env',
    'frontend-engineering': 'State changes; pass/fail',
    'backend-data': 'API/data invariants; ok/error/compat',
    deep: 'Completed scope; E2E checks',
    debugging: 'Repro, cause proof, min fix or gaps',
    'code-review': 'File:line, severity',
    'verification-automation': 'Rerun cmds, pass/fail proof, coverage gaps',
    ultrabrain: 'Conclusions, options, tradeoffs',
    artistry: 'Distinct options, rationale, test plans',
    writing: 'Reader-ready; check claims',
    scout: 'Read-only: facts, path:line/URL/output excerpts, gaps. Aim ~5 KiB; explain thin evidence/overruns. Keep access blocks/counterevidence; no complex diagnosis.',
    quick: 'Result + direct check', unspecified: 'Result, basis, limits',
};
export function buildNativeSubagentReminder(config, session) {
    const { guidance, delegationMode } = config.behavior;
    if (!guidance || session.authorizationUnavailable || session.isRoot !== true || delegationMode === 'passive')
        return '';
    const plan = buildNativeRoutingPlan(config, session);
    const groups = specialistGroups(config, plan, session);
    const localFirst = isLocalFirstActive(config, session.localAgents) ? session.localAgents : undefined;
    if (localFirst) {
        const proactive = plan.entries.filter(({ entry }) => entry.proactive);
        if (!proactive.length)
            return '';
        const onDemand = plan.entries.filter(({ entry }) => !entry.proactive);
        const lines = [
            `[team-router: local-first/${delegationMode}] ${proactiveInstruction(delegationMode, true)}`,
            localFirstLine(localFirst, 'host `subagent` (`send_message` to reuse)'),
            WAIT_REMINDER_LOCAL,
            `Proactive categories: ${proactive.map(({ entry }) => entry.id).join(', ')}${onDemand.length ? ` (on-demand only: ${onDemand.map(({ entry }) => entry.id).join(', ')})` : ''}.`,
        ];
        if (groups.length > 0) {
            lines.push(`DSH specialist routes (provider,model,reasoning_effort; omit missing effort). ${CATEGORY_METADATA_BOUNDARY}`, ...groups.flatMap(({ route, entries }) => [
                tuple(route),
                ...entries.map(({ entry }) => `${entry.id}: ${isBuiltinId(entry.id) ? REMINDER_CHECK[entry.id] : promptString(entry.shortPurposeEn)}`),
            ]));
        }
        return lines.join('\n');
    }
    if (!groups.length)
        return '';
    return [
        `[team-router: ${delegationMode}] ${proactiveInstruction(delegationMode)}`,
        OWNER, NEW_NATIVE, PHASE_RELAY, RECEIPT, HANDOFF, WAIT_REMINDER, ...scoutHint(groups),
        `provider,model,reasoning_effort; omit missing effort. ${CATEGORY_METADATA_BOUNDARY}`,
        ...groups.flatMap(({ route, entries }) => [
            tuple(route),
            ...entries.map(({ entry }) => `${entry.id}: ${isBuiltinId(entry.id) ? REMINDER_CHECK[entry.id] : promptString(entry.shortPurposeEn)}`),
        ]),
    ].join('\n');
}
const SMART_CONTRACT = 'For plugin-managed new delegations use `smart_subagent` with an active category, workload and depth. Categories without a fixed model preference use the saved candidate list with required reviewer approval; categories with an explicit fixed preference honor their fixed model directly. If selection fails, report it; do not fall back to a different tool. Continue existing agents normally.';
function smartProactiveInstruction(mode, localFirst = false) {
    const primaryTool = localFirst ? '`local_agent_delegate`' : '`smart_subagent`';
    if (mode === 'orchestrator') {
        return `Delegate substantive work by default via ${primaryTool} (plan, parallelize independent work, verify and summarize). Direct only: trivial 1-step answers, reading 1-2 known files, tiny obvious edits, or explicit user request.`;
    }
    return `Direct: simple, small, known, or directly requested work. If specialist capability, independent review, parallel independent work, or broad read-only scouting beats brief/wait/check costs: delegate via ${primaryTool}; verify and summarize.`;
}
function smartRunnableCategories(config, entries, localFirst = false) {
    const hasSmartPool = Boolean(config.smart?.reviewer) && (config.candidatePool?.length ?? 0) > 0;
    const runnable = localFirst ? entries : entries.filter(entry => entry.bindingSource === 'category' || hasSmartPool);
    return {
        proactive: runnable.filter(entry => entry.proactive),
        onDemand: runnable.filter(entry => !entry.proactive),
    };
}
export function buildSmartSubagentGuidance(config, local) {
    const entries = resolveActiveRegistry(config).entries;
    const smartIds = entries.filter(entry => entry.bindingSource === 'default').map(entry => entry.id);
    const fixedIds = entries.filter(entry => entry.bindingSource === 'category').map(entry => entry.id);
    const reviewerNote = config.smart?.reviewer
        ? `Independent review is required (${config.smart.reviewer.provider}/${config.smart.reviewer.model}) for smart-routed categories.`
        : 'Smart routing requires a reviewer model to be selected in Team Router settings before smart-routed categories can run.';
    const mode = config.behavior.delegationMode;
    const localFirst = isLocalFirstActive(config, local) ? local : undefined;
    const { proactive, onDemand } = smartRunnableCategories(config, entries, Boolean(localFirst));
    const lines = [];
    if (config.behavior.guidance && mode !== 'passive' && proactive.length > 0) {
        lines.push(`${mode === 'orchestrator' ? 'Orchestrator' : 'Specialist-first'}: ${smartProactiveInstruction(mode, Boolean(localFirst))}`);
        if (localFirst) {
            lines.push('One owner/deliverable, not keywords. Reuse fit existing local runs via `local_agent_delegate` (`resume_run_id`) and DSH subagents via `send_message` (read-only stays read-only). Only start a new run for parallel/separately testable work, independent review, or an unfit/unresumable owner—never split trivial serial steps.');
        }
        else {
            lines.push('One owner/deliverable, not keywords. Reuse fit existing agents via `send_message` (counts as delegation; read-only stays read-only). Only open a new `smart_subagent` for parallel/separately testable work, independent review, or an unfit/unresumable owner—never split trivial serial steps.');
        }
        lines.push(`${BRIEF} ${HANDOFF} ${RECEIPT}`);
        if (proactive.some(entry => entry.id === 'scout')) {
            lines.push(localFirst
                ? 'Broad unknowns? Delegate read-only `scout` via `local_agent_delegate` to isolate heavy exploration; read single known files directly.'
                : 'Broad unknowns? May delegate read-only `scout` via `smart_subagent` to isolate heavy exploration; read single known files directly.');
        }
    }
    // The runtime calls the smart builders only for the live root.
    if (config.behavior.guidance)
        lines.push(localFirst ? WAIT_GUIDANCE_LOCAL : WAIT_GUIDANCE);
    if (localFirst) {
        lines.push(`${localFirstLine(localFirst, '`smart_subagent`')} Do not bypass plugin routing with raw \`subagent\`. ${reviewerNote}`);
    }
    else {
        lines.push(`${SMART_CONTRACT} ${reviewerNote}`);
    }
    const activePart = `Active category IDs: ${entries.map(entry => entry.id).join(', ')}.`;
    const smartPart = smartIds.length ? ` Smart-routed: ${smartIds.join(', ')}.` : '';
    const fixedPart = fixedIds.length ? ` Fixed-preference category IDs (honored directly): ${fixedIds.join(', ')}.` : '';
    const onDemandPart = config.behavior.guidance && mode !== 'passive' && onDemand.length
        ? ` On-demand only (prefer direct): ${onDemand.map(entry => entry.id).join(', ')}.`
        : '';
    lines.push(`${activePart}${smartPart}${fixedPart}${onDemandPart}`);
    const custom = entries.filter(entry => entry.origin === 'custom');
    if (config.behavior.guidance && custom.length) {
        lines.push(`JSON [id,purpose,avoid?]. ${CATEGORY_METADATA_BOUNDARY}`);
        for (const entry of custom) {
            const fields = entry.avoidEn !== undefined ? [entry.id, entry.purposeEn, entry.avoidEn] : [entry.id, entry.purposeEn];
            lines.push(`[${fields.map(promptString).join(',')}]`);
        }
    }
    return lines.join('\n');
}
export function buildSmartSubagentReminder(config, local) {
    const { guidance, delegationMode } = config.behavior;
    if (!config.smart || !guidance || delegationMode === 'passive')
        return '';
    const entries = resolveActiveRegistry(config).entries;
    const localFirst = isLocalFirstActive(config, local) ? local : undefined;
    const { proactive, onDemand } = smartRunnableCategories(config, entries, Boolean(localFirst));
    if (!proactive.length)
        return '';
    if (localFirst) {
        return [
            `[team-router: local-first/${delegationMode}] ${smartProactiveInstruction(delegationMode, true)}`,
            `${localFirstLine(localFirst, '`smart_subagent`/`send_message`')} Never fall back to raw \`subagent\`.`,
            WAIT_REMINDER_LOCAL,
            `Proactive categories: ${proactive.map(entry => entry.id).join(', ')}${onDemand.length ? ` (on-demand only: ${onDemand.map(entry => entry.id).join(', ')})` : ''}.`,
        ].join('\n');
    }
    return [
        `[team-router: smart/${delegationMode}] ${smartProactiveInstruction(delegationMode, false)}`,
        'Reuse fit existing agents via `send_message` instead of spawning duplicates. Do not fall back to raw `subagent` if `smart_subagent` fails.',
        WAIT_REMINDER,
        `Proactive categories: ${proactive.map(entry => entry.id).join(', ')}${onDemand.length ? ` (on-demand only: ${onDemand.map(entry => entry.id).join(', ')})` : ''}.`,
    ].join('\n');
}
export function buildTeamFallbackGuidance(config, session) {
    const plan = guidancePlan(config, session);
    if (typeof plan === 'string')
        return plan;
    if (!plan.explicitRoutes.length) {
        if (!plan.entries.some(e => e.mode === 'unauthorized'))
            return withRootWait('', session);
        const inherit = plan.entries.some(e => e.mode === 'inherit')
            ? ' For new assignments, check `team_route_status` for an active inherit category and delegate it with `team_route_delegate`.' : '';
        const diagnostic = `${NO_AUTHORIZED_ROUTES}${inherit} ${LIVE_GRANT_HINT}`;
        return inherit ? withRootWait(diagnostic, session) : diagnostic;
    }
    const categories = plan.entries.filter(({ mode }) => mode === 'explicit').map(({ category }) => category);
    const mode = config.behavior.delegationMode;
    const groups = specialistGroups(config, plan, session);
    return withRootWait([
        ...(mode !== 'passive' && groups.length ? [proactiveInstruction(mode)] : []),
        OWNER, NEW_NATIVE, PHASE_RELAY,
        'For those new assignments, Team Leads use `team_route_delegate` if host `subagent` lacks model selection. See `team_route_status` for active categories.',
        BRIEF, HANDOFF, RECEIPT,
        `Active authorized explicit categories: ${categories.join(', ')}.`, ...scoutHint(groups),
    ].join('\n'), session);
}
export function validateNativeSubagentCall(config, args, session) {
    if (!config.behavior.strict)
        return { ok: true };
    if (typeof args !== 'object' || args === null || Array.isArray(args))
        return { ok: true };
    const descriptors = ['provider', 'model', 'reasoning_effort'].map(key => Object.getOwnPropertyDescriptor(args, key));
    if (descriptors.some(descriptor => descriptor && !Object.hasOwn(descriptor, 'value')))
        return { ok: true };
    const [provider, model, effort] = descriptors.map(descriptor => descriptor?.value === '' ? undefined : descriptor?.value);
    const omitted = provider === undefined && model === undefined && effort === undefined;
    const explicit = typeof provider === 'string' && provider.length > 0 && typeof model === 'string' && model.length > 0
        && (effort === undefined || (typeof effort === 'string' && effort.length > 0));
    if (!omitted && !explicit)
        return { ok: true }; // Malformed selection is the host's diagnostic.
    const registry = resolveActiveRegistry(config);
    if (!registry.entries.length)
        return { ok: true };
    if (session?.authorizationUnavailable)
        return { ok: false, reason: AUTHORIZATION_UNAVAILABLE };
    const plan = projectSessionPlan(registry, session);
    if (explicit) {
        const key = routeKey({ provider, model, ...(effort === undefined ? {} : { reasoningEffort: effort }) });
        if (plan.explicitRoutes.some(route => routeKey(route) === key))
            return { ok: true };
    }
    else if (plan.inheritAllowed)
        return { ok: true };
    const reason = omitted
        ? 'Strict task-category routing: every active category has an explicit route; specify an authorized configured tuple.'
        : 'Strict task-category routing: requested tuple does not match any active authorized category route.';
    return { ok: false, reason: [reason, 'Routes (provider, model, reasoning_effort); missing effort = omit it:', ...formatRoutes(plan, false)].join('\n') };
}
//# sourceMappingURL=native-subagent.js.map