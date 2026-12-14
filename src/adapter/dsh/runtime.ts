import { installOctopusCommand } from './octopus-command.ts';
import { migrateLegacyAgyStorage, migrateLegacyOctopusState } from './storage-migration.ts';
import { formatAgyStatusReport } from '../engines/agy/runtime/doctor.ts';
import { createAgyAcpEngine, type AgyAcpEngine } from '../engines/agy/engine.ts';
import { createEmbeddedAgyAdapter } from '../agents/agy-adapter.ts';
import { createOpenCodeAdapter } from '../agents/opencode-adapter.ts';
import { createAccountCodexAdapter } from '../agents/codex-account-adapter.ts';
import { resolveLocalAgentCommand } from '../agents/cli.ts';
import { isWithinRoots } from '../engines/agy/runtime/permission-manager.ts';
import { CodexAccounts, CodexLoginBlocked } from './codex-accounts.ts';
import { createOpenCodeIdentities } from '../engines/opencode/identities.ts';
import { createNativeLogin } from '../engines/opencode/native-login.ts';
import { OPENCODE_ELF_SHA256 } from '../engines/opencode/pinned-cli.ts';
import { installOpenCodeAccounts, installOpenCodeProviders } from './opencode-account-route.ts';
import { installCodexAccounts } from './codex-account-route.ts';
import { AgentAdapterRegistry, type AdapterOptions } from '../agents/registry.ts';
/**
 * DSH host adapter: the ONLY place that wires routing onto DSH runtime services.
 * Every host touchpoint used here is inventoried in docs/ARCHITECTURE.md (T1–T15).
 * Host-agnostic rules (validation, prompts, outcome mapping) live in core/.
 */
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type {} from '@deepseek-ai/cordis-plugin-loader';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type {} from '@deepseek-ai/dsh-settings';
import type {} from '@deepseek-ai/dsh-working-directory';
import type {} from '@deepseek-ai/dsh-system-prompt';
import { hostToolCoverage, type HostToolCoverage } from './reviewed-coverage.ts';
import { installLocalAgentStatusRoute, type LocalAgentDiscovery } from './local-agent-discovery.ts';
import { installLocalAgentRunRoutes } from './local-agent-run-routes.ts';
import { LocalAgentTools, type LocalAgentRunner } from './local-agent-tools.ts';
import { isLocalAgentRunLive } from '../../core/local-agent-runs.ts';
import { buildLocalAgentsGuidance, effectiveLocalAgentsConfig } from '../../core/local-agents.ts';
import { Config, installConfigValidation, readRoutingConfig } from './config.ts';
import { promptString, CATEGORY_METADATA_BOUNDARY } from '../../core/prompt-metadata.ts';
import { scenarioRule } from '../../core/scenario-routing.ts';
import { resolveActiveRegistry } from '../../core/active-registry.ts';
export { Config } from './config.ts';

export const name = 'octopus';
export const inject = ['agents', 'tools', 'llm'];

