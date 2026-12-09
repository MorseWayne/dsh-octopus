import { OCTOPUS_STATUS_PATH, OCTOPUS_HOST_TOOLS_PATH, LOCAL_AGENT_HOST_TOOLS_PATH, LOCAL_AGENT_STATUS_PATH, LOCAL_AGENT_STATUS_TTL_MS, isBuiltinLocalAgentId, localDiscoveryKey } from "../../core/local-agents.js";
import { hostPackageSources } from "./reviewed-coverage.js";
import { resolveLocalAgentCommand } from "../agents/cli.js";
import { resolveAdapterRegistry, AgentAdapterRegistry } from "../agents/registry.js";
export { candidateBinaryPaths, envForLocalAgent, envWithBinaryDir, resolveLocalAgentCommand } from "../agents/cli.js";
const noStore = { 'cache-control': 'no-store' };
export async function probeSingleLocalAgent(id, config, signal) {
    return new AgentAdapterRegistry().get(id).probe(config.agents[id] ?? { enabled: true }, signal ? { signal } : {});
}
export class LocalAgentDiscovery {
    adapterRegistry;
    probeFn;
    ttlMs;
    cacheKey;
    cached;
    cachedAt = 0;
    inflight;
    constructor(options) {
        this.adapterRegistry = resolveAdapterRegistry(options);
        this.probeFn = options?.probeFn ?? ((id, config, signal) => this.adapterRegistry.get(id)
            .probe(config.agents[id] ?? { enabled: true }, signal ? { signal } : {}));
        this.ttlMs = options?.ttlMs ?? LOCAL_AGENT_STATUS_TTL_MS;
    }
    key(config) {
        return JSON.stringify([localDiscoveryKey(config), this.adapterRegistry.ids()]);
    }
    snapshot(config) {
        if (!this.cached || this.cacheKey !== this.key(config))
            return undefined;
        const expiresAt = this.cachedAt + this.ttlMs;
        return { agents: this.applyEnabledFlags(this.cached, config), checkedAt: this.cachedAt, expiresAt, fresh: Date.now() < expiresAt };
    }
    applyEnabledFlags(statuses, config) {
        return statuses.map(s => ({ ...s, enabled: (config.agents[s.id]?.enabled ?? true) }));
    }
    /** Synchronous view of currently cached ready enabled local agents (never blocks prompt rendering). */
    getCachedReadyAgents(config) {
        if (!this.cached || this.cacheKey !== this.key(config) || Date.now() >= this.cachedAt + this.ttlMs)
            return [];
        return this.cached
            .filter(s => (config.agents[s.id]?.enabled ?? true) && s.available && s.models.length > 0)
            .map(s => s.id);
    }
    /** Fast synchronous check of enabled local agents that are either cached-available or have an installed binary. */
    detectActiveAgents(config) {
        // Under local-first these are candidates, not a readiness assertion. Keep
        // the tool and prompt available until actual dispatch does its preflight.
        if (config.priority === 'local-first')
            return this.adapterRegistry.ids().filter(id => (config.agents[id]?.enabled ?? true));
        const key = this.key(config);
        if (this.cached && this.cacheKey === key && Date.now() < this.cachedAt + this.ttlMs) {
            return this.cached
                .filter(s => (config.agents[s.id]?.enabled ?? true) && s.available && s.models.length > 0)
                .map(s => s.id);
        }
        return this.adapterRegistry.ids().filter(id => (config.agents[id]?.enabled ?? true) && (!isBuiltinLocalAgentId(id) || this.adapterRegistry.get(id).hasConfiguration?.() || Boolean(resolveLocalAgentCommand(id, config.agents[id]?.command).command)));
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
        const key = this.key(config);
        if (this.cacheKey !== key) {
            this.invalidate();
            this.cacheKey = key;
        }
        let run = this.inflight?.promise;
        if (!run) {
            const dispatch = options?.dispatch;
            const retry = dispatch && !this.cached?.some(s => (config.agents[s.id]?.enabled ?? true) &&
                (dispatch === 'auto' || dispatch === s.id) && s.available && s.models.length > 0);
            if (!options?.forceRefresh && !retry && this.cached && Date.now() < this.cachedAt + this.ttlMs) {
                return this.applyEnabledFlags(this.cached, config);
            }
            // The bounded CLI probes belong to discovery, not to the first browser
            // or delegate waiting on them. Discard late results after a key change.
            const controller = new AbortController();
            const flight = Promise.all(this.adapterRegistry.ids().map(async (id) => {
                const { manifest } = this.adapterRegistry.get(id);
                try {
                    const status = await this.probeFn(id, config, controller.signal);
                    return { ...status, id, manifest, atlasProvider: manifest.atlasProvider };
                }
                catch {
                    controller.signal.throwIfAborted();
                    return { id, manifest, label: manifest.label, enabled: (config.agents[id]?.enabled ?? true), available: false,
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
        if (!connection)
            return;
        const register = (route, alias) => {
            for (const path of [route.path, '/' + alias]) {
                const dispose = connection.fetch.register({ ...route, path });
                child.effect(() => () => { void dispose(); }, 'teamRouter.localAgentDiscoveryRoute');
            }
        };
        register(localAgentStatusRoute(getConfig, discovery), OCTOPUS_STATUS_PATH);
        if (listHostTools)
            register(localAgentHostToolsRoute(listHostTools), OCTOPUS_HOST_TOOLS_PATH);
    });
}
//# sourceMappingURL=local-agent-discovery.js.map