import { benchmarkRoute, type BenchmarkStore } from './benchmark-store.ts';
import type { Context } from '@deepseek-ai/cordis';
import { LOCAL_AGENT_HOST_TOOLS_PATH, LOCAL_AGENT_STATUS_PATH, LOCAL_AGENT_STATUS_TTL_MS, isBuiltinLocalAgentId,
  localAgentEnabled, localDiscoveryKey, type HostToolCatalogItem, type LocalAgentId, type LocalAgentStatus, type LocalAgentsConfig } from '../../core/local-agents.ts';
import { localAgentFetchRegistry, type LocalAgentFetchRoute } from './local-agent-fetch.ts';
import { resolveLocalAgentCommand } from '../agents/cli.ts';
import { resolveAdapterRegistry, AgentAdapterRegistry, type AdapterOptions } from '../agents/registry.ts';
export { candidateBinaryPaths, envForLocalAgent, envWithBinaryDir, resolveLocalAgentCommand } from '../agents/cli.ts';

const noStore = { 'cache-control': 'no-store' };

export async function probeSingleLocalAgent(id: LocalAgentId, config: LocalAgentsConfig, signal?: AbortSignal): Promise<LocalAgentStatus> {
  return new AgentAdapterRegistry().get(id).probe(config.agents[id] ?? { enabled: true }, signal ? { signal } : {});
}

export type LocalAgentProbeFn = (id: LocalAgentId, config: LocalAgentsConfig, signal?: AbortSignal) => Promise<LocalAgentStatus>;

export class LocalAgentDiscovery {
  readonly adapterRegistry: AgentAdapterRegistry;
  private readonly probeFn: LocalAgentProbeFn;
  private readonly ttlMs: number;
  private regular: LocalAgentDiscovery | undefined;
  private cacheKey: string | undefined;
  private cached: LocalAgentStatus[] | undefined;
  private cachedAt = 0;
  private inflight: { controller: AbortController; promise: Promise<LocalAgentStatus[]> } | undefined;

  constructor(options?: AdapterOptions & { probeFn?: LocalAgentProbeFn; ttlMs?: number }) {
    this.adapterRegistry = resolveAdapterRegistry(options);
    this.probeFn = options?.probeFn ?? ((id, config, signal) => this.adapterRegistry.get(id)
      .probe(config.agents[id] ?? { enabled: true }, signal ? { signal } : {}));
    this.ttlMs = options?.ttlMs ?? LOCAL_AGENT_STATUS_TTL_MS;
  }

  private key(config: LocalAgentsConfig) {
    return JSON.stringify([localDiscoveryKey(config), this.adapterRegistry.ids()]);
  }

  snapshot(config: LocalAgentsConfig) {
    if (!this.cached || this.cacheKey !== this.key(config)) return undefined;
    const expiresAt = this.cachedAt + this.ttlMs;
    return { agents: this.applyEnabledFlags(this.cached, config), checkedAt: this.cachedAt, expiresAt, fresh: Date.now() < expiresAt };
  }

  private applyEnabledFlags(statuses: readonly LocalAgentStatus[], config: LocalAgentsConfig): LocalAgentStatus[] {
    return statuses.map(s => ({ ...s, enabled: localAgentEnabled(config, s.id) }));
  }

  /** Synchronous view of currently cached ready enabled local agents (never blocks prompt rendering). */
  getCachedReadyAgents(config: LocalAgentsConfig): LocalAgentId[] {
    if (this.cacheKey !== this.key(config)) return [];
    if (!this.cached || Date.now() >= this.cachedAt + this.ttlMs) return this.regular?.getCachedReadyAgents(config) ?? [];
    return this.cached
      .filter(s => localAgentEnabled(config, s.id) && s.available && s.models.length > 0)
      .map(s => s.id);
  }

