import type { Context } from '@deepseek-ai/cordis';
import { OCTOPUS_STATUS_PATH, OCTOPUS_HOST_TOOLS_PATH, LOCAL_AGENT_HOST_TOOLS_PATH, LOCAL_AGENT_STATUS_PATH, LOCAL_AGENT_STATUS_TTL_MS, isBuiltinLocalAgentId,
  localDiscoveryKey, type HostToolCatalogItem, type LocalAgentId, type LocalAgentStatus, type LocalAgentsConfig } from '../../core/local-agents.ts';
import { hostPackageSources } from './reviewed-coverage.ts';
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
    return statuses.map(s => ({ ...s, enabled: (config.agents[s.id]?.enabled ?? true) }));
  }

  /** Synchronous view of currently cached ready enabled local agents (never blocks prompt rendering). */
  getCachedReadyAgents(config: LocalAgentsConfig): LocalAgentId[] {
    if (!this.cached || this.cacheKey !== this.key(config) || Date.now() >= this.cachedAt + this.ttlMs) return [];
    return this.cached
      .filter(s => (config.agents[s.id]?.enabled ?? true) && s.available && s.models.length > 0)
      .map(s => s.id);
  }

  /** Fast synchronous check of enabled local agents that are either cached-available or have an installed binary. */
  detectActiveAgents(config: LocalAgentsConfig): LocalAgentId[] {
    // Under local-first these are candidates, not a readiness assertion. Keep
    // the tool and prompt available until actual dispatch does its preflight.
    if (config.priority === 'local-first') return this.adapterRegistry.ids().filter(id => (config.agents[id]?.enabled ?? true));
    const key = this.key(config);
    if (this.cached && this.cacheKey === key && Date.now() < this.cachedAt + this.ttlMs) {
      return this.cached
        .filter(s => (config.agents[s.id]?.enabled ?? true) && s.available && s.models.length > 0)
        .map(s => s.id);
    }
    return this.adapterRegistry.ids().filter(id => (config.agents[id]?.enabled ?? true) && (!isBuiltinLocalAgentId(id) || this.adapterRegistry.get(id).hasConfiguration?.() || Boolean(resolveLocalAgentCommand(id, config.agents[id]?.command).command)));
  }

  invalidate(): void {
    this.cached = undefined;
    this.cachedAt = 0;
    this.inflight?.controller.abort();
    this.inflight = undefined;
  }

  async probeAll(config: LocalAgentsConfig, options?: { forceRefresh?: boolean; dispatch?: LocalAgentId | 'auto'; signal?: AbortSignal }): Promise<LocalAgentStatus[]> {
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
      const flight = Promise.all(this.adapterRegistry.ids().map(async id => {
        const { manifest } = this.adapterRegistry.get(id);
        try {
          const status = await this.probeFn(id, config, controller.signal);
          return { ...status, id, manifest, atlasProvider: manifest.atlasProvider };
        }
        catch {
          controller.signal.throwIfAborted();
          return { id, manifest, label: manifest.label, enabled: (config.agents[id]?.enabled ?? true), available:false,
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

type ExactOwnerConnection = { fetch: { register(route: ReturnType<typeof localAgentStatusRoute>): () => Promise<void> } };

function verifiedOwnerConnection(ctx: Context, value: unknown): ExactOwnerConnection | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const sources = hostPackageSources(ctx);
  const pkg = '@deepseek-ai/dsh-client-connection';
  for (const req of sources) try {
    if (req(`${pkg}/package.json`).version !== '0.2.3-alpha.4') continue;
    const { API_PATH, HostConnectionService } = req(pkg);
    if (API_PATH === '/api' && HostConnectionService?.prototype === Object.getPrototypeOf(value)
      && !['fetch', 'createSharedFetchHandler', 'admit'].some(key => Object.hasOwn(value, key))) {
      return value as ExactOwnerConnection;
    }
  } catch { /* Optional owner route unavailable on older or mock hosts. */ }
  return undefined;
}

export function installLocalAgentStatusRoute(
  ctx: Context,
  getConfig: () => LocalAgentsConfig,
  discovery: LocalAgentDiscovery,
  listHostTools?: () => HostToolCatalogItem[] | Promise<HostToolCatalogItem[]>,
): void {
  ctx.inject(['connection'], child => {
    const connection = verifiedOwnerConnection(child, child.get('connection'));
    if (!connection) return;
    const register = (route: ReturnType<typeof localAgentStatusRoute>, alias: string) => {
      for (const path of [route.path, '/' + alias]) {
        const dispose = connection.fetch.register({ ...route, path });
        child.effect(() => () => { void dispose(); }, 'teamRouter.localAgentDiscoveryRoute');
      }
    };
    register(localAgentStatusRoute(getConfig, discovery), OCTOPUS_STATUS_PATH);
    if (listHostTools) register(localAgentHostToolsRoute(listHostTools), OCTOPUS_HOST_TOOLS_PATH);
  });
}
