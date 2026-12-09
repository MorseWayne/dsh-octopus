import { accessSync, constants } from 'node:fs';
import { execFile, spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { dirname, delimiter, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { LOCAL_AGENT_HOST_TOOLS_PATH, LOCAL_AGENT_IDS, LOCAL_AGENT_LABELS, LOCAL_AGENT_STATUS_PATH, LOCAL_AGENT_STATUS_TTL_MS, localDiscoveryKey, parseAgyModelsOutput, parseAgyUsageOutput, parseCodexModelList, parseCodexRateLimits, } from "../../core/local-agents.js";
import { hostPackageSources } from "./reviewed-coverage.js";
const execFileAsync = promisify(execFile);
const VERSION_TIMEOUT_MS = 5_000;
const CODEX_PROBE_TIMEOUT_MS = 12_000;
const AGY_PROBE_TIMEOUT_MS = 25_000;
const AGY_USAGE_TIMEOUT_MS = 10_000;
const noStore = { 'cache-control': 'no-store' };
function isExecutable(filePath) {
    try {
        accessSync(filePath, constants.X_OK);
        return true;
    }
    catch {
        return false;
    }
}
export function candidateBinaryPaths(id, env = process.env) {
    const home = env.HOME || homedir();
    const pathDirs = (env.PATH ?? '').split(delimiter).filter(Boolean);
    const commonDirs = [
        join(home, '.local', 'bin'),
        '/usr/local/bin',
        '/opt/homebrew/bin',
        ...(id === 'codex' ? [join(home, '.codex', 'packages', 'standalone', 'current', 'bin')] : []),
    ];
    const seen = new Set();
    const candidates = [];
    for (const dir of [...pathDirs, ...commonDirs]) {
        const full = resolve(dir, id);
        if (!seen.has(full)) {
            seen.add(full);
            candidates.push(full);
        }
    }
    return candidates;
}
export function resolveLocalAgentCommand(id, configuredCommand, env = process.env) {
    const custom = configuredCommand?.trim();
    if (custom) {
        if (custom.includes('/') || custom.includes('\\')) {
            const full = resolve(custom);
            return isExecutable(full)
                ? { command: full }
                : { error: `Configured ${id} executable not found or not executable: ${custom}` };
        }
        for (const dir of (env.PATH ?? '').split(delimiter).filter(Boolean)) {
            const full = resolve(dir, custom);
            if (isExecutable(full))
                return { command: full };
        }
        const homeBin = resolve(env.HOME || homedir(), '.local', 'bin', custom);
        if (isExecutable(homeBin))
            return { command: homeBin };
        return { error: `Configured ${id} executable "${custom}" not found on PATH` };
    }
    for (const candidate of candidateBinaryPaths(id, env)) {
        if (isExecutable(candidate))
            return { command: candidate };
    }
    return { error: `${id} CLI not detected` };
}
export function envWithBinaryDir(command, baseEnv = process.env) {
    const dir = dirname(command);
    const current = baseEnv.PATH ?? '';
    const parts = current.split(delimiter).filter(Boolean);
    if (parts.includes(dir))
        return { ...baseEnv };
    return { ...baseEnv, PATH: [dir, ...parts].join(delimiter) };
}
function ensureLoopbackNoProxy(env) {
    const existing = (env.NO_PROXY ?? env.no_proxy ?? '').split(',').map(s => s.trim()).filter(Boolean);
    for (const host of ['127.0.0.1', 'localhost']) {
        if (!existing.includes(host))
            existing.push(host);
    }
    const combined = existing.join(',');
    env.NO_PROXY = combined;
    env.no_proxy = combined;
}
export function envForLocalAgent(id, command, baseEnv = process.env) {
    const env = envWithBinaryDir(command, baseEnv);
    ensureLoopbackNoProxy(env);
    if (id === 'agy') {
        // Prevent AGY CLI from silently replacing itself mid-probe or mid-run.
        env.AGY_CLI_DISABLE_AUTO_UPDATE = 'true';
    }
    return env;
}
async function readVersion(id, command, signal) {
    try {
        const { stdout, stderr } = await execFileAsync(command, ['--version'], {
            timeout: VERSION_TIMEOUT_MS,
            env: envForLocalAgent(id, command),
            ...(signal ? { signal } : {}),
        });
        const text = (stdout || stderr).trim().split(/\r?\n/)[0]?.trim() ?? '';
        const match = /\d+\.\d+\.\d+(?:[-+.\w]*)?/.exec(text);
        return match ? match[0] : (text || undefined);
    }
    catch {
        return undefined;
    }
}
function readServiceTierFromConfigResult(result) {
    if (!result || typeof result !== 'object')
        return undefined;
    const cfg = result.config;
    if (!cfg || typeof cfg !== 'object')
        return undefined;
    const tier = cfg.service_tier;
    return typeof tier === 'string' && tier.trim() ? tier.trim() : undefined;
}
async function probeCodexAppServer(command, signal) {
    return new Promise((resolveProbe, rejectProbe) => {
        const child = spawn(command, ['app-server'], {
            stdio: ['pipe', 'pipe', 'pipe'],
            env: envWithBinaryDir(command),
            windowsHide: true,
        });
        let settled = false;
        let buffer = '';
        let stderrTail = '';
        let modelsResult;
        let signedIn;
        let quotaResult;
        let defaultServiceTier;
        let accountDone = false;
        let quotaDone = false;
        let configDone = false;
        let accountTimer;
        const cleanup = () => {
            clearTimeout(deadline);
            clearTimeout(accountTimer);
            signal?.removeEventListener('abort', onAbort);
            try {
                child.stdin.end();
            }
            catch { /* ignore */ }
            if (!child.killed) {
                try {
                    child.kill('SIGTERM');
                }
                catch { /* ignore */ }
            }
        };
        const finish = (value) => {
            if (settled)
                return;
            settled = true;
            cleanup();
            resolveProbe(value);
        };
        const fail = (error) => {
            if (settled)
                return;
            settled = true;
            cleanup();
            rejectProbe(error);
        };
        const onAbort = () => fail(new Error('Codex probe cancelled'));
        if (signal?.aborted) {
            onAbort();
            return;
        }
        signal?.addEventListener('abort', onAbort, { once: true });
        const deadline = setTimeout(() => {
            fail(new Error('codex app-server model probe timed out'));
        }, CODEX_PROBE_TIMEOUT_MS);
        const maybeFinish = () => {
            if (modelsResult === undefined)
                return;
            if (accountDone && quotaDone && configDone) {
                finish({
                    models: modelsResult,
                    ...(signedIn !== undefined ? { signedIn } : {}),
                    ...(quotaResult ? { quota: quotaResult } : {}),
                    ...(defaultServiceTier ? { defaultServiceTier } : {}),
                    ...(signedIn === false ? { error: 'Codex CLI is not signed in' } : {}),
                });
            }
            else if (!accountTimer) {
                // Don't wait long for account/read, rateLimits/read, or config/read once model/list is already complete.
                accountTimer = setTimeout(() => {
                    finish({
                        models: modelsResult,
                        ...(signedIn !== undefined ? { signedIn } : modelsResult.length > 0 ? { signedIn: true } : {}),
                        ...(quotaResult ? { quota: quotaResult } : {}),
                        ...(defaultServiceTier ? { defaultServiceTier } : {}),
                    });
                }, 900);
            }
        };
        child.on('error', err => fail(err));
        child.stdin.on('error', () => { });
        child.stderr.on('data', chunk => {
            stderrTail = (stderrTail + String(chunk)).slice(-500);
        });
        child.on('close', () => {
            if (settled)
                return;
            if (modelsResult !== undefined) {
                finish({
                    models: modelsResult,
                    ...(signedIn !== undefined ? { signedIn } : {}),
                    ...(quotaResult ? { quota: quotaResult } : {}),
                    ...(defaultServiceTier ? { defaultServiceTier } : {}),
                });
            }
            else {
                fail(new Error(`codex app-server exited before listing models${stderrTail.trim() ? `: ${stderrTail.trim()}` : ''}`));
            }
        });
        child.stdout.on('data', chunk => {
            buffer += String(chunk);
            let idx = buffer.indexOf('\n');
            while (idx >= 0) {
                const line = buffer.slice(0, idx).trim();
                buffer = buffer.slice(idx + 1);
                idx = buffer.indexOf('\n');
                if (!line)
                    continue;
                let msg;
                try {
                    msg = JSON.parse(line);
                }
                catch {
                    continue;
                }
                if (msg.id === 1) {
                    if (msg.error) {
                        const m = typeof msg.error.message === 'string'
                            ? msg.error.message : 'initialize failed';
                        fail(new Error(`codex app-server initialize failed: ${m}`));
                        return;
                    }
                    try {
                        child.stdin.write(`${JSON.stringify({ method: 'initialized' })}\n`);
                        child.stdin.write(`${JSON.stringify({ id: 2, method: 'model/list', params: {} })}\n`);
                        child.stdin.write(`${JSON.stringify({ id: 3, method: 'account/read', params: { refreshToken: false } })}\n`);
                        child.stdin.write(`${JSON.stringify({ id: 4, method: 'account/rateLimits/read', params: {} })}\n`);
                        child.stdin.write(`${JSON.stringify({ id: 5, method: 'config/read', params: {} })}\n`);
                    }
                    catch (err) {
                        fail(err instanceof Error ? err : new Error(String(err)));
                        return;
                    }
                }
                else if (msg.id === 2) {
                    if (msg.error) {
                        const m = typeof msg.error.message === 'string'
                            ? msg.error.message : 'model/list failed';
                        fail(new Error(`codex model/list failed: ${m}`));
                        return;
                    }
                    modelsResult = parseCodexModelList(msg.result);
                    maybeFinish();
                }
                else if (msg.id === 3) {
                    accountDone = true;
                    if (!msg.error && typeof msg.result === 'object' && msg.result !== null) {
                        const res = msg.result;
                        if (res.requiresOpenaiAuth === true && res.account === null)
                            signedIn = false;
                        else if (res.account !== null && res.account !== undefined)
                            signedIn = true;
                    }
                    maybeFinish();
                }
                else if (msg.id === 4) {
                    quotaDone = true;
                    if (!msg.error && msg.result !== undefined) {
                        quotaResult = parseCodexRateLimits(msg.result);
                    }
                    maybeFinish();
                }
                else if (msg.id === 5) {
                    configDone = true;
                    if (!msg.error && msg.result !== undefined) {
                        defaultServiceTier = readServiceTierFromConfigResult(msg.result);
                    }
                    maybeFinish();
                }
            }
        });
        try {
            child.stdin.write(`${JSON.stringify({
                id: 1,
                method: 'initialize',
                params: { clientInfo: { name: 'dsh_team_router', title: 'DSH Team Router', version: '2.4.0' } },
            })}\n`);
        }
        catch (err) {
            fail(err instanceof Error ? err : new Error(String(err)));
        }
    });
}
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
export async function probeSingleLocalAgent(id, config, signal) {
    const entryCfg = config.agents[id];
    const probedAt = Date.now();
    const base = {
        id,
        label: LOCAL_AGENT_LABELS[id],
        enabled: entryCfg.enabled,
        probedAt,
    };
    const resolved = resolveLocalAgentCommand(id, entryCfg.command);
    if (!resolved.command) {
        return { ...base, available: false, unavailableReason: 'missing-executable', models: [], ...(resolved.error ? { error: resolved.error } : {}) };
    }
    const command = resolved.command;
    const versionPromise = readVersion(id, command, signal);
    if (id === 'codex') {
        try {
            const [version, probe] = await Promise.all([versionPromise, probeCodexAppServer(command, signal)]);
            const available = probe.signedIn !== false && probe.models.length > 0;
            return {
                ...base,
                available,
                command,
                ...(probe.signedIn === false ? { unavailableReason: 'signed-out' } : {}),
                ...(version ? { version } : {}),
                ...(probe.signedIn !== undefined ? { signedIn: probe.signedIn } : {}),
                ...(probe.quota ? { quota: probe.quota } : {}),
                ...(probe.defaultServiceTier ? { defaultServiceTier: probe.defaultServiceTier } : {}),
                ...(probe.error ? { error: probe.error } : (!available ? { error: 'Codex CLI reported no available models' } : {})),
                models: probe.models,
            };
        }
        catch (err) {
            const version = await versionPromise;
            return {
                ...base,
                available: false,
                command,
                ...(version ? { version } : {}),
                models: [],
                error: err instanceof Error ? err.message.slice(0, 240) : String(err),
            };
        }
    }
    const [version, probe] = await Promise.all([versionPromise, probeAgyModels(command, signal)]);
    const available = probe.signedIn !== false && probe.models.length > 0;
    return {
        ...base,
        available,
        command,
        ...(probe.signedIn === false ? { unavailableReason: 'signed-out' } : {}),
        ...(version ? { version } : {}),
        ...(probe.signedIn !== undefined ? { signedIn: probe.signedIn } : {}),
        ...(probe.quota ? { quota: probe.quota } : {}),
        ...(probe.error ? { error: probe.error } : {}),
        models: probe.models,
    };
}
export class LocalAgentDiscovery {
    probeFn;
    ttlMs;
    cacheKey;
    cached;
    cachedAt = 0;
    inflight;
    constructor(options) {
        this.probeFn = options?.probeFn ?? probeSingleLocalAgent;
        this.ttlMs = options?.ttlMs ?? LOCAL_AGENT_STATUS_TTL_MS;
    }
    snapshot(config) {
        if (!this.cached || this.cacheKey !== localDiscoveryKey(config))
            return undefined;
        const expiresAt = this.cachedAt + this.ttlMs;
        return { agents: this.applyEnabledFlags(this.cached, config), checkedAt: this.cachedAt, expiresAt, fresh: Date.now() < expiresAt };
    }
    applyEnabledFlags(statuses, config) {
        return statuses.map(s => ({ ...s, enabled: config.agents[s.id].enabled }));
    }
    /** Synchronous view of currently cached ready enabled local agents (never blocks prompt rendering). */
    getCachedReadyAgents(config) {
        if (!this.cached || this.cacheKey !== localDiscoveryKey(config) || Date.now() >= this.cachedAt + this.ttlMs)
            return [];
        return this.cached
            .filter(s => config.agents[s.id].enabled && s.available && s.models.length > 0)
            .map(s => s.id);
    }
    /** Fast synchronous check of enabled local agents that are either cached-available or have an installed binary. */
    detectActiveAgents(config) {
        // Under local-first these are candidates, not a readiness assertion. Keep
        // the tool and prompt available until actual dispatch does its preflight.
        if (config.priority === 'local-first')
            return LOCAL_AGENT_IDS.filter(id => config.agents[id].enabled);
        const key = localDiscoveryKey(config);
        if (this.cached && this.cacheKey === key && Date.now() < this.cachedAt + this.ttlMs) {
            return this.cached
                .filter(s => config.agents[s.id].enabled && s.available && s.models.length > 0)
                .map(s => s.id);
        }
        return LOCAL_AGENT_IDS.filter(id => config.agents[id].enabled && Boolean(resolveLocalAgentCommand(id, config.agents[id].command).command));
    }
    invalidate() {
        this.cached = undefined;
        this.cachedAt = 0;
        this.inflight?.controller.abort();
        this.inflight = undefined;
    }
    async probeAll(config, options) {
        const signal = options?.signal;
        signal?.throwIfAborted();
        const key = localDiscoveryKey(config);
        if (this.cacheKey !== key) {
            this.invalidate();
            this.cacheKey = key;
        }
        let run = this.inflight?.promise;
        if (!run) {
            const dispatch = options?.dispatch;
            const retry = dispatch && !this.cached?.some(s => config.agents[s.id].enabled &&
                (dispatch === 'auto' || dispatch === s.id) && s.available && s.models.length > 0);
            if (!options?.forceRefresh && !retry && this.cached && Date.now() < this.cachedAt + this.ttlMs) {
                return this.applyEnabledFlags(this.cached, config);
            }
            // The bounded CLI probes belong to discovery, not to the first browser
            // or delegate waiting on them. Discard late results after a key change.
            const controller = new AbortController();
            const flight = Promise.all(LOCAL_AGENT_IDS.map(async (id) => {
                try {
                    return await this.probeFn(id, config, controller.signal);
                }
                catch {
                    controller.signal.throwIfAborted();
                    return { id, label: LOCAL_AGENT_LABELS[id], enabled: config.agents[id].enabled, available: false,
                        models: [], probedAt: Date.now(), error: 'CLI probe failed; readiness unconfirmed.' };
                }
            }))
                .then(results => {
                if (this.inflight?.promise === flight) {
                    this.cached = results;
                    this.cachedAt = Date.now();
                }
                return results;
            }).finally(() => { if (this.inflight?.promise === flight)
                this.inflight = undefined; });
            this.inflight = { controller, promise: flight };
            run = flight;
        }
        if (!signal)
            return this.applyEnabledFlags(await run, config);
        let abort;
        const cancelled = new Promise((_, reject) => {
            abort = () => reject(signal.reason);
            signal.addEventListener('abort', abort, { once: true });
            if (signal.aborted)
                abort();
        });
        try {
            return this.applyEnabledFlags(await Promise.race([run, cancelled]), config);
        }
        finally {
            signal.removeEventListener('abort', abort);
        }
    }
}
export function localAgentStatusRoute(getConfig, discovery) {
    return {
        path: `/${LOCAL_AGENT_STATUS_PATH}`,
        methods: ['GET'],
        requestBody: 'buffered',
        async fetch(request) {
            if (request.signal.aborted || request.method !== 'GET') {
                return Response.json({ error: 'invalid_request' }, { status: 400, headers: noStore });
            }
            const query = new URL(request.url).searchParams;
            const forceRefresh = query.get('refresh') === '1' || query.get('refresh') === 'true';
            try {
                const config = getConfig();
                if (query.get('snapshot') !== '1')
                    await discovery.probeAll(config, { forceRefresh, signal: request.signal });
                if (localDiscoveryKey(config) !== localDiscoveryKey(getConfig()))
                    return Response.json({ error: 'configuration_changed' }, { status: 409, headers: noStore });
                return Response.json(discovery.snapshot(config) ?? { agents: [] }, { headers: noStore });
            }
            catch (error) {
                return Response.json({ error: error instanceof Error ? error.message : 'probe_failed', agents: [] }, { status: 500, headers: noStore });
            }
        },
    };
}
export function localAgentHostToolsRoute(listTools) {
    return {
        path: `/${LOCAL_AGENT_HOST_TOOLS_PATH}`,
        methods: ['GET'],
        requestBody: 'buffered',
        async fetch(request) {
            if (request.signal.aborted || request.method !== 'GET') {
                return Response.json({ error: 'invalid_request' }, { status: 400, headers: noStore });
            }
            try {
                const tools = await listTools();
                return Response.json({ tools }, { headers: noStore });
            }
            catch (error) {
                return Response.json({ error: error instanceof Error ? error.message : 'catalog_unavailable', tools: [] }, { status: 500, headers: noStore });
            }
        },
    };
}
function verifiedOwnerConnection(ctx, value) {
    if (!value || typeof value !== 'object')
        return undefined;
    const sources = hostPackageSources(ctx);
    const pkg = '@deepseek-ai/dsh-client-connection';
    for (const req of sources)
        try {
            if (req(`${pkg}/package.json`).version !== '0.2.3-alpha.4')
                continue;
            const { API_PATH, HostConnectionService } = req(pkg);
            if (API_PATH === '/api' && HostConnectionService?.prototype === Object.getPrototypeOf(value)
                && !['fetch', 'createSharedFetchHandler', 'admit'].some(key => Object.hasOwn(value, key))) {
                return value;
            }
        }
        catch { /* Optional owner route unavailable on older or mock hosts. */ }
    return undefined;
}
export function installLocalAgentStatusRoute(ctx, getConfig, discovery, listHostTools) {
    ctx.inject(['connection'], child => {
        const connection = verifiedOwnerConnection(child, child.get('connection'));
        const disposeStatus = connection?.fetch.register(localAgentStatusRoute(getConfig, discovery));
        if (typeof disposeStatus === 'function') {
            child.effect(() => () => { void disposeStatus(); }, 'teamRouter.localAgentStatusRoute');
        }
        if (listHostTools) {
            const disposeHostTools = connection?.fetch.register(localAgentHostToolsRoute(listHostTools));
            if (typeof disposeHostTools === 'function') {
                child.effect(() => () => { void disposeHostTools(); }, 'teamRouter.localAgentHostToolsRoute');
            }
        }
    });
}
//# sourceMappingURL=local-agent-discovery.js.map