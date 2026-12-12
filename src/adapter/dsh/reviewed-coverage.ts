import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute, join } from 'node:path';
import { types } from 'node:util';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { ToolDefinition, ToolStep } from '@deepseek-ai/dsh-tools';
import { PreparationRefused } from '../../core/dispatch-receipt.ts';

export interface VerifiedPtcRoot {
  declaredBy(toolStep: ToolStep | undefined): boolean;
  bindings(scope?: Agent, toolStep?: ToolStep): readonly ToolDefinition[];
  /** @internal alpha.4 PtcToolRegistry single-name lookup, matching its own pipeline. */
  binding?(name: string, scope?: Agent, toolStep?: ToolStep): ToolDefinition | undefined;
}
export type AuditedRoot = { kind: 'native'; root: object } | { kind: 'ptc'; root: VerifiedPtcRoot };

/** Single-name PTC binding lookup matching PtcToolRegistry's own pipeline, with a list fallback for test doubles. */
export function lookupPtcBinding(
  root: VerifiedPtcRoot,
  name: string,
  agent: Agent,
  toolStep?: ToolStep,
): ToolDefinition | undefined {
  if (typeof root.binding === 'function') {
    return root.binding(name, agent, toolStep);
  }
  const current = root.bindings(agent).find(tool => tool.name === name);
  if (current === undefined || toolStep === undefined) return current;
  return root.bindings(agent, toolStep).find(tool => tool.name === name) === current ? current : undefined;
}

/** alpha.4 has no transport/executor attestation API. Isolate two read-only implementation probes;
 * exact class identity (never an adapter label) and released package versions are mandatory.
 * Unrecognized implementations stay closed, not implicitly treated as OpenAI-compatible/trusted. */
export interface ReviewedCoverage {
  ownsTeamQuery?(agent: Agent, definition: ToolDefinition): boolean;
  assertParentTransport(provider: string): void;
  assertNativeRegistry(agent: Agent): void;
  assertManagedRegistry?(agent: Agent): void;
  assertCaller(agent: Agent, provider: string): void;
  assertReviewer(provider: string): void;
  assertBackend(agent: Agent, native: ToolDefinition|undefined, team: boolean): void;
  auditedRoot?(agent: Agent): AuditedRoot | undefined;
}
export function isTeamBoardQuery(name: string) {
  return name === 'team_task_get' || name === 'team_task_list';
}

