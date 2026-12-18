import { installOctopusCommand } from './octopus-command.ts';
import { coordinatorEntry, isLiveRoot, sessionMode } from './coordinator-preset.ts';
import { PROVIDER_ID as AGY_PROVIDER_ID, type StatusSnapshot } from '../../core/agy-types.ts';
import { migrateLegacyAgyStorage, migrateLegacyOctopusState } from './storage-migration.ts';
import { formatAgyStatusReport } from '../engines/agy/runtime/doctor.ts';
import { createAgyAcpEngine, type AgyAcpEngine } from '../engines/agy/engine.ts';
import { createEmbeddedAgyAdapter } from '../agents/agy-adapter.ts';
import { createOpenCodeAuthCooldown } from '../engines/opencode/auth-cooldown.ts';
import { signedInOpenCodeAdapter } from '../agents/opencode-adapter.ts';
import { createAgentConfinement } from '../sandbox/confinement.ts';
import type { HostSandboxConfine } from '../sandbox/types.ts';
import { createAccountCodexAdapter } from '../agents/codex-account-adapter.ts';
import { createGenericAcpAdapter } from '../agents/generic-acp-adapter.ts';
import { resolveLocalAgentCommand } from '../agents/cli.ts';
import type { ProtectedRootOptions } from '../sandbox/paths.ts';
import { classifyWorkspaceRoot, isWithinRoots } from '../sandbox/path-policy.ts';
import { CodexAccounts, CodexLoginBlocked } from './codex-accounts.ts';
import { createManagedService } from '../engines/opencode/managed-service.ts';
import { createNativeLogin } from '../engines/opencode/native-login.ts';
import { installOpenCodeProviders } from './opencode-account-route.ts';
import { installCodexAccounts } from './codex-account-route.ts';
import { AgentAdapterRegistry, type AdapterOptions } from '../agents/registry.ts';
import type { AgentAdapter } from '../agents/types.ts';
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
import { effectiveLocalAgentsConfig, genericAcpConfigFingerprint, inheritHostConfigFor, localAgentWritePolicySummary, sessionStorageFor } from '../../core/local-agents.ts';
import { Config, installConfigValidation, readRoutingConfig } from './config.ts';
import { promptString, CATEGORY_METADATA_BOUNDARY } from '../../core/prompt-metadata.ts';
import { scenarioRule } from '../../core/scenario-routing.ts';
import { COORDINATOR_ASYNC_GUIDANCE, WORKTREE_REVIEW_GUIDANCE } from '../../core/coordinator.ts';
import { APPROVED_PLAN_BRIEF_NAME } from '../../core/delegation-context.ts';
import { installGoalTurnHold } from './goal-turn-hold.ts';
import { resolveActiveRegistry } from '../../core/active-registry.ts';
export { Config } from './config.ts';

export const name = 'octopus';
export const inject = ['agents', 'tools', 'llm'];

function agyHealthFingerprint(status: StatusSnapshot): string {
  return JSON.stringify({
    enabled: status.enabled,
    lastError: status.lastError,
    models: status.models.map(m => m.value),
    accounts: status.accounts.map(a => ({
      id: a.id,
      enabled: a.enabled,
      authStatus: a.authStatus ?? null,
      authVerification: a.authVerification ?? null,
      tosBlocked: Boolean(a.tosBlocked),
      verificationRequired: Boolean(a.verificationRequired),
      egressStatus: a.egress?.status ?? null,
    })),
  });
}