export class OctopusRouter {
  readonly agyEngine: AgyAcpEngine;
  private stopped = false;
  private readonly providerLifetime = new AbortController();
  readonly localAgents: LocalAgentTools;
  readonly codexAccounts: CodexAccounts;
  private readonly ctx: Context;
  private readonly configuration: Config;
  constructor(ctx: Context, configuration: Config, dependencies?: AdapterOptions & {
    coverage?: HostToolCoverage;
    localAgentDiscovery?: LocalAgentDiscovery;
    localAgentRunner?: LocalAgentRunner;
  }) {
    this.ctx = ctx;
    this.configuration = configuration;
    const dshHome = process.env.DSH_HOME?.trim() || join(homedir(), '.dsh');
    const usingDefaultStateDir = configuration.stateDir === undefined;
    const stateDir = usingDefaultStateDir
      ? join(dshHome, 'storages', 'octopus')
      : resolve(configuration.stateDir!);
    if (usingDefaultStateDir) {
      migrateLegacyOctopusState(dshHome, stateDir, ctx.logger);
    }
    this.agyEngine = createAgyAcpEngine(ctx, configuration.agyAcp, stateDir, {
      ...(usingDefaultStateDir
        ? { prepareDefaultStorageDir: target => { migrateLegacyAgyStorage(join(dshHome, 'agy-acp'), target, ctx.logger); } }
        : {}),
    });
    const effectiveCoverage = dependencies?.coverage ?? hostToolCoverage(ctx);
    this.codexAccounts = new CodexAccounts(stateDir, () => {
      const entry = effectiveLocalAgentsConfig(readRoutingConfig(configuration).localAgents).agents.codex;
      return resolveLocalAgentCommand('codex', entry.command).command;
    }, () => this.localAgents.discovery.invalidate(), undefined, {
      checkWorkspace: () => this.checkCodexLogin(join(stateDir, 'codex-accounts')),
      canIsolate: async signal => !this.agyEngine.active || !this.agyEngine.getConfig().enabled ||
        this.agyEngine.pool.canIsolateCodexAccounts(signal),
    });
    const owner = Symbol('OpenCode account settings');
    const identities = createOpenCodeIdentities<symbol>(ctx, {
      trustedCliSha256: OPENCODE_ELF_SHA256,
      isUser: caller => caller === owner && !this.stopped,
      currentProbe: () => {
        if (this.stopped) return;
        const local = effectiveLocalAgentsConfig(readRoutingConfig(configuration).localAgents);
        const entry = local.agents.opencode;
        if (!entry?.enabled) return;
        const status = this.localAgents.discovery.freshProbe(local, 'opencode');
        if (status?.command && status.command === resolveLocalAgentCommand('opencode', entry.command).command) return status;
      },
    });
    const login = createNativeLogin(() => {
      const entry = effectiveLocalAgentsConfig(readRoutingConfig(configuration).localAgents).agents.opencode;
      if (!this.stopped && entry?.enabled) return resolveLocalAgentCommand('opencode', entry.command).command;
    }, () => effectiveLocalAgentsConfig(readRoutingConfig(configuration).localAgents).agents.opencode?.autoParticipate === true,
      identities?.reservedLocalModels);
    this.providerLifetime.signal.addEventListener('abort', login.dispose, { once: true });
    ctx.on('loader/volatile-update', login.checkSettings);
    this.localAgents = new LocalAgentTools(ctx, {
      config: () => readRoutingConfig(configuration),
      root: a => this.isLiveRoot(a),
    }, {
      adapterRegistry: dependencies?.adapterRegistry ?? dependencies?.localAgentDiscovery?.adapterRegistry ?? new AgentAdapterRegistry([
        createAccountCodexAdapter(this.codexAccounts), createEmbeddedAgyAdapter(this.agyEngine),
        createOpenCodeAdapter(stateDir, undefined, identities?.turns, identities?.routingAccounts, login),
      ]),
      ...(dependencies?.adapters ? { adapters: dependencies.adapters } : {}),
      stateDir,
      policy: configuration.localAgentExecution,
      coverage: effectiveCoverage,
      ...(dependencies?.localAgentDiscovery ? { discovery: dependencies.localAgentDiscovery } : {}),
      ...(dependencies?.localAgentRunner ? { runner: dependencies.localAgentRunner } : {}),
    });
    installOpenCodeProviders(ctx, this.providerLifetime.signal, () => {
      // The volatile reference returns a stable immutable snapshot until a save.
      // A disable/re-enable cycle must not revive a previous text confirmation.
      if (this.stopped || !effectiveLocalAgentsConfig(readRoutingConfig(configuration).localAgents).agents.opencode?.enabled)
        return undefined;
      return configuration.routing.get();
    }, login);
    if (identities) ctx.inject(['credentials'], child => {
      if (!identities.turns.available?.()) return;
      const changed = () => { login.invalidateCatalog(); this.localAgents.discovery.invalidate(); };
      child.effect(() => {
        changed();
        return changed;
      }, 'octopus.openCodeCredentials');
      installOpenCodeAccounts(child, {
        manage: action => identities.manage(owner, action),
        busy: identities.busy,
        changed,
      });
    });
  }

  private checkCodexLogin(store: string) {
    const wd = this.ctx.get('workingDirectory');
    const roots = new Set<string>();
    const add = (root?: string) => { if (root) roots.add(resolve(root)); };
    add(wd?.defaultDirectory ?? process.cwd());
    for (const agent of this.ctx.agents.list()) {
      if (wd?.host?.(agent.session)) continue;
      add(wd?.get?.(agent.session));
      add(agent.session.header.cwd);
      add((agent.ctx ?? this.ctx).get('sandboxPolicy')?.resolve({ session: agent.session })?.workspaceRoot);
    }
    for (const run of this.localAgents.tracker.list()) {
      add(run.cwd);
      add(run.worktree?.repoRoot);
      add(run.worktree?.path);
      if (isLocalAgentRunLive(run.phase)) run.readPaths?.forEach(add);
    }
    if (this.agyEngine.active) {
      add(this.agyEngine.getConfig().workspaceRoot);
      if (this.agyEngine.pool.hasUnmaskedClients) throw new CodexLoginBlocked('account_isolation_busy');
    }
    for (const root of roots) {
      if (isWithinRoots([store], root) || isWithinRoots([root], store)) throw new CodexLoginBlocked('unsafe_account_location');
    }
  }