export function hostPackageSources(ctx: Context) {
  const sources = [createRequire(import.meta.url)];
  const profile = ctx.get?.('profileContext') as {installAnchor?: string} | undefined;
  if (profile?.installAnchor && isAbsolute(profile.installAnchor)) sources.push(createRequire(profile.installAnchor));
  if (process.env.DSH_INSTALL_DIR) sources.push(createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json')));
  if (process.argv[1]) {
    try {
      const entry = realpathSync(process.argv[1]);
      if (isAbsolute(entry)) sources.push(createRequire(entry));
    } catch { /* Non-filesystem or synthetic argv[1] entry. */ }
  }
  return sources;
}

/** Resolve dependencies from the exact implementation that owns this service.
 * The Team plugin can legitimately import its registry class from another graph. */
export function alpha4ToolsModule(ctx: Context) {
  for (const source of hostPackageSources(ctx)) try {
    const host = createRequire(source.resolve('@deepseek-ai/dsh-tools'));
    if (host('@deepseek-ai/dsh-tools/package.json').version === '0.2.3-alpha.4' &&
        host('@deepseek-ai/dsh-tools').ToolsService.prototype === Object.getPrototypeOf(ctx.tools)) return host;
  } catch { /* optional install anchor */ }
  return undefined;
}

// alpha.4 tags scoped contexts with a module-private Symbol('dsh.scope').
// A foreign tag cannot establish a scope; it can only disqualify a global mount.
function hasScopeTag(context: Context): boolean {
  for (let current: object | null = context; current; current = Object.getPrototypeOf(current)) {
    if (Object.getOwnPropertySymbols(current).some(key => key.description === 'dsh.scope')) return true;
  }
  return false;
}

// Cordis creates a fresh traced view on each get(). Only compare the underlying
// service identity here. All actual calls still use the scoped public view.
export function serviceIdentity(service: object | undefined): unknown {
  return service && (Reflect.get(service, Symbol.for('cordis.original')) ?? service);
}

type RegistryLookup = { get(name: string, scope?: Agent): ToolDefinition | undefined };
type Layer = { tools: RegistryLookup; includes: { values(): Iterable<RegistryLookup> } };
type ToolLayers = {global: Layer; peek(scope: object): Layer | undefined};

// alpha.4 registers native tools directly in the fiber's scope. A root lookup
// by name alone can instead return an inherited or included tool.
function toolLayers(context: Context): ToolLayers | undefined {
  return (context.tools as unknown as {layers?: ToolLayers}).layers;
}

/** alpha.4 tool-skill registers one direct entry in the mount's own layer.
 * A same-name shadow, including one already present at step capture, is not it. */
export function ownsNativeSkill(ctx: Context, agent: Agent, definition: ToolDefinition, name: string) {
  const host = alpha4ToolsModule(ctx);
  if (!host || definition.name !== 'skill') return false;
  const { scopeOf, scopeChainOf } = host('@deepseek-ai/dsh-scope');
  const layers = toolLayers(ctx);
  if (!layers || scopeOf(agent.ctx) !== agent) return false;
  const pkg = '@deepseek-ai/dsh-tool-skill';
  for (const req of hostPackageSources(ctx)) try {
    if (req(pkg + '/package.json').version !== '0.2.3-alpha.4') continue;
    const tool = createRequire(req.resolve(pkg));
    const registry = createRequire(tool.resolve('@deepseek-ai/dsh-skill'));
    if (registry('@deepseek-ai/dsh-skill/package.json').version !== '0.2.3-alpha.4' ||
        Object.getPrototypeOf(ctx.get('skills')) !== registry('@deepseek-ai/dsh-skill').SkillRegistry.prototype ||
        registry('@deepseek-ai/dsh-scope').scopeOf(agent.ctx) !== agent) continue;
    for (const fiber of ctx.registry.get(req(pkg))?.fibers ?? []) {
      if (fiber.state !== 2 || fiber.ctx.fiber !== fiber || !fiber.getEffects().some(e => e.label === 'tools.register()')) continue;
      const scope = scopeOf(fiber.ctx);
      if (scope === undefined ? hasScopeTag(fiber.ctx) : !scopeChainOf(agent).includes(scope)) continue;
      const layer = scope === undefined ? layers.global : layers.peek(scope);
      if (layer?.tools.get('skill') !== definition) continue;
      const excluded = (fiber.effectiveConfig as { excludedSkills?: string[] }).excludedSkills;
      if (excluded?.includes(name)) return false;
      if (['tools', 'skills', 'workingDirectory'].every(key =>
        serviceIdentity(ctx.get(key)) === serviceIdentity(fiber.ctx.get(key)) &&
        serviceIdentity(ctx.get(key)) === serviceIdentity(agent.ctx.get(key)))) return true;
    }
  } catch { /* Unverified mounts confer no authority. */ }
  return false;
}

export function alpha4Coverage(ctx: Context): ReviewedCoverage {
  const sources = hostPackageSources(ctx);
  function prototypes(pkg: string, key: string): Set<object> {
    const result = new Set<object>();
    for (const req of sources) try {
      if (req(`${pkg}/package.json`).version !== '0.2.3-alpha.4') continue;
      const proto = req(pkg)[key]?.prototype;
      if (proto) result.add(proto);
    } catch { /* optional host package, incompatible version, or distinct module graph */ }
    return result;
  }
  let known: { api: Set<object>; native: Set<object>; ptc: Set<object> } | undefined;
  function load() {
    return known ??= {
      api: new Set([...prototypes('@deepseek-ai/dsh-llm-pi-ai','PiAiAdapter'), ...prototypes('@deepseek-ai/dsh-llm-deepseek','DeepSeekAdapter')]),
      native: prototypes('@deepseek-ai/dsh-tool-registry-native', 'NativeToolRegistry'),
      ptc: prototypes('@deepseek-ai/dsh-tool-registry-ptc', 'PtcToolRegistry'),
    };
  }
  function directInstance(instance: object | undefined, audited: Set<object>): boolean {
    if (!instance || types.isProxy(instance)) return false;
    const proto = Object.getPrototypeOf(instance);
    return audited.has(proto) && !Reflect.ownKeys(instance).some(key => key in proto);
  }
  function assertTransport(provider: string, role: 'parent' | 'reviewer'): void {
    // This id identifies a role restriction, never the implementation or its owner.
    if (provider === 'openai-codex') {
      if (role === 'parent') throw new PreparationRefused('Reviewed routing: the Codex subscription is not a verified parent transport. Select a native API parent.');
      // In 3.2.36 the subscription plugin keeps the registered wrapper in a closure.
      // alpha.4's registration lacks an owner. No version, label or prototype comparison
      // can positively link the installed subscription module to this live registration.
      throw new PreparationRefused('Reviewed routing: the Codex subscription is not a verified reviewer. Its live adapter registration has no owner attestation on this host.');
    }
    if (/acp|antigravity/i.test(provider)) throw new PreparationRefused(`Reviewed routing: the ${role} adapter is not a verified native API transport.`);
    // @internal alpha.4. Never probe an adapter, its settings or credentials to infer its transport.
    const llm = ctx.llm as unknown as { registration?(id: string): { adapter?: object } };
    if (!directInstance(llm.registration?.(provider)?.adapter, load().api))
      throw new PreparationRefused(`Reviewed routing unsupported: the ${role} adapter is not a verified alpha.4 host-only API transport (agent-native/ACP paths are not covered).`);
  }
  function mounted(pkg: string, accept: (config: Record<string,unknown>) => boolean,
    caller?: {agent: Agent; tool: ToolDefinition}): boolean {
    for (const req of sources) try {
      if (req(`${pkg}/package.json`).version !== '0.2.3-alpha.4') continue;
      const hostReq = createRequire(req.resolve('@deepseek-ai/dsh-tools'));
      const {scopeOf, scopeChainOf} = hostReq('@deepseek-ai/dsh-scope');
      // Scope tags and parent links belong to this copy of the host modules.
      if (Object.getPrototypeOf(ctx.tools) !== hostReq('@deepseek-ai/dsh-tools').ToolsService.prototype) continue;
      if (caller && scopeOf(caller.agent.ctx) !== caller.agent) continue;
      const runtime = ctx.registry.get(req(pkg));
      for (const fiber of runtime?.fibers ?? []) {
        if (fiber.state !== 2 || !fiber.effectiveConfig || !accept(fiber.effectiveConfig as Record<string,unknown>)) continue;
        const scope = scopeOf(fiber.ctx);
        if (!caller) {
          if (scope === undefined && fiber.ctx.subagents.getProvider('spawn') === ctx.subagents.getProvider('spawn')) return true;
          continue;
        }
        if (scope !== undefined && !scopeChainOf(caller.agent).includes(scope)) continue;
        const layers = toolLayers(ctx);
        if (!layers || toolLayers(fiber.ctx) !== layers) continue;
        const own = scope === undefined ? layers.global : layers.peek(scope);
        if (own?.tools.get('subagent') === caller.tool &&
            fiber.ctx.subagents.getProvider('spawn') === ctx.subagents.getProvider('spawn')) return true;
      }
    } catch { /* Missing evidence or a different host module graph cannot attest this registration. */ }
    return false;
  }
  function auditedRoot(agent: Agent): AuditedRoot | undefined {
    const tools = ctx.tools as unknown as { selectRoot?(scope: Agent): object };
    const root = tools.selectRoot?.(agent);
    if (root && directInstance(root, load().native)) return { kind: 'native', root };
    if (directInstance(root, load().ptc)) return { kind: 'ptc', root: root as VerifiedPtcRoot };
    return undefined;
  }
  function liveTool(agent: Agent, name: string): ToolDefinition | undefined {
    const selected = auditedRoot(agent);
    if (selected?.kind === 'ptc') return lookupPtcBinding(selected.root, name, agent);
    return ctx.tools.get(name, agent);
  }
  function assertNativeRegistry(agent: Agent) {
    if (auditedRoot(agent)?.kind !== 'native') throw new PreparationRefused('Reviewed routing requires an audited alpha.4 native tool registry.');
  }
  function assertManagedRegistry(agent: Agent) {
    if (!auditedRoot(agent)) throw new PreparationRefused('Managed routing requires an audited alpha.4 native or PTC tool registry.');
  }
  // alpha.4's Team plugin includes one AgentToolRegistry for its entire mounted
  // lifetime. Its unscoped entry identifies the implementation only. Admission
  // and execution both require the same definition in the owner's native root.
  function ownsTeamQuery(agent: Agent, definition: ToolDefinition): boolean {
    if (!isTeamBoardQuery(definition.name)) return false;
    if (auditedRoot(agent)?.kind !== 'native' || ctx.tools.get(definition.name, agent) !== definition) return false;
    const pkg = '@deepseek-ai/dsh-tool-agent-team';
    const host = alpha4ToolsModule(ctx);
    if (!host) return false;
    const { scopeOf, scopeChainOf } = host('@deepseek-ai/dsh-scope');
    const layers = toolLayers(ctx);
    if (!layers || Object.getPrototypeOf(agent.ctx.tools) !== Object.getPrototypeOf(ctx.tools) ||
        layers !== toolLayers(agent.ctx) || scopeOf(agent.ctx) !== agent) return false;
    const chain = scopeChainOf(agent);
    const visibleMounts = new Set<object>();
    const matches = new Set<object>();
    for (const req of sources) try {
      const manifest = req(pkg + '/package.json');
      if (manifest.name !== pkg || manifest.version !== '0.2.3-alpha.4') continue;
      const team = createRequire(req.resolve(pkg));
      const teamTools = createRequire(team.resolve('@deepseek-ai/dsh-tools'));
      if (teamTools('@deepseek-ai/dsh-tools/package.json').version !== '0.2.3-alpha.4') continue;
      const registryProto = teamTools('@deepseek-ai/dsh-tools/pipeline').AgentToolRegistry.prototype;
      const teamScopeOf = teamTools('@deepseek-ai/dsh-scope').scopeOf;
      const runtime = ctx.registry.get(req(pkg));
      for (const fiber of runtime?.fibers ?? []) {
        if (fiber.state !== 2 || fiber.uid === null || fiber.ctx.fiber !== fiber ||
            Object.getPrototypeOf(fiber.ctx.tools) !== Object.getPrototypeOf(ctx.tools) || toolLayers(fiber.ctx) !== layers) continue;
        const scope = scopeOf(fiber.ctx);
        const foreignScope = teamScopeOf(fiber.ctx);
        if (foreignScope !== undefined && foreignScope !== scope) continue;
        if (scope === undefined ? hasScopeTag(fiber.ctx) : !chain.includes(scope)) continue;
        visibleMounts.add(fiber);
        const effects = fiber.getEffects();
        if (!effects.some(effect => effect.label === 'tools.include()') ||
            !effects.some(effect => effect.label === 'tool-agent-team.' + definition.name)) continue;
        const layer = scope === undefined ? layers.global : layers.peek(scope);
        const candidates = [...layer?.includes.values() ?? []].filter(source => source.get(definition.name));
        const registry = candidates[0];
        if (candidates.length === 1 && registry && directInstance(registry, new Set([registryProto])) &&
            registry.get(definition.name) === definition && registry.get(definition.name, agent) === definition)
          matches.add(fiber);
      }
    } catch { /* Unknown registry/package layout has no authority. */ }
    return visibleMounts.size === 1 && matches.size === 1;
  }
  return { auditedRoot, ownsTeamQuery, assertNativeRegistry, assertManagedRegistry, assertParentTransport: provider => assertTransport(provider, 'parent'),
    assertReviewer: provider => assertTransport(provider, 'reviewer'), assertBackend(agent,native,team) {
    if (!mounted('@deepseek-ai/dsh-subagent-spawn-in-process',c=>c.providerName==='spawn') || !ctx.subagents.getProvider('spawn')?.prepareContinuable)
      throw new PreparationRefused('Reviewed routing requires the verified alpha.4 fresh spawn backend, not an arbitrary in-process provider.');
    if (team) return;
    if (!native || native !== liveTool(agent, 'subagent'))
      throw new PreparationRefused('Managed routing: the original subagent tool is no longer available to this Agent.');
    const fields = native.parameters.properties;
    if (!fields || typeof fields !== 'object' || !Object.hasOwn(fields,'provider') || !Object.hasOwn(fields,'model'))
      throw new PreparationRefused('Managed routing: this Agent’s subagent tool does not expose provider/model selection. Check the tool configuration in the active preset.');
    if (!mounted('@deepseek-ai/dsh-tool-subagent',
      c => (c.toolName ?? 'subagent') === 'subagent' && c.provider === 'spawn' && c.modelSelection === true, {agent,tool:native}))
      throw new PreparationRefused('Managed routing: cannot verify the subagent tool of this Agent. Its active preset must expose the native spawn tool with modelSelection enabled.');
  }, assertCaller(agent, provider) {
    assertTransport(provider, 'parent');
    assertNativeRegistry(agent);
  } };
}