  /** Fast synchronous check of enabled local agents that are either cached-available or have an installed binary. */
  detectActiveAgents(config: LocalAgentsConfig): LocalAgentId[] {
    // Under local-first these are candidates, not a readiness assertion. Keep
    // the tool and prompt available until actual dispatch does its preflight.
    if (config.priority === 'local-first') return this.adapterRegistry.ids().filter(id => localAgentEnabled(config, id));
    const key = this.key(config);
    if (this.cached && this.cacheKey === key && Date.now() < this.cachedAt + this.ttlMs) {
      return this.cached
        .filter(s => localAgentEnabled(config, s.id) && s.available && s.models.length > 0)
        .map(s => s.id);
    }
    if (this.regular && this.cacheKey === key) return [...this.regular.detectActiveAgents(config), 'opencode'];
    return this.adapterRegistry.ids().filter(id => localAgentEnabled(config, id) && (!isBuiltinLocalAgentId(id) || this.adapterRegistry.get(id).hasConfiguration?.() || Boolean(resolveLocalAgentCommand(id, config.agents[id]?.command).command)));
  }

  invalidate(): void {
    this.regular?.invalidate();
    this.regular = undefined;
    this.cached = undefined;
    this.cachedAt = 0;
    this.inflight?.controller.abort();
    this.inflight = undefined;
  }

  async probeAll(config: LocalAgentsConfig, options?: { forceRefresh?: boolean; includeOpenCode?: boolean; dispatch?: LocalAgentId | 'auto'; signal?: AbortSignal }): Promise<LocalAgentStatus[]> {
    const signal = options?.signal;
    signal?.throwIfAborted();
    const key = this.key(config);
    if (this.cacheKey !== key) {
      this.invalidate();
      this.cacheKey = key;
    }
    if (localAgentEnabled(config, 'opencode') && this.adapterRegistry.ids().includes('opencode')) {
      this.regular ??= new LocalAgentDiscovery({ adapterRegistry: new AgentAdapterRegistry(
        this.adapterRegistry.ids().filter(id => id !== 'opencode').map(id => this.adapterRegistry.get(id))),
        probeFn: this.probeFn, ttlMs: this.ttlMs });
      if (options?.includeOpenCode === false) return this.regular.probeAll(config, options);
    }
    let run = this.inflight?.promise;
    if (!run) {
      const dispatch = options?.dispatch;
      const retry = dispatch && !this.cached?.some(s => localAgentEnabled(config, s.id) &&
        (dispatch === 'auto' || dispatch === s.id) && s.available && s.models.length > 0);
      if (!options?.forceRefresh && !retry && this.cached && Date.now() < this.cachedAt + this.ttlMs) {
        return this.applyEnabledFlags(this.cached, config);
      }
      // The bounded CLI probes belong to discovery, not to the first browser
      // or delegate waiting on them. Discard late results after a key change.
      const controller = new AbortController();
      // Status/explicit requests and normal dispatch share the ordinary adapters' probes.
      // An auto caller can finish while the OpenCode session is still initializing.
      const ids = this.adapterRegistry.ids();
      const { dispatch: target, ...shared } = options ?? {};
      const regular = ids.length > 1 ? this.regular?.probeAll(config, { ...shared, signal: controller.signal,
        ...(target && target !== 'opencode' && { dispatch: target }) }) : undefined;
      const flight = Promise.all(ids.map(async id => {
        if (regular && id !== 'opencode') return (await regular).find(s => s.id === id)!;
        const { manifest } = this.adapterRegistry.get(id);
        if (id === 'opencode' && !localAgentEnabled(config, id)) return {
          id, manifest, label: manifest.label, enabled: false, available: false, models: [], probedAt: Date.now(),
        };
        try {
          const status = await this.probeFn(id, config, controller.signal);
          return { ...status, id, manifest, atlasProvider: manifest.atlasProvider };
        }
        catch {
          controller.signal.throwIfAborted();
          return { id, manifest, label: manifest.label, enabled: localAgentEnabled(config, id), available:false,
            models:[], probedAt:Date.now(), error:'CLI probe failed; readiness unconfirmed.' } satisfies LocalAgentStatus;
        }
      }))
        .then(results => {
          if (this.inflight?.promise === flight) {
            this.cached = results;
            this.cachedAt = Date.now();
          }
          return results;
        }).finally(() => { if (this.inflight?.promise === flight) this.inflight = undefined; });
      this.inflight = { controller, promise: flight };
      run = flight;
    }
    if (!signal) return this.applyEnabledFlags(await run, config);
    let abort!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, {once:true});
      if (signal.aborted) abort();
    });
    try { return this.applyEnabledFlags(await Promise.race([run, cancelled]), config); }
    finally { signal.removeEventListener('abort', abort); }
  }
}