export class OctopusRouter {
  readonly agyEngine: AgyAcpEngine;
  private stopped = false;
  private readonly providerLifetime = new AbortController();
  readonly localAgents: LocalAgentTools;
  readonly codexAccounts: CodexAccounts;
  private readonly ctx: Context;
  private readonly configuration: Config;
  private readonly customAcpIds = new Set<string>();
  private readonly customAcpEntries = new Map<string, { fingerprint: string; adapter: AgentAdapter }>();
  private customAcpDigest = '';
  private readonly syncCustomAcpAdapters: () => void;
  private readonly protectedRootOptions: () => ProtectedRootOptions;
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
    const rawAgyStorageDir =
      typeof configuration.agyAcp?.storageDir === 'string' && configuration.agyAcp.storageDir.trim()
        ? resolve(configuration.agyAcp.storageDir)
        : undefined;
    const inheritHostConfig = (agent: 'codex' | 'agy' | 'opencode') =>
      () => inheritHostConfigFor(readRoutingConfig(configuration).localAgents, agent);
    const confinement = createAgentConfinement({
      hostSandbox: () => ctx.get('sandbox') as HostSandboxConfine | undefined,
      stateDir,
      ...(rawAgyStorageDir ? { agyStorageDir: rawAgyStorageDir } : {}),
      accountHomes: () => (this.agyEngine?.active ? this.agyEngine.pool.getAccountHomes() : []),
    });
    this.agyEngine = createAgyAcpEngine(ctx, configuration.agyAcp, stateDir, {
      confinement,
      inheritHostConfig: inheritHostConfig('agy'),
      isCoordinator: owner => {
        const agent = owner as Agent;
        const mode = sessionMode(ctx, agent);
        if (mode === 'standard') return false;
        if (mode !== 'coordinator' || !this.isLiveRoot(agent))
          throw new Error('Octopus coordinator ownership unavailable. Start a new root session.');
        return true;
      },
      ...(usingDefaultStateDir
        ? { prepareDefaultStorageDir: target => { migrateLegacyAgyStorage(join(dshHome, 'agy-acp'), target, ctx.logger); } }
        : {}),
    });
    this.protectedRootOptions = () => ({
      stateDir,
      ...(rawAgyStorageDir ? { agyStorageDir: rawAgyStorageDir } : {}),
      ...(this.agyEngine.active ? { accountHomes: this.agyEngine.pool.getAccountHomes() } : {}),
    });
    ctx.provide('octopusProtectedRoots', this.protectedRootOptions);
    const effectiveCoverage = dependencies?.coverage ?? hostToolCoverage(ctx);
    const checkIsolated = () => this.checkCodexLogin(join(stateDir, 'isolated-homes'));
    this.codexAccounts = new CodexAccounts(stateDir, () => {
      const entry = effectiveLocalAgentsConfig(readRoutingConfig(configuration).localAgents).agents.codex;
      return resolveLocalAgentCommand('codex', entry.command).command;
    }, () => {
      if (this.stopped || !this.localAgents) return;
      const discovery = this.localAgents.discovery;
      discovery.invalidateAgent('codex');
      const config = effectiveLocalAgentsConfig(readRoutingConfig(configuration).localAgents);
      return discovery.revalidateAgent(config, 'codex').then(() => undefined, () => undefined);
    }, undefined, {
      checkWorkspace: target => this.checkCodexLogin(join(stateDir, target === 'isolated' ? 'isolated-homes' : 'codex-accounts')),
      inheritHostConfig: inheritHostConfig('codex'),
    });
    // Owner-only discovery also works before the user enables dispatch.
    const openCodeCommand = () => {
      const entry = effectiveLocalAgentsConfig(readRoutingConfig(configuration).localAgents).agents.opencode;
      if (!this.stopped) return resolveLocalAgentCommand('opencode', entry?.command).command;
    };
    const openCodeCooldown = createOpenCodeAuthCooldown();
    const service = (nativeStorage: 'shared' | 'isolated') => createManagedService(openCodeCommand, {
      stateDir, nativeStorage, inheritHostConfig: inheritHostConfig('opencode'), confinement, checkWorkspace: checkIsolated,
      warn: event => ctx.logger.warn('OpenCode service %s', JSON.stringify(event)),
    });
    const login = createNativeLogin(() => {
      const entry = effectiveLocalAgentsConfig(readRoutingConfig(configuration).localAgents).agents.opencode;
      if (!this.stopped && entry?.enabled) return resolveLocalAgentCommand('opencode', entry.command).command;
    }, () => effectiveLocalAgentsConfig(readRoutingConfig(configuration).localAgents).agents.opencode?.autoParticipate === true, stateDir, service('shared'),
      () => sessionStorageFor(effectiveLocalAgentsConfig(readRoutingConfig(configuration).localAgents), 'opencode'), service('isolated'),
      inheritHostConfig('opencode'));
    login.checkSettings();
    this.providerLifetime.signal.addEventListener('abort', login.dispose, { once: true });
    ctx.on('loader/volatile-update', login.checkSettings);
    let probingAgy = 0;
    let lastAgyHealth = this.agyEngine.active ? agyHealthFingerprint(this.agyEngine.pool.getStatus()) : '';
    const baseAgyAdapter = createEmbeddedAgyAdapter(this.agyEngine);
    const agyAdapter: AgentAdapter = this.agyEngine.active
      ? {
          ...baseAgyAdapter,
          get requiresParent() { return baseAgyAdapter.requiresParent === true; },
          get manifest() { return baseAgyAdapter.manifest; },
          probe: async (entry, options) => {
            probingAgy++;
            try {
              const result = await baseAgyAdapter.probe(entry, options);
              if (this.agyEngine.active) {
                lastAgyHealth = agyHealthFingerprint(this.agyEngine.pool.getStatus());
              }
              return result;
            } catch (err) {
              if (probingAgy === 1 && this.agyEngine.active && !this.stopped) {
                const next = agyHealthFingerprint(this.agyEngine.pool.getStatus());
                if (next !== lastAgyHealth) {
                  lastAgyHealth = next;
                  this.localAgents?.discovery.invalidateAgent('agy');
                }
              }
              throw err;
            } finally {
              probingAgy--;
            }
          },
        }
      : baseAgyAdapter;
    const adapterRegistry = dependencies?.adapterRegistry ?? dependencies?.localAgentDiscovery?.adapterRegistry ?? new AgentAdapterRegistry([
      createAccountCodexAdapter(this.codexAccounts, stateDir, checkIsolated, inheritHostConfig('codex'), confinement), agyAdapter,
      signedInOpenCodeAdapter(stateDir, login, confinement, checkIsolated, inheritHostConfig('opencode'), openCodeCooldown),
    ]);
    this.syncCustomAcpAdapters = () => {
      if (this.stopped) return;
      const custom = effectiveLocalAgentsConfig(readRoutingConfig(configuration).localAgents).customAcpAgents ?? [];
      const digest = genericAcpConfigFingerprint(custom);
      if (digest === this.customAcpDigest) return;
      this.customAcpDigest = digest;
      const nextIds = new Set<string>();
      const nextAdapters: AgentAdapter[] = [];
      for (const spec of custom) {
        nextIds.add(spec.id);
        const fingerprint = genericAcpConfigFingerprint([spec]);
        const existing = this.customAcpEntries.get(spec.id);
        if (existing && existing.fingerprint === fingerprint) {
          nextAdapters.push(existing.adapter);
        } else {
          const adapter = createGenericAcpAdapter(spec, { confinement, stateDir });
          this.customAcpEntries.set(spec.id, { fingerprint, adapter });
          nextAdapters.push(adapter);
        }
      }
      for (const id of [...this.customAcpEntries.keys()]) {
        if (!nextIds.has(id)) this.customAcpEntries.delete(id);
      }
      const changed = adapterRegistry.syncManaged(this.customAcpIds, nextAdapters);
      if (changed) this.localAgents?.discovery.invalidate();
    };
    this.syncCustomAcpAdapters();
    ctx.on('loader/volatile-update', this.syncCustomAcpAdapters);
    this.localAgents = new LocalAgentTools(ctx, {
      config: () => readRoutingConfig(configuration),
      root: a => this.isLiveRoot(a),
      mode: a => sessionMode(ctx, a),
      isAgy: a => a.model.current()?.provider === AGY_PROVIDER_ID,
    }, {
      adapterRegistry,
      ...(dependencies?.adapters ? { adapters: dependencies.adapters } : {}),
      stateDir,
      protectedRoots: this.protectedRootOptions,
      policy: configuration.localAgentExecution,
      coverage: effectiveCoverage,
      ...(dependencies?.localAgentDiscovery ? { discovery: dependencies.localAgentDiscovery } : {}),
      ...(dependencies?.localAgentRunner ? { runner: dependencies.localAgentRunner } : {}),
    });
    if (this.agyEngine.active) {
      const agyPool = this.agyEngine.pool;
      lastAgyHealth = agyHealthFingerprint(agyPool.getStatus());
      const onAgyStatusDirty = () => {
        if (this.stopped || probingAgy > 0) return;
        const next = agyHealthFingerprint(agyPool.getStatus());
        if (next === lastAgyHealth) return;
        lastAgyHealth = next;
        this.localAgents?.discovery.invalidateAgent('agy');
      };
      agyPool.on('statusDirty', onAgyStatusDirty);
      this.providerLifetime.signal.addEventListener('abort', () => {
        agyPool.off('statusDirty', onAgyStatusDirty);
      }, { once: true });
    }
    installOpenCodeProviders(ctx, this.providerLifetime.signal, () => {
      // The volatile reference returns a stable immutable snapshot until a save.
      // A disable/re-enable cycle must not revive a previous text confirmation.
      if (this.stopped || !effectiveLocalAgentsConfig(readRoutingConfig(configuration).localAgents).agents.opencode?.enabled)
        return undefined;
      return configuration.routing.get();
    }, login, () => {
      openCodeCooldown.clear();
      login.invalidateCatalog();
      this.localAgents.discovery.invalidate();
    });
  }

  private checkCodexLogin(store: string) {
    const wd = this.ctx.get('workingDirectory');
    const roots = new Set<string>();
    const coordinatorRoots = new Set<string>();
    const add = (root?: string) => { if (root) roots.add(resolve(root)); };
    const addCoordinator = (root?: string) => { if (root) coordinatorRoots.add(resolve(root)); };
    add(wd?.defaultDirectory ?? process.cwd());
    for (const agent of this.ctx.agents.list()) {
      if (wd?.host?.(agent.session)) continue;
      const target = sessionMode(this.ctx, agent) === 'coordinator' ? addCoordinator : add;
      target(wd?.get?.(agent.session));
      target(agent.session.header.cwd);
      target((agent.ctx ?? this.ctx).get('sandboxPolicy')?.resolve({ session: agent.session })?.workspaceRoot);
    }
    for (const run of this.localAgents.tracker.list()) {
      if (!isLocalAgentRunLive(run.phase)) continue;
      add(run.cwd);
      add(run.worktree?.repoRoot);
      add(run.worktree?.path);
      run.readPaths?.forEach(add);
    }
    if (this.agyEngine.active) {
      add(this.agyEngine.getConfig().workspaceRoot);
    }
    const userHome = resolve(homedir());
    const opts = this.protectedRootOptions();
    for (const root of roots) {
      // Refuse when a workspace is inside the credential store, or when the store is placed
      // inside a project workspace (but allow the standard ~/.dsh/storages/octopus under $HOME).
      if (isWithinRoots([root], store)) throw new CodexLoginBlocked('unsafe_account_location');
      if (root !== userHome && root !== '/' && isWithinRoots([store], root)) {
        throw new CodexLoginBlocked('unsafe_account_location');
      }
    }
    for (const root of coordinatorRoots) {
      if (isWithinRoots([root], store)) throw new CodexLoginBlocked('unsafe_account_location');
      if (isWithinRoots([store], root)) {
        if (root !== userHome && classifyWorkspaceRoot(root, { ...opts, requirePhysical: false }) !== 'coordination-root') {
          throw new CodexLoginBlocked('unsafe_account_location');
        }
      }
    }
  }

  private isLiveRoot(agent: Agent): boolean {
    return !this.stopped && isLiveRoot(this.ctx, agent);
  }
  private visibleCoordinatorToolNames(
    agent: Agent,
    scope: unknown,
    toolStep: { readonly agent: Agent; readonly declarations: readonly { readonly name: string }[] } | undefined,
  ): Set<string> {
    const targetScope = (scope ?? agent) as object;
    try {
      const declarations = toolStep !== undefined && toolStep.agent === targetScope
        ? toolStep.declarations
        : this.ctx.tools.getAll(targetScope);
      return new Set(declarations.map(tool => tool.name));
    } catch {
      return new Set();
    }
  }
  async start(): Promise<void> {
    this.localAgents.install();
    this.ctx.effect(
      () => installGoalTurnHold(this.ctx, this.localAgents.tracker, a => this.isLiveRoot(a), this.providerLifetime.signal),
      'octopus.goalTurnHold',
    );
    const agyReady = () => this.agyEngine.active && this.agyEngine.getConfig().enabled && this.agyEngine.getConfig().mcpBridge;
    // A co-installed standalone AGY provider does not implement this session's
    // restricted role. Refuse before invoking it, not after its first action.
    this.ctx.on('agent/pre-step', async ({ agent, modelSelection }, next) => {
      const mode = sessionMode(this.ctx, agent);
      if (mode === 'unavailable') throw new Error('Octopus preset mismatch. Start a new coordinator session.');
      if (mode === 'standard') return next();
      if (!this.isLiveRoot(agent) || this.ctx.tools.getAll(agent).some(tool => !coordinatorEntry(tool.name)))
        throw new Error('Octopus Coordinator requires a restricted root session. Check the preset and start a new session.');
      if (modelSelection.provider === AGY_PROVIDER_ID && !agyReady())
        throw new Error('AGY 总控需要启用 Octopus 内置 AGY 和主对话反向 MCP 桥，请检查主模型和桥接设置。');
      return next();
    }, { prepend: true });
    installOctopusCommand(this.ctx, this.localAgents, () => readRoutingConfig(this.configuration),
      () => this.agyEngine.active ? formatAgyStatusReport(this.agyEngine.pool.getStatus()) : this.agyEngine.getCoInstallConflict().reason,
      agent => this.isLiveRoot(agent), agyReady);
    this.ctx.inject(['systemPrompt'], child => {
      child.effect(() => child.systemPrompt.section({
        name: 'octopus:local-agents', order: child.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_SUFFIX') - 1,
        interpolate: false,
        text: ({ agent, scope, toolStep }) => {
          if (!agent || !this.isLiveRoot(agent)) return '';
          const config = readRoutingConfig(this.configuration);
          const mode = sessionMode(this.ctx, agent);
          if (mode === 'unavailable') return 'Preset mismatch. Do not execute tasks; start a new Octopus Coordinator session.';
          const coordinator = mode === 'coordinator';
          const registry = resolveActiveRegistry(config);
          const local = effectiveLocalAgentsConfig(config.localAgents);
          const enabled = this.localAgents.discovery.detectActiveAgents(local);
          const visibleTools = coordinator ? this.visibleCoordinatorToolNames(agent, scope, toolStep) : undefined;
          if (!enabled.length || !registry.entries.length) {
            if (!coordinator) return '';
            const lines = ['No local agents or task categories are enabled for new delegation. Explain how to enable them.'];
            if (visibleTools?.has('local_agent_worktree')) lines.push(WORKTREE_REVIEW_GUIDANCE);
            if (visibleTools?.has('local_agent_delegate') || visibleTools?.has('local_agent_result')) {
              lines.push(COORDINATOR_ASYNC_GUIDANCE);
            }
            if (visibleTools?.has('local_agent_result')) {
              lines.push('Use background notifications and local_agent_result (by run_id, batch runs, or empty args to list session runs) to inspect retained runs.');
            }
            if (visibleTools?.has('local_agent_cancel')) {
              lines.push('Use local_agent_cancel to stop specific active run(s).');
            }
            return lines.join('\n');
          }
          const active = registry.entries.filter(entry => !scenarioRule(config.scenarioRoutes, entry.id)?.needsLocalTarget);
          const custom = active.filter(entry => entry.origin === 'custom');
          const categories = 'Automatic routing categories: ' + (active.map(row => row.id).join(', ') || 'none') + '.';
          if (!coordinator) return 'Delegate only when requested by the user. Use local_agent_delegate.' +
            (config.behavior.guidance ? ' ' + WORKTREE_REVIEW_GUIDANCE + ' ' + localAgentWritePolicySummary(local.writePolicy) + ' ' + categories : '');
          const lines: string[] = [];
          if (visibleTools?.has('local_agent_delegate')) {
            lines.push(
              'Use local_agent_delegate for research, code, review and extensive checks. Parallelize independent tasks. Use worktree:false for read-only tasks, worktree:true for implementation. In plan mode only delegate read-only research.',
            );
            lines.push(
              'New local agents start isolated without this conversation’s history. Pass confirmed constraints in context, known workspace paths in focus_files, completed upstream findings in context_from_runs (do not re-transcribe them), and shared specs in briefs' +
              (visibleTools?.has('local_agent_brief')
                ? ' (manage shared specs via local_agent_brief; approved plans are archived automatically as approved-plan.md).'
                : '.') +
              ' Use inspect_run_id for read-only review directly inside an active unmerged worktree. Prefer resume_run_id to continue the same worktree/module or answer a blocker rather than starting a fresh run.',
            );
          }
          if (visibleTools?.has('local_agent_worktree')) lines.push(WORKTREE_REVIEW_GUIDANCE);
          if (visibleTools?.has('local_agent_delegate') || visibleTools?.has('local_agent_result')) {
            lines.push(COORDINATOR_ASYNC_GUIDANCE);
          }
          if (visibleTools?.has('local_agent_result')) {
            lines.push('Use background notifications and local_agent_result (by run_id, batch runs, or empty args to list session runs) for evidence.');
          }
          if (visibleTools?.has('local_agent_cancel')) {
            lines.push('Use local_agent_cancel to stop specific active run(s).');
          }
          if (visibleTools?.has('local_agent_status')) {
            lines.push('Use local_agent_status for routing or availability questions. Avoid polling.');
          }
          lines.push(categories);
          if (active.length < registry.entries.length) {
            lines.push('Other enabled categories require an explicit local target until reconfigured.');
          }
          if (config.behavior.guidance && custom.length) {
            lines.push(CATEGORY_METADATA_BOUNDARY, ...custom.map(row => JSON.stringify(row.id) + ' ' + promptString(row.purposeEn)));
          }
          if (visibleTools?.has('local_agent_delegate')) {
            lines.push(
              'Describe the task and difficulty accurately. Request only the minimum capabilities required. Never add constraints to steer executor, model, account or effort. The host selects the route. For a one-time explicit choice use the workbench. Resume via resume_run_id. Do not poll.',
            );
          }
          return lines.join('\n');
        },
      }), 'octopus.localAgentsPrompt');
    });
    this.ctx.on('agent/created', ({agent}) => { this.localAgents.refresh(agent); return undefined; });
    this.ctx.on('agent/disposed', ({agent}) => this.localAgents.forget(agent));
    this.ctx.on('loader/volatile-update', () => this.localAgents.refreshVisibility('config'));
    this.ctx.on('session/event', (session,event) => {
      if (String(event.type) === 'agent-preset/selected') {
        const agent = this.ctx.agents.get(session.id);
        if (agent?.session === session) this.localAgents.refresh(agent);
      }
    });
    this.ctx.on('tools/result', (exec, result) => {
      try {
        if (exec.name !== 'exit_plan_mode' || result.isError || exec.parent || exec.host || !exec.agent) return;
        if (!this.isLiveRoot(exec.agent)) return;
        const value = result.value as { approved?: unknown } | undefined;
        if (value?.approved !== true) return;
        const plan = (exec.arguments as { plan?: unknown } | undefined)?.plan;
        if (typeof plan !== 'string' || !plan.trim()) return;
        this.localAgents.sessionContext.writeBrief(String(exec.agent.id), APPROVED_PLAN_BRIEF_NAME, plan, {
          source: 'plan-mode',
          truncateOnOversize: true,
        });
      } catch (err) {
        this.ctx.logger?.warn?.(`Could not archive approved plan brief: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
    this.ctx.effect(() => () => this.stop(), 'octopus.cleanup');
    this.localAgents.refreshVisibility('startup');
  }
  async stop(): Promise<void> {
    this.stopped = true;
    this.providerLifetime.abort();
    this.localAgents.discovery.invalidate();
    try {
      await this.localAgents.dispose();
    } finally {
      await this.codexAccounts.dispose();
    }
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
    options => router.localAgents.listShareableHostTools(undefined, options),
    router.localAgents.benchmarks,
  );
  installLocalAgentRunRoutes(ctx, router.localAgents.tracker, router.localAgents.routeActions());
  ctx.inject(['settings'], child => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber), 'octopus.settingsPresentation');
  });
  await router.start();
}