  private isLiveRoot(agent: Agent): boolean {
    if (this.stopped || this.ctx.agents.get(agent.id) !== agent || agent.session.header.origin === 'subagent') return false;
    // When available, use the host's live ownership check for resumed children.
    const owner = this.ctx.get('subagents') as { rootOf(agent: Agent): Agent } | undefined;
    if (!owner) return agent.session.id === agent.id && !agent.session.header.delegationDepth;
    try { return owner.rootOf(agent) === agent; } catch { return false; }
  }
  async start(): Promise<void> {
    this.localAgents.install();
    installOctopusCommand(this.ctx, this.localAgents, () => readRoutingConfig(this.configuration),
      () => this.agyEngine.active ? formatAgyStatusReport(this.agyEngine.pool.getStatus()) : this.agyEngine.getCoInstallConflict().reason,
      agent => this.isLiveRoot(agent));
    this.ctx.inject(['systemPrompt'], child => {
      child.effect(() => child.systemPrompt.section({
        name: 'octopus:local-agents', order: child.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_SUFFIX') - 1,
        interpolate: false,
        text: ({agent}) => {
          if (!agent || !this.isLiveRoot(agent)) return '';
          const config = readRoutingConfig(this.configuration);
          if (!config.behavior.guidance) return '';
          const registry = resolveActiveRegistry(config);
          const local = effectiveLocalAgentsConfig(config.localAgents);
          const enabled = this.localAgents.discovery.detectActiveAgents(local);
          if (!enabled.length || !registry.entries.length) return '';
          const mode = config.behavior.delegationMode;
          const active = registry.entries.filter(entry => !scenarioRule(config.scenarioRoutes, entry.id)?.needsLocalTarget);
          const proactive = active.filter(entry => entry.proactive);
          const custom = active.filter(entry => entry.origin === 'custom');
          return [
            'Use local_agent_delegate for delegated tasks. Provide category, prompt and description. Report blockers without switching to a native subagent.',
            mode === 'passive' || !proactive.length ? 'Delegate only when requested.' :
              (mode === 'orchestrator' ? 'Scope independent tasks, delegate them and verify the results.' :
                'Delegate specialist work proactively. Handle simple work directly.') +
              ' Proactive categories: ' + proactive.map(row => row.id).join(', ') + '.',
            'Automatic routing categories: ' + (active.map(row => row.id).join(', ') || 'none'),
            ...(active.length < registry.entries.length ? ['Other enabled categories require an explicit local target until reconfigured.'] : []),
            ...(custom.length ? [CATEGORY_METADATA_BOUNDARY, ...custom.map(row =>
              JSON.stringify(row.id) + ' ' + promptString(row.purposeEn))] : []),
            buildLocalAgentsGuidance(local, enabled),
          ].join('\n');
        },
      }), 'octopus.localAgentsPrompt');
    });
    this.ctx.on('agent/created', ({agent}) => { this.localAgents.refresh(agent, true); return undefined; });
    this.ctx.on('agent/disposed', ({agent}) => this.localAgents.forget(agent));
    this.ctx.on('loader/volatile-update', () => {
      for (const agent of this.ctx.agents.list()) this.localAgents.refresh(agent);
    });
    this.ctx.on('session/event', (session,event) => {
      if (String(event.type) === 'agent-preset/selected') {
        const agent = this.ctx.agents.get(session.id);
        if (agent?.session === session) this.localAgents.refresh(agent);
      }
    });
    this.ctx.effect(() => () => this.stop(), 'octopus.cleanup');
    for (const agent of this.ctx.agents.list()) this.localAgents.refresh(agent, true);
  }
  stop(): void {
    this.stopped = true;
    this.providerLifetime.abort();
    void this.codexAccounts.dispose();
    this.localAgents.stopMaintenanceTimers();
  }
}

// Keep the published constructor name available to local adapter integrations.
export { OctopusRouter as TeamRouter };

export async function apply(ctx: Context, config: Config): Promise<void> {
  readRoutingConfig(config);
  const router = new OctopusRouter(ctx, config);
  installConfigValidation(ctx);
  installCodexAccounts(ctx, router.codexAccounts);

  installLocalAgentStatusRoute(
    ctx,
    () => effectiveLocalAgentsConfig(readRoutingConfig(config).localAgents),
    router.localAgents.discovery,
    () => router.localAgents.listShareableHostTools(),
    router.localAgents.benchmarks,
  );
  installLocalAgentRunRoutes(ctx, router.localAgents.tracker, router.localAgents.routeActions());
  ctx.inject(['settings'], child => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber), 'octopus.settingsPresentation');
  });
  await router.start();
}