export function localAgentStatusRoute(
  getConfig: () => LocalAgentsConfig,
  discovery: LocalAgentDiscovery,
) {
  return {
    path: `/${LOCAL_AGENT_STATUS_PATH}`,
    methods: ['GET'] as const,
    requestBody: 'buffered' as const,
    async fetch(request: Request): Promise<Response> {
      if (request.signal.aborted || request.method !== 'GET') {
        return Response.json({ error: 'invalid_request' }, { status: 400, headers: noStore });
      }
      const query = new URL(request.url).searchParams;
      const forceRefresh = query.get('refresh') === '1' || query.get('refresh') === 'true';
      try {
        const config = getConfig();
        if (query.get('snapshot') !== '1') await discovery.probeAll(config, { forceRefresh, signal: request.signal });
        if (localDiscoveryKey(config) !== localDiscoveryKey(getConfig())) return Response.json({error:'configuration_changed'}, {status:409, headers:noStore});
        return Response.json(discovery.snapshot(config) ?? { agents: [] }, { headers: noStore });
      } catch (error) {
        return Response.json(
          { error: error instanceof Error ? error.message : 'probe_failed', agents: [] },
          { status: 500, headers: noStore },
        );
      }
    },
  };
}

export function localAgentHostToolsRoute(
  listTools: () => HostToolCatalogItem[] | Promise<HostToolCatalogItem[]>,
) {
  return {
    path: `/${LOCAL_AGENT_HOST_TOOLS_PATH}`,
    methods: ['GET'] as const,
    requestBody: 'buffered' as const,
    async fetch(request: Request): Promise<Response> {
      if (request.signal.aborted || request.method !== 'GET') {
        return Response.json({ error: 'invalid_request' }, { status: 400, headers: noStore });
      }
      try {
        const tools = await listTools();
        return Response.json({ tools }, { headers: noStore });
      } catch (error) {
        return Response.json(
          { error: error instanceof Error ? error.message : 'catalog_unavailable', tools: [] },
          { status: 500, headers: noStore },
        );
      }
    },
  };
}

export function installLocalAgentStatusRoute(
  ctx: Context,
  getConfig: () => LocalAgentsConfig,
  discovery: LocalAgentDiscovery,
  listHostTools?: () => HostToolCatalogItem[] | Promise<HostToolCatalogItem[]>,
  benchmarks?: BenchmarkStore,
): void {
  if (!ctx.get('connection', false)) {
    ctx.logger.warn('Octopus discovery routes are waiting for the Host Connection service.');
  }
  ctx.inject(['connection'], child => {
    let registry: ReturnType<typeof localAgentFetchRegistry>;
    try { registry = localAgentFetchRegistry(child); }
    catch { /* Report the unavailable registry without logging host internals. */ }
    if (!registry) {
      child.logger.warn('Octopus cannot mount discovery routes without the Host Connection exact Fetch registry.');
      return;
    }
    const status = localAgentStatusRoute(getConfig, discovery);
    const routes: LocalAgentFetchRoute[] = [status];
    if (benchmarks) routes.push(benchmarkRoute(benchmarks));
    if (listHostTools) {
      const tools = localAgentHostToolsRoute(listHostTools);
      routes.push(tools);
    }
    for (const route of routes) {
      try { registry.register(route); }
      catch { child.logger.warn(`Octopus could not register the Host Connection exact route ${route.path}.`); }
    }
  });
}
