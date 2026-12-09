import { realpathSync } from 'node:fs';
import { isAbsolute, relative, sep } from 'node:path';
import { mapQuotaGroupsToFamilies } from "../engines/agy/runtime/account-quota.js";
import { classifyModelFamily } from "../../core/agy-account-routing.js";
import { BUILTIN_AGENT_MANIFESTS } from "../../core/agent-adapter.js";
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { agyTranscript, evaluateAgyPermissionRequest, runAgyAcpTurn } from "../dsh/local-agent-acp.js";
import { parseAgyModelsOutput, parseAgyUsageOutput } from "../../core/local-agents.js";
import { cliProbe, envForLocalAgent } from "./cli.js";
const execFileAsync = promisify(execFile);
const AGY_PROBE_TIMEOUT_MS = 25_000;
const AGY_USAGE_TIMEOUT_MS = 10_000;
async function probeAgyUsage(command, signal) {
    try {
        const { stdout } = await execFileAsync(command, ['-p', '/usage'], {
            timeout: AGY_USAGE_TIMEOUT_MS,
            maxBuffer: 512 * 1024,
            env: envForLocalAgent('agy', command),
            ...(signal ? { signal } : {}),
        });
        return parseAgyUsageOutput(stdout);
    }
    catch {
        return undefined;
    }
}
async function probeAgyModels(command, signal) {
    const usagePromise = probeAgyUsage(command, signal);
    try {
        const { stdout, stderr } = await execFileAsync(command, ['models'], {
            timeout: AGY_PROBE_TIMEOUT_MS,
            maxBuffer: 2 * 1024 * 1024,
            env: envForLocalAgent('agy', command),
            ...(signal ? { signal } : {}),
        });
        const combined = `${stdout}\n${stderr}`;
        if (/not authenticated|authentication required|sign in|please login/i.test(combined) && !stdout.includes('\t')) {
            return { models: [], signedIn: false, error: 'AGY CLI is not signed in' };
        }
        const models = parseAgyModelsOutput(stdout);
        if (models.length === 0) {
            return { models: [], error: stderr.trim() || 'AGY CLI returned no available models' };
        }
        const quota = await usagePromise;
        return { models, signedIn: true, ...(quota ? { quota } : {}) };
    }
    catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        const signedOut = /not authenticated|authentication required|sign in/i.test(detail);
        return {
            models: [],
            ...(signedOut ? { signedIn: false } : {}),
            error: signedOut ? 'AGY CLI is not signed in' : detail.slice(0, 240),
        };
    }
}
async function executeTurn(request) {
    const bridge = request.capabilityBridge;
    const agyFallbackPrefix = request.fallbackHistoryContext ?? request.fallbackHistoryPrompt;
    const outcome = await runAgyAcpTurn({
        command: request.command,
        cliModel: request.cliModel,
        ...(request.cliEffort ? { cliEffort: request.cliEffort } : {}),
        prompt: request.prompt,
        ...(request.systemInstructions ? { systemInstructions: request.systemInstructions } : {}),
        ...(agyFallbackPrefix ? { fallbackHistoryPrompt: agyFallbackPrefix } : {}),
        cwd: request.cwd,
        allowWrite: request.allowWrite,
        agyPermissionReview: request.agyPermissionReview === true,
        ...(request.agyLiveTerminalPolicy ? { agyLiveTerminalPolicy: request.agyLiveTerminalPolicy } : {}),
        timeoutMs: request.timeoutMs,
        signal: request.signal,
        ...(request.resumeThreadId ? { resumeThreadId: request.resumeThreadId } : {}),
        ...(request.turnIndex !== undefined ? { turnIndex: request.turnIndex } : {}),
        ...(bridge
            ? {
                bridgeServerName: bridge.serverName,
                resolveMcpServers: ({ mcpHttp }) => [bridge.toAcpMcpServer({ preferHttp: mcpHttp })],
            }
            : {}),
        ...(request.onEvent ? { onEvent: request.onEvent } : {}),
    });
    return {
        response: outcome.response,
        durationMs: outcome.durationMs,
        ...(outcome.threadId ? { threadId: outcome.threadId } : {}),
        ...(outcome.usage ? { usage: outcome.usage } : {}),
        continuationMode: outcome.continuationMode,
        ...(outcome.systemDelivery ? { systemDelivery: outcome.systemDelivery } : {}),
    };
}
export function createLegacyAgyAdapter() {
    const manifest = { ...BUILTIN_AGENT_MANIFESTS.agy, supportsStrictReadOnly: false, multiAccount: false };
    return { manifest, probe: cliProbe(manifest.id, manifest.label, probeAgyModels), executeTurn };
}
function accountStatus(account, now) {
    const samples = mapQuotaGroupsToFamilies(account.quota?.groups ?? []);
    const windows = [];
    const modelGroupQuotas = {};
    for (const family of ['gemini-pro', 'gemini-flash', 'claude', 'gpt', 'other']) {
        const state = account.families[family];
        const values = [];
        for (const key of ['fiveHour', 'sevenDay']) {
            const bucket = samples[family]?.[key] ?? state?.[key];
            if (!bucket || (bucket.resetAt !== undefined && bucket.resetAt <= now))
                continue;
            const remaining = bucket.remainingFraction * 100;
            values.push(remaining);
            windows.push({ group: family, label: key === 'fiveHour' ? '5h' : '7d', usedPercent: 100 - remaining,
                remainingPercent: remaining, ...(bucket.resetAt ? { resetsAt: bucket.resetAt } : {}) });
        }
        const remaining = Math.min(...values);
        modelGroupQuotas[family] = (state?.cooldownUntil ?? 0) > now || remaining === 0 ? 'exhausted'
            : remaining <= 20 ? 'warning' : values.length ? 'ok' : 'unknown';
    }
    modelGroupQuotas.gemini = modelGroupQuotas['gemini-pro'];
    const reported = Object.values(modelGroupQuotas).filter(q => q !== 'unknown');
    const quotaState = reported.length === 0 ? 'unknown' : reported.every(q => q === 'exhausted') ? 'exhausted'
        : reported.some(q => q !== 'ok') ? 'warning' : 'ok';
    return { accountId: account.id, label: account.label, preferred: account.isPreferred === true,
        signedIn: account.enabled && (account.authStatus === 'logged_in' || (account.authStatus === 'unknown' && !!account.quota)) && !account.tosBlocked && !account.verificationRequired,
        modelGroupQuotas, quotaState, ...(quotaState !== 'unknown' ? { quota: { windows, status: quotaState, probedAt: account.quota?.sampledAt ?? now } } : {}) };
}
export function createEmbeddedAgyAdapter(engine) {
    const manifest = BUILTIN_AGENT_MANIFESTS.agy;
    const cli = createLegacyAgyAdapter();
    return {
        get manifest() {
            if (!engine.active || !engine.accounts.getAccountStates().length)
                return cli.manifest;
            return engine.canConfine() ? manifest : { ...manifest, supportsStrictReadOnly: false };
        },
        hasConfiguration: () => !engine.active || engine.accounts.getAccountStates().length > 0,
        async probe(entry, options) {
            const status = { id: manifest.id, label: manifest.label, enabled: entry.enabled, probedAt: Date.now() };
            if (!engine.active)
                return { ...status, available: false, models: [], coInstallConflict: engine.getCoInstallConflict(), error: 'AGY co-install conflict: ' + engine.getCoInstallConflict().reason };
            if (!engine.getConfig().enabled)
                return { ...status, available: false, models: [], error: 'AGY ACP disabled' };
            if (!engine.accounts.getAccountStates().length)
                return cli.probe(entry, options);
            const command = engine.resolveBin();
            if (entry.enabled && command) {
                const candidates = engine.pool.getAccountHealthSnapshots().filter(a => a.enabled && a.authStatus !== 'not_logged_in');
                for (const account of candidates) {
                    options?.signal?.throwIfAborted();
                    await engine.pool.refreshAccountQuota(account.id, { maxAgeMs: 60_000, ...(options?.signal ? { signal: options.signal } : {}) }).catch(() => { });
                }
                // Join any startup probe before caching a partially populated multi-account catalog.
                // The pool serves its warm catalog without launching another process.
                if (candidates.length) {
                    await engine.pool.refreshModels(undefined, options?.signal).catch(() => { });
                }
            }
            options?.signal?.throwIfAborted();
            const accounts = engine.pool.getAccountHealthSnapshots().map(a => accountStatus(a, Date.now()));
            const models = engine.pool.getStatus().models.map(m => ({
                id: m.value, label: m.name, efforts: m.efforts, quotaGroup: classifyModelFamily(m.value),
                ...(m.nativeEffort ? { defaultEffort: m.nativeEffort } : {}),
            }));
            const signedIn = accounts.some(a => a.signedIn);
            return { ...status, models, accounts, signedIn, available: Boolean(command && signedIn && models.length),
                ...(command ? { command } : { unavailableReason: 'missing-executable' }) };
        },
        async executeTurn(request) {
            request.signal.throwIfAborted();
            if (!engine.active || !engine.getConfig().enabled)
                throw new Error('Embedded AGY ACP unavailable');
            const profiles = engine.pool.getAccountHealthSnapshots();
            if (!profiles.length && !request.accountId && !request.requiresStrictReadOnly)
                return cli.executeTurn(request);
            const id = request.accountId ?? (profiles.length === 1 ? profiles[0]?.id : undefined);
            const check = () => {
                const profile = engine.pool.getAccountHealthSnapshots().find(a => a.id === id);
                const account = profile && accountStatus(profile, Date.now());
                if (!id || !account?.signedIn || account.modelGroupQuotas?.[classifyModelFamily(request.cliModel)] === 'exhausted' ||
                    !engine.accounts.isAccountEligible(id, request.cliModel))
                    throw new Error('Selected AGY account unavailable for this model');
            };
            check();
            if (!id)
                throw new Error('Missing delegated account');
            const signal = AbortSignal.any([request.signal, AbortSignal.timeout(request.timeoutMs)]);
            const events = agyTranscript(request);
            const opts = {
                ...(request.cliEffort ? { effort: request.cliEffort } : {}),
                ...(request.resumeThreadId ? { resumeThreadId: request.resumeThreadId } : {}),
                ...(request.capabilityBridge ? { mcpServers: http => [request.capabilityBridge.toAcpMcpServer({ preferHttp: http })] } : {}),
                onUpdate: update => events.update({ ...update }),
            };
            const prompt = [request.systemInstructions, request.prompt].filter(Boolean).join('\n\n');
            const start = Date.now();
            const parent = request.parentAgent;
            const delegation = engine.delegation;
            if (!parent || !delegation)
                throw new Error('AGY requires an identified delegation parent');
            const child = !request.allowWrite && engine.canConfine();
            if (request.requiresStrictReadOnly && !child)
                throw new Error('AGY requires a live read-only child session');
            const policy = () => {
                check();
                const live = request.agyLiveTerminalPolicy?.();
                if (live && (!live.active || (request.allowWrite && !live.allowWrite)))
                    throw new Error('AGY delegation authority expired');
                const owner = engine.pool.policy(parent.session.id);
                if (request.allowWrite && owner.mode !== 'danger-full-access') {
                    const cwd = realpathSync.native(request.cwd);
                    const within = [owner.workspaceRoot, ...(owner.additionalWritableRoots ?? [])].some(root => {
                        const path = relative(realpathSync.native(root), cwd);
                        return path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path);
                    });
                    if (owner.mode === 'read-only' || !within)
                        throw new Error('Delegated workspace is outside the parent write policy');
                }
                return { ...owner, mode: request.allowWrite ? 'workspace-write' : 'read-only',
                    additionalWritableRoots: [], workspaceRoot: request.cwd };
            };
            const receipt = child
                ? await delegation.runReadOnly({ parent, accountId: id, model: request.cliModel, cwd: request.cwd, prompt, signal }, opts)
                : await delegation.withParentAuthority(parent, signal, scoped => engine.pool.runDelegatedPrompt(id, request.cliModel, prompt, policy, policy, scoped, opts, frame => evaluateAgyPermissionRequest(frame, { cwd: request.cwd, allowWrite: request.allowWrite,
                    ...(request.capabilityBridge ? { bridgeServerName: request.capabilityBridge.serverName } : {}) })));
            events.finishText();
            return { response: receipt.text, durationMs: Date.now() - start, threadId: receipt.acpSessionId,
                continuationMode: request.resumeThreadId ? 'resumed_thread' : 'new_thread',
                ...(receipt.usage ? { usage: { ...receipt.usage } } : {}) };
        },
    };
}
//# sourceMappingURL=agy-adapter.js.map