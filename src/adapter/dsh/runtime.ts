import type {} from '@deepseek-ai/dsh-agent-preset-registry';
import { OctopusAnalyticsStore } from './analytics-store.ts';
import { installDeliveryContext } from './delivery-context.ts';
import { previewCoordinatorBridge } from '../engines/agy/mcp/display.ts';
import { coordinatorPreferences, managementReport } from './tool-management.ts';
import { readUsage, registerUsage, registerUsageSummary, recordPublication } from './tool-usage.ts';
import type { ExposureSettings } from './coordinator-exposure.ts';
import { installOctopusCommand } from './octopus-command.ts';
import { coordinatorChildRoot, coordinatorView, isLiveRoot, sessionMode } from './coordinator-preset.ts';
import { PROVIDER_ID as AGY_PROVIDER_ID } from '../../core/agy-types.ts';
import { migrateLegacyAgyStorage, migrateLegacyOctopusState } from './storage-migration.ts';
import { formatAgyStatusReport } from '../engines/agy/runtime/doctor.ts';
import { createAgyAcpEngine, type AgyAcpEngine } from '../engines/agy/engine.ts';
import { createEmbeddedAgyAdapter } from '../agents/agy-adapter.ts';
import { createAgentConfinement } from '../sandbox/confinement.ts';
import type { HostSandboxConfine } from '../sandbox/types.ts';
import { createAccountCodexAdapter } from '../agents/codex-account-adapter.ts';
import { createGenericAcpAdapter } from '../agents/generic-acp-adapter.ts';
import { resolveLocalAgentCommand } from '../agents/cli.ts';
import type { ProtectedRootOptions } from '../sandbox/paths.ts';
import { classifyWorkspaceRoot, isWithinRoots } from '../sandbox/path-policy.ts';
import { CodexAccounts, CodexLoginBlocked } from './codex-accounts.ts';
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
import { effectiveLocalAgentsConfig, genericAcpConfigFingerprint, inheritHostConfigFor, localAgentWritePolicySummary } from '../../core/local-agents.ts';
import { Config, installConfigValidation, readRoutingConfig } from './config.ts';
import { promptString, CATEGORY_METADATA_BOUNDARY } from '../../core/prompt-metadata.ts';
import { scenarioRule } from '../../core/scenario-routing.ts';
import { COORDINATOR_ASYNC_GUIDANCE, COORDINATOR_REVIEW_GUIDANCE, WORKTREE_REVIEW_GUIDANCE } from '../../core/coordinator.ts';
import { APPROVED_PLAN_BRIEF_NAME } from '../../core/delegation-context.ts';
import { installGoalTurnHold } from './goal-turn-hold.ts';
import { resolveActiveRegistry } from '../../core/active-registry.ts';
export { Config } from './config.ts';

export const name = 'octopus';
export const inject = ['agents', 'tools', 'llm'];

const RESULT_GUIDANCE =
  'A notice body already contains the answer. Use the reported evidence directly and merge overlapping findings. ' +
  'Follow readWith only for specific missing details, unresolved gaps or ambiguous outcomes. Pin run_id and turn. ' +
  'For a result set, make a risk matrix before reading more source. Spend at most 2 review batches, 6 files and 12 path:line ranges on spot-checks. ' +
  'Accept cited normal findings and record unverified gaps when the budget is exhausted. ' +
  'Rely on background notifications. Skip run queries when nothing needs attention. Do not poll. ' +
  'For missing evidence use local_agent_result by run_id or batch runs. Empty arguments list only the working set (active or unresolved runs). ' +
  'Use include_history or include_archived only when explicitly asked to revisit history.';

