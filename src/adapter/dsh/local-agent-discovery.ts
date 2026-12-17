import { realpathSync } from 'node:fs';
import { loginModel } from '../../core/opencode-login.ts';
import { canProjectLogin, nativeCatalogDiagnostic, OpenCodeFailure, isServiceDiagnosticReason, openCodeMessage, openCodeModelAvailable } from '../../core/opencode.ts';
import type { RouteEndpoint } from '../../core/scenario-routing.ts';
import { benchmarkRoute, type BenchmarkStore } from './benchmark-store.ts';
import { PreparationRefused } from '../../core/dispatch-receipt.ts';
import type { Context } from '@deepseek-ai/cordis';
import { LOCAL_AGENT_HOST_TOOLS_PATH, LOCAL_AGENT_STATUS_PATH, LOCAL_AGENT_STATUS_TTL_MS, isBuiltinLocalAgentId,
  findModelInAgent, projectProbeStatus, automaticParticipation, localAgentEnabled, localDiscoveryKey, sessionStorageFor, inheritHostConfigFor, participatesInRoute, hasAutomaticOpenCodeModel,
  type LocalAgentParticipationRequest, type HostToolCatalogItem, type LocalAgentId, type LocalAgentStatus, type LocalAgentStatusSnapshot, type LocalAgentsConfig } from '../../core/local-agents.ts';
import { localAgentFetchRegistry, type LocalAgentFetchRoute } from './local-agent-fetch.ts';
import { resolveLocalAgentCommand } from '../agents/cli.ts';
import { resolveAdapterRegistry, AgentAdapterRegistry, type AdapterOptions } from '../agents/registry.ts';
export { candidateBinaryPaths, envForLocalAgent, envWithBinaryDir, resolveLocalAgentCommand } from '../agents/cli.ts';

function commandTarget(command: string | undefined) {
  try { return command && realpathSync.native(command); }
  catch { return undefined; }
}

const noStore = { 'cache-control': 'no-store' };

export async function probeSingleLocalAgent(id: LocalAgentId, config: LocalAgentsConfig, signal?: AbortSignal, stateDir?: string): Promise<LocalAgentStatus> {
  const adapter = new AgentAdapterRegistry().get(id);
  const inheritHostConfig = id === 'codex' || id === 'agy' || id === 'opencode' ? inheritHostConfigFor(config, id) : undefined;
  return adapter.probe(config.agents[id] ?? { enabled: localAgentEnabled(config, id, adapter.manifest) }, {
    nativeStorage: sessionStorageFor(config, id),
    ...(inheritHostConfig !== undefined && { inheritHostConfig }),
    ...(signal && { signal }), ...(stateDir && { stateDir }),
  });
}

export type LocalAgentProbeFn = (
  id: LocalAgentId,
  config: LocalAgentsConfig,
  signal?: AbortSignal,
  options?: { manualRefresh?: boolean },
) => Promise<LocalAgentStatus>;

export class LocalAgentDiscovery {
  readonly adapterRegistry: AgentAdapterRegistry;
  private readonly probeFn: LocalAgentProbeFn;
  private readonly ttlMs: number;
  private cacheKey: string | undefined;
  private readonly cached = new Map<string, { status: LocalAgentStatus; checkedAt: number; target?: string | undefined }>();
  private readonly inflight = new Map<string, Promise<LocalAgentStatus>>();
  private readonly agentControllers = new Map<string, AbortController>();
  private refresh: { key: string; promise: Promise<void> } | undefined;
  private controller = new AbortController();

  constructor(options?: AdapterOptions & { stateDir?: string | undefined; probeFn?: LocalAgentProbeFn; ttlMs?: number }) {
    this.adapterRegistry = resolveAdapterRegistry(options);
    this.probeFn = options?.probeFn ?? ((id, config, signal, probeOptions) => this.adapterRegistry.get(id)
      .probe(config.agents[id] ?? { enabled: true }, {
        nativeStorage: sessionStorageFor(config, id),
        ...(id === 'codex' || id === 'agy' || id === 'opencode' ? { inheritHostConfig: inheritHostConfigFor(config, id) } : {}),
        ...(signal && { signal }), ...(options?.stateDir && { stateDir: options.stateDir }),
        ...(probeOptions?.manualRefresh && { manualRefresh: true }),
      }));
    this.ttlMs = options?.ttlMs ?? LOCAL_AGENT_STATUS_TTL_MS;
  }

  /** A historical binding must not abort current inventory probes or publish into their cache. */
  forHistoricalRun() {
    return new LocalAgentDiscovery({ adapterRegistry: this.adapterRegistry, probeFn: this.probeFn, ttlMs: this.ttlMs });
  }

  private key(config: LocalAgentsConfig) {
    return JSON.stringify([localDiscoveryKey(config), this.adapterRegistry.ids()]);
  }

  // Cache catalog evidence only. Confinement and host bindings can change within its TTL.
  private currentStatus(status: LocalAgentStatus, config: LocalAgentsConfig, includeLogin = false) {
    if (includeLogin && status.id === 'opencode') status = this.adapterRegistry.get(status.id).nativeLogin?.project(status, sessionStorageFor(config, 'opencode')) ?? status;
    const projected = projectProbeStatus(this.adapterRegistry.manifest(status.id)!, status);
    return isBuiltinLocalAgentId(status.id)
      ? { ...projected, autoParticipate: automaticParticipation(status.id, config) }
      : projected;
  }

  /** A bound turn may have refreshed just one executor. Never authorize from a stale snapshot. */
  freshProbe(config: LocalAgentsConfig, id: LocalAgentId) {
    if (this.cacheKey !== this.key(config) || this.inflight.has(id) || !this.isReady(id)) return;
    const { status, target } = this.cached.get(id)!;
    if (id === 'opencode' && (!target || target !== commandTarget(status.command))) return;
    const age = Date.now() - status.probedAt;
    if (age >= 0 && age < this.ttlMs) return this.currentStatus(status, config);
  }

  snapshot(config: LocalAgentsConfig) {
    if (this.cacheKey !== this.key(config)) return undefined;
    const ids = this.adapterRegistry.ids();
    const entries = ids.map(id => this.cached.get(id)).filter(entry => entry !== undefined);
    if (!entries.length) return undefined;
    const checkedAt = Math.min(...entries.map(entry => entry.checkedAt));
    const expiresAt = checkedAt + this.ttlMs;
    const partial = entries.length < ids.length;
    return { agents: entries.map(entry => this.currentStatus(entry.status, config)), checkedAt, expiresAt,
      partial, refreshing: !!this.refresh || this.inflight.size > 0, fresh: !partial && Date.now() < expiresAt } satisfies LocalAgentStatusSnapshot;
  }

  private agentController(id: string): AbortController {
    let controller = this.agentControllers.get(id);
    if (!controller || controller.signal.aborted) {
      controller = new AbortController();
      this.agentControllers.set(id, controller);
    }
    return controller;
  }

  /** Defer even synchronous adapter setup until the snapshot has been returned.
   * The inventory joins dispatch's per-executor flights, independent of a tab's signal. */
  revalidate(config: LocalAgentsConfig, options?: { forceRefresh?: boolean }): Promise<void> {
    const key = this.key(config);
    const forceRefresh = options?.forceRefresh === true;
    if (!forceRefresh && this.refresh?.key === key) return this.refresh.promise;
    if (this.cacheKey !== key) {
      this.invalidate();
      this.cacheKey = key;
    }
    const generation = this.controller.signal;
    const promise = new Promise<void>(resolve => setImmediate(resolve)).then(async () => {
      if (!generation.aborted && key === this.key(config)) {
        await this.probeAll(config, forceRefresh ? { forceRefresh: true } : undefined);
      }
    }).catch(() => { /* stale inventory remains readable after invalidation */ })
      .finally(() => { if (!generation.aborted && this.refresh?.promise === promise) this.refresh = undefined; });
    this.refresh = { key, promise };
    return promise;
  }

  private isReady(id: string) {
    const entry = this.cached.get(id);
    return entry && entry.checkedAt + this.ttlMs > Date.now() && entry.status.enabled && entry.status.available && entry.status.models.length > 0;
  }

  getCachedReadyAgents(config: LocalAgentsConfig): LocalAgentId[] {
    if (this.cacheKey !== this.key(config)) return [];
    return this.adapterRegistry.ids().filter(id => this.isReady(id));
  }

  /** An account-only catalog cannot suppress a local-first retry of other executors. */
  automaticReady(config: LocalAgentsConfig, id: string, includeLogin = true): boolean {
    if (this.cacheKey !== this.key(config)) return false;
    if (id !== 'opencode') return !!this.isReady(id) && participatesInRoute(id, this.adapterRegistry.manifest(id), {}, config);
    const entry = this.cached.get(id);
    if (!entry || entry.checkedAt + this.ttlMs <= Date.now()) return false;
    const status = this.currentStatus(entry.status, config, includeLogin);
    return automaticParticipation(id, config) && hasAutomaticOpenCodeModel(status);
  }

  detectActiveAgents(config: LocalAgentsConfig): LocalAgentId[] {
    return this.adapterRegistry.ids().filter(id => localAgentEnabled(config, id, this.adapterRegistry.manifest(id)));
  }

  invalidate(): void {
    this.refresh = undefined;
    this.controller.abort();
    this.controller = new AbortController();
    for (const controller of this.agentControllers.values()) controller.abort();
    this.agentControllers.clear();
    this.cached.clear();
    this.inflight.clear();
  }

  invalidateAgent(id: LocalAgentId): void {
    const controller = this.agentControllers.get(id);
    if (controller) {
      controller.abort();
      this.agentControllers.delete(id);
    }
    this.cached.delete(id);
    this.inflight.delete(id);
  }

  async revalidateAgent(
    config: LocalAgentsConfig,
    id: LocalAgentId,
    options?: { forceRefresh?: boolean; manualRefresh?: boolean; signal?: AbortSignal },
  ): Promise<LocalAgentStatus | undefined> {
    const signal = options?.signal;
    signal?.throwIfAborted();
    if (!this.adapterRegistry.ids().includes(id)) return undefined;
    const key = this.key(config);
    if (this.cacheKey !== key) {
      this.invalidate();
      this.cacheKey = key;
    }
    const globalGeneration = this.controller.signal;
    const pending = this.inflight.get(id);
    let flight: Promise<LocalAgentStatus>;
    if (pending) {
      flight = pending;
    } else {
      const entry = this.cached.get(id);
      if (entry && !options?.forceRefresh && entry.checkedAt + this.ttlMs > Date.now()) {
        return this.currentStatus(entry.status, config);
      }
      const target = id === 'opencode' && config.agents[id]?.enabled
        ? commandTarget(resolveLocalAgentCommand(id, config.agents[id].command).command) : undefined;
      const probeSignal = AbortSignal.any([globalGeneration, this.agentController(id).signal]);
      const manualRefresh = options?.manualRefresh ?? (options?.forceRefresh === true);
      flight = this.probe(id, config, probeSignal, true, manualRefresh).then(status => {
        if (!probeSignal.aborted) this.cached.set(id, { status, checkedAt: Date.now(), target });
        return status;
      }).finally(() => {
        if (this.inflight.get(id) === flight) this.inflight.delete(id);
      });
      flight.catch(() => {});
      this.inflight.set(id, flight);
    }
    const run = flight.then(status => this.currentStatus(status, config));
    if (!signal) return run;
    run.catch(() => {});
    let abort!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
    });
    try { return await Promise.race([run, cancelled]); }
    finally { signal.removeEventListener('abort', abort); }
  }

  private async probe(id: string, config: LocalAgentsConfig, signal: AbortSignal, allowDisabledDiagnostics = true, manualRefresh = false): Promise<LocalAgentStatus> {
    const { manifest } = this.adapterRegistry.get(id);
    const enabled = localAgentEnabled(config, id, manifest);
    const base = { id, manifest, label: manifest.label, enabled, available: false, models: [], probedAt: Date.now() };
    // Automatic adapters may still report diagnostics on inventory requests (settings/status/doctor),
    // but routing/dispatch probes never spawn processes for disabled agents.
    if (!enabled && (!allowDisabledDiagnostics || !participatesInRoute(id, manifest, {}))) return base;
    try {
      const status = await this.probeFn(id, config, signal, manualRefresh ? { manualRefresh: true } : undefined);
      return { ...status, id, enabled: enabled && status.enabled !== false, atlasProvider: manifest.atlasProvider };
    } catch {
      signal.throwIfAborted();
      return { ...base, error: 'CLI probe failed; readiness unconfirmed.' };
    }
  }

  async probeAll(config: LocalAgentsConfig, options?: {
    forceRefresh?: boolean; manualRefresh?: boolean; route?: LocalAgentParticipationRequest; dispatch?: LocalAgentId | 'auto'; signal?: AbortSignal;
    /** Recheck the bound executor without probing unrelated candidates. */
    boundAgent?: LocalAgentId;
    /** Legacy automatic-probe selector. New callers pass route. */
    includeOpenCode?: boolean;
    includeNativeLogin?: boolean;
  }): Promise<LocalAgentStatus[]> {
    const signal = options?.signal;
    signal?.throwIfAborted();
    const key = this.key(config);
    if (this.cacheKey !== key) {
      this.invalidate();
      this.cacheKey = key;
    }
    // No route is an explicit inventory request (settings, status or doctor).
    const target = options?.dispatch;
    let route = options?.route;
    if (!route && options?.includeOpenCode !== undefined) {
      route = options.includeOpenCode ? { agent: 'opencode' } : {};
    } else if (!route && target) {
      route = target === 'auto' ? {} : { agent: target };
    }
    const isDispatchRoute = Boolean(route || options?.boundAgent);
    const manualRefresh = options?.manualRefresh ?? (!isDispatchRoute && options?.forceRefresh === true);
    const ids = this.adapterRegistry.ids().filter(id => {
      if (options?.boundAgent) return id === options.boundAgent;
      return !route || participatesInRoute(id, this.adapterRegistry.get(id).manifest, route,
        id === 'opencode' && options?.includeOpenCode === false ? undefined : config);
    });
    const automatic = target === 'auto' && !route?.rule?.primary && !route?.rule?.fallback;
    const includeLogin = options?.includeNativeLogin === true;
    const retry = target && !ids.some(id => {
      if (automatic) return this.automaticReady(config, id, includeLogin);
      if (target !== 'auto' && target !== id) return false;
      if (this.isReady(id)) return true;
      const entry = includeLogin && id === 'opencode' && this.cached.get(id);
      return !!entry && entry.checkedAt + this.ttlMs > Date.now() && this.currentStatus(entry.status, config, true).available;
    });
    const generation = this.controller.signal;
    const run = Promise.all(ids.map(id => {
      const pending = this.inflight.get(id);
      if (pending) return pending;
      const entry = this.cached.get(id);
      // A valid handshake with an empty keyless catalog can still serve
      // native models. Refresh just the login data on that route.
      if (entry && !options?.forceRefresh && entry.checkedAt + this.ttlMs > Date.now() &&
          (!retry || (includeLogin && id === 'opencode' && this.adapterRegistry.get(id).nativeLogin &&
            canProjectLogin(entry.status) && (entry.status.code === 'opencode_model' || entry.status.models.length === 0)))) return entry.status;
      if (isDispatchRoute && !localAgentEnabled(config, id, this.adapterRegistry.get(id).manifest)) {
        return this.probe(id, config, generation, false);
      }
      // Record the executable target privately. The same configured symlink can
      // resolve to a different binary by the time a user submits a key.
      const target = id === 'opencode' && config.agents[id]?.enabled
        ? commandTarget(resolveLocalAgentCommand(id, config.agents[id].command).command) : undefined;
      const probeSignal = AbortSignal.any([generation, this.agentController(id).signal]);
      const flight = this.probe(id, config, probeSignal, !isDispatchRoute, manualRefresh).then(status => {
        if (!probeSignal.aborted) this.cached.set(id, { status, checkedAt: Date.now(), target });
        return status;
      }).finally(() => { if (this.inflight.get(id) === flight) this.inflight.delete(id); });
      flight.catch(() => {});
      this.inflight.set(id, flight);
      return flight;
    })).then(async statuses => {
      const base = includeLogin && statuses.find(s => s.id === 'opencode');
      if (base && !generation.aborted) {
        const login = this.adapterRegistry.get(base.id).nativeLogin;
        const nativeRef = (id: string | undefined) => loginModel(id) &&
          !base.models.some(m => m.id === id) && !base.accounts?.some(a => a.models?.includes(id));
        const nativeEndpoint = (e: RouteEndpoint | undefined) =>
          e?.channel === 'local' && e.agent === 'opencode' && !e.accountId && nativeRef(e.model);
        const primary = route?.rule?.primary;
        const fallback = route?.rule?.fallback;
        const requested = route?.model ?? [primary, fallback].find(nativeEndpoint)?.model;
        try {
          await login?.load(base, options?.forceRefresh === true, requested, sessionStorageFor(config, 'opencode'));
        } catch (error) {
          // Discovery failures must not disable independent Zen/legacy routes,
          // nor a usable non-native primary when only a native fallback failed.
          const primaryNative = !route?.model && nativeEndpoint(primary);
          const primaryStatus = primary?.channel === 'local' && primary.agent !== 'opencode'
            ? statuses.find(s => s.id === primary.agent) : undefined;
          const primaryUsable = primary?.channel === 'local' && (primary.agent === 'opencode'
            ? openCodeModelAvailable(base, primary.model, primary.accountId)
            : route?.agent !== 'opencode' && !!primaryStatus?.available && !!findModelInAgent(primaryStatus, primary.model));
          const fallbackNative = !route?.model && nativeEndpoint(fallback) && !primaryUsable;
          if (!base.available || (route?.model ? nativeRef(route.model) : (primaryNative || fallbackNative))) {
            const code = nativeCatalogDiagnostic(error) ?? 'opencode_service';
            const serviceReason = error instanceof OpenCodeFailure ? error.serviceReason : undefined;
            statuses = statuses.map(s => s === base ? { ...base, available: false, code, error: openCodeMessage(code),
              ...(code === 'opencode_service' && isServiceDiagnosticReason(serviceReason) && { serviceReason }) } : s);
          }
        }
      }
      if (route && (generation.aborted || key !== this.key(config)))
        throw new PreparationRefused('Local discovery changed during route preparation. Retry with the current configuration.');
      return statuses.map(status => this.currentStatus(status, config, includeLogin));
    });
    if (!signal) return run;
    run.catch(() => {});
    let abort!: () => void;
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, {once:true});
      if (signal.aborted) abort();
    });
    try { return await Promise.race([run, cancelled]); }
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
      const rawAgent = query.get('agent');
      const agentParam = rawAgent === null ? undefined : rawAgent.trim();
      if (agentParam !== undefined && (!agentParam || (!isBuiltinLocalAgentId(agentParam) && !discovery.adapterRegistry.ids().includes(agentParam)))) {
        return Response.json({ error: 'invalid_agent' }, { status: 400, headers: noStore });
      }
      try {
        const config = getConfig();
        const snapshotOnly = query.get('snapshot') === '1';
        const cached = discovery.snapshot(config);
        if (!discovery.adapterRegistry.ids().length) return Response.json({ agents: [] }, { headers: noStore });
        if (forceRefresh && agentParam) {
          if (!snapshotOnly) {
            await discovery.revalidateAgent(config, agentParam, { forceRefresh: true, manualRefresh: true, signal: request.signal });
          } else {
            void discovery.revalidateAgent(config, agentParam, { forceRefresh: true, manualRefresh: true }).catch(() => {});
          }
        } else if (forceRefresh) {
          if (!snapshotOnly) {
            await discovery.probeAll(config, { forceRefresh, signal: request.signal });
          } else {
            void discovery.revalidate(config, { forceRefresh: true });
          }
        } else if (!cached?.fresh) {
          const refresh = discovery.revalidate(config);
          // The legacy session view reads status once, without snapshot=1.
          // Give a cold or expired catalog one short opportunity to populate.
          if (!snapshotOnly && !cached?.partial) {
            let timer: ReturnType<typeof setTimeout> | undefined;
            try { await Promise.race([refresh, new Promise<void>(resolve => { timer = setTimeout(resolve, 50); })]); }
            finally { clearTimeout(timer); }
          }
        }
        const current = getConfig();
        if (localDiscoveryKey(config) !== localDiscoveryKey(current)) return Response.json({error:'configuration_changed'}, {status:409, headers:noStore});
        return Response.json(discovery.snapshot(current) ?? { agents: [], partial: true, fresh: false, refreshing: true }, { headers: noStore });
      } catch (error) {
        return Response.json(
          { error: error instanceof Error ? error.message : 'probe_failed', agents: [] },
          { status: 500, headers: noStore },
        );
      }
    },
  };
}

type HostToolCatalogProvider = (options: { resolveOrigins: boolean }) => HostToolCatalogItem[] | Promise<HostToolCatalogItem[]>;

export function localAgentHostToolsRoute(listTools: HostToolCatalogProvider) {
  return {
    path: `/${LOCAL_AGENT_HOST_TOOLS_PATH}`,
    methods: ['GET'] as const,
    requestBody: 'buffered' as const,
    async fetch(request: Request): Promise<Response> {
      if (request.signal.aborted || request.method !== 'GET') {
        return Response.json({ error: 'invalid_request' }, { status: 400, headers: noStore });
      }
      try {
        const tools = await listTools({ resolveOrigins: new URL(request.url).searchParams.get('origins') === '1' });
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
  listHostTools?: HostToolCatalogProvider,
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