function agyHealthFingerprint(pool: Extract<AgyAcpEngine, { active: true }>['pool']): string {
  // The union can stay identical while a different account becomes the only
  // eligible provider of a model or effort. Ignore observation/usage timestamps.
  const status = pool.getStatus();
  return JSON.stringify({
    enabled: status.enabled,
    lastError: status.lastError,
    preferred: status.preferredAccountId,
    routing: status.config.modelAccountRouting,
    models: status.models,
    accounts: status.accounts.map(a => ({
      id: a.id,
      enabled: a.enabled,
      catalog: pool.getAccountCatalogSnapshot(a.id),
      quota: a.quota?.groups,
      cooldowns: Object.entries(a.families).filter(([, state]) => state.cooldownUntil !== undefined)
        .map(([family, state]) => [family, state.cooldownUntil]),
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
    const inheritHostConfig = (agent: 'codex' | 'agy') =>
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
      coordinatorPreferences: owner => coordinatorPreferences(ctx, owner as Agent),
      onPublished: (owner, display) => recordPublication(ctx, owner as Agent, display),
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
    // The volatile routing object is replaced on save. Resolve its presentation
    // settings once per revision, including explicit worker grants.
    let exposure: { source: unknown; settings: ExposureSettings } | undefined;
    ctx.provide('octopusExposureSettings', () => {
      const source = configuration.routing.get();
      if (!exposure || exposure.source !== source) {
        const routing = readRoutingConfig(configuration);
        exposure = { source, settings: {
          ...(routing.toolExposure ?? { mode: 'adaptive' }), sharing: routing.localAgents?.hostCapabilities,
        } };
      }
      return exposure.settings;
    });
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
    let probingAgy = 0;
    let lastAgyHealth = this.agyEngine.active ? agyHealthFingerprint(this.agyEngine.pool) : '';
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
                lastAgyHealth = agyHealthFingerprint(this.agyEngine.pool);
              }
              return result;
            } catch (err) {
              if (probingAgy === 1 && this.agyEngine.active && !this.stopped) {
                const next = agyHealthFingerprint(this.agyEngine.pool);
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
      createAccountCodexAdapter(this.codexAccounts, stateDir, checkIsolated, inheritHostConfig('codex'), confinement),
      agyAdapter,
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
      analytics: {
        store: new OctopusAnalyticsStore(stateDir),
        accountUsage: () => this.agyEngine.active ? this.agyEngine.pool.getStatus().accountUsage : undefined,
      },
      protectedRoots: this.protectedRootOptions,
      policy: configuration.localAgentExecution,
      coverage: effectiveCoverage,
      ...(dependencies?.localAgentDiscovery ? { discovery: dependencies.localAgentDiscovery } : {}),
      ...(dependencies?.localAgentRunner ? { runner: dependencies.localAgentRunner } : {}),
    });
    // Install before startup can suspend or fail. Cancel at unload entry,
    // then let effect cleanup wait for the very same shutdown as manual stop.
    const unload = ctx.fiber.signal;
    const stop = () => { void this.stop().catch(() => {}); };
    ctx.effect(() => {
      unload.addEventListener('abort', stop, { once: true, signal: this.providerLifetime.signal });
      return () => this.stop();
    }, 'octopus.cleanup');
    if (this.agyEngine.active) {
      const agyPool = this.agyEngine.pool;
      lastAgyHealth = agyHealthFingerprint(agyPool);
      const onAgyStatusDirty = () => {
        if (this.stopped || probingAgy > 0) return;
        const next = agyHealthFingerprint(agyPool);
        if (next === lastAgyHealth) return;
        lastAgyHealth = next;
        this.localAgents?.discovery.invalidateAgent('agy');
      };
      agyPool.on('statusDirty', onAgyStatusDirty);
      this.providerLifetime.signal.addEventListener('abort', () => {
        agyPool.off('statusDirty', onAgyStatusDirty);
      }, { once: true });
    }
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
    this.localAgents.installWorkspaceLifecycle();
    this.localAgents.install();
    await installDeliveryContext(this.ctx, this.localAgents.tracker, a => this.isLiveRoot(a));
    this.ctx.effect(
      () => installGoalTurnHold(this.ctx, this.localAgents.tracker, a => this.isLiveRoot(a), this.providerLifetime.signal),
      'octopus.goalTurnHold',
    );
    const agyReady = () => this.agyEngine.active && this.agyEngine.getConfig().enabled && this.agyEngine.getConfig().mcpBridge;
    // A co-installed standalone AGY provider does not implement this session's
    // restricted role. Refuse before invoking it, not after its first action.
    this.ctx.on('agent/pre-step', async ({ agent, modelSelection }, next) => {
      const mode = sessionMode(this.ctx, agent);
      if (mode === 'standard') return next();
      // A throw returns the claimed input to the inbox and can strand a
      // caller-delivered activation. Reject denied children as a blocked turn.
      if (agent.session.header.origin === 'subagent') {
        if (this.stopped || modelSelection.provider === AGY_PROVIDER_ID || !coordinatorChildRoot(this.ctx, agent))
          return { kind: 'reject' };
        return next();
      }
      if (mode === 'unavailable') throw new Error('Octopus preset mismatch. Start a new coordinator session.');
      if (!this.isLiveRoot(agent) || !coordinatorView(this.ctx, agent))
        throw new Error('Octopus Coordinator requires a live root session with a compatible tool registry. Check the preset and execution host.');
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
              lines.push(RESULT_GUIDANCE);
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
              'Use local_agent_delegate for research, code and extensive checks. Parallelize independent tasks. Use worktree:false for read-only tasks, worktree:true for implementation. In plan mode only delegate read-only research.',
              COORDINATOR_REVIEW_GUIDANCE,
            );
            lines.push(
              'Agents may receive a redacted session summary. Directory entries, Skills and memory search tools indicate what can be requested. Their contents are not automatically delivered. ' +
              'Pass user instructions, project rules and constraints in context. Supply known path:line anchors in focus_files, relevant completed findings in context_from_runs and shared specs in briefs. Ask for concise findings, checks and gaps.' +
              (visibleTools?.has('local_agent_brief')
                ? ' Manage specs via local_agent_brief. Check the automatic approved-plan.md archive for completeness and split plans over 28 KiB into smaller briefs.'
                : '') +
              ' Use inspect_run_id for read-only review directly inside an active unmerged worktree. Prefer resume_run_id to continue the same worktree/module or answer a blocker rather than starting a fresh run.',
            );
          }
          if (visibleTools?.has('local_agent_worktree')) lines.push(WORKTREE_REVIEW_GUIDANCE);
          if (visibleTools?.has('local_agent_delegate') || visibleTools?.has('local_agent_result')) {
            lines.push(COORDINATOR_ASYNC_GUIDANCE);
          }
          if (visibleTools?.has('local_agent_result')) {
            lines.push(RESULT_GUIDANCE);
          }
          if (visibleTools?.has('local_agent_cancel')) {
            lines.push('Use local_agent_cancel to stop specific active run(s).');
          }
          if (visibleTools?.has('local_agent_status')) {
            lines.push('Use local_agent_status only for routing or availability questions.');
          }
          lines.push(categories);
          if (active.length < registry.entries.length) {
            lines.push('Other enabled categories require an explicit local target until reconfigured.');
          }
          if (config.behavior.guidance && custom.length) {
            lines.push(CATEGORY_METADATA_BOUNDARY, ...custom.map(row => JSON.stringify(row.id) + ' ' + promptString(row.purposeEn)));
          }
          if (visibleTools?.has('local_agent_delegate')) {
            const cwd = this.ctx.get('workingDirectory')?.get(agent.session);
            const broad = cwd && classifyWorkspaceRoot(cwd, { ...this.protectedRootOptions(), requirePhysical: false }) === 'coordination-root';
            lines.push(
              (broad
                ? 'For new delegations provide prompt and cwd. Choose a verified physical subproject under the session directory. Do not use the whole home directory. '
                : 'Only prompt is required to delegate in a project. ') +
              'Omit agent, model, effort, and constraints for automatic routing. Pass agent or model only when the user names one. Resume via resume_run_id.',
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
      if (event.type === 'agent-preset/selected') {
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
        });
      } catch (err) {
        this.ctx.logger?.warn?.(`Could not archive approved plan brief: ${err instanceof Error ? err.message : String(err)}`);
      }
    });
    this.localAgents.refreshVisibility('startup');
  }
  private shutdown?: Promise<void>;
  stop(): Promise<void> {
    return this.shutdown ??= this.dispose();
  }

  private async dispose(): Promise<void> {
    this.stopped = true;
    this.providerLifetime.abort();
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

  let usage: Awaited<ReturnType<typeof registerUsage>> | undefined;
  try {
    if (ctx.get('sessionData')) usage = await registerUsage(ctx);
  } catch { ctx.logger.warn('Tool usage statistics are unavailable.'); }
  if (usage) {
    try { await registerUsageSummary(ctx, usage); }
    catch { ctx.logger.warn('Using exact reads for historical tool usage.'); }
  }
  installLocalAgentStatusRoute(
    ctx,
    () => effectiveLocalAgentsConfig(readRoutingConfig(config).localAgents),
    router.localAgents.discovery,
    options => router.localAgents.listShareableHostTools(undefined, options),
    (id, draft) => managementReport(ctx, {
      ready: router.agyEngine.active && router.agyEngine.getConfig().enabled && router.agyEngine.getConfig().mcpBridge,
      preview: previewCoordinatorBridge,
      publication: owner => router.agyEngine.active ? router.agyEngine.publication(owner) : undefined,
    }, usage, id, draft),
    async (sessionId, query, signal) => {
      const agent = ctx.agents.list().find(candidate => candidate.session.id === sessionId);
      if (!agent || !usage) return;
      const valid = () => isLiveRoot(ctx, agent) && sessionMode(ctx, agent) === 'coordinator' && coordinatorView(ctx, agent);
      if (!valid()) return;
      const report = await readUsage(ctx, usage, agent, query, signal);
      return valid() ? report : undefined;
    },
  );
  installLocalAgentRunRoutes(ctx, router.localAgents.tracker, router.localAgents.routeActions());
  ctx.inject(['settings'], child => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber), 'octopus.settingsPresentation');
  });
  await router.start();
}
