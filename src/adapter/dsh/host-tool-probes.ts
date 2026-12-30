import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute, join } from 'node:path';
import { symbols, type Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';
import type { SkillSummary } from '@deepseek-ai/dsh-skill';

// Private registry layout reviewed against this exact release only.
export const VERIFIED_DSH = '0.4.1-alpha.1';
export const isCompatibleDshVersion = (version: unknown) => version === VERIFIED_DSH;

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
 * A linked plugin may use a different module graph. */
export function verifiedToolsModule(ctx: Context) {
  for (const source of hostPackageSources(ctx)) try {
    const host = createRequire(source.resolve('@deepseek-ai/dsh-tools'));
    if (isCompatibleDshVersion(host('@deepseek-ai/dsh-tools/package.json').version) &&
        host('@deepseek-ai/dsh-tools').ToolsService.prototype === Object.getPrototypeOf(ctx.tools)) return host;
  } catch { /* optional install anchor */ }
  return undefined;
}

// DSH tags scoped contexts with a module-private Symbol('dsh.scope').
// A foreign tag cannot establish a scope; it can only disqualify a global mount.
function hasScopeTag(context: Context): boolean {
  for (let current: object | null = context; current; current = Object.getPrototypeOf(current)) {
    if (Object.getOwnPropertySymbols(current).some(key => key.description === 'dsh.scope')) return true;
  }
  return false;
}

// Cordis creates a fresh traced view on each get(). Only compare the underlying
// service identity here. All actual calls still use the scoped public view.
function serviceIdentity(service: object | undefined): unknown {
  return service && (Reflect.get(service, symbols.original) ?? service);
}

type RegistryLookup = { get(name: string, scope?: Agent): ToolDefinition | undefined };
type Layer = {
  tools: RegistryLookup;
  restrictions: { values(): Iterable<{ allow?: ReadonlySet<string>; deny?: ReadonlySet<string> }> };
  admits(name: string): boolean;
  candidate(name: string, scope: Agent): unknown;
};
type ToolLayers = {global: Layer; peek(scope: object): Layer | undefined};

// DSH registers native tools directly in the fiber's scope. A root lookup
// by name alone can instead return an inherited or included tool.
function toolLayers(context: Context): ToolLayers | undefined {
  return (context.tools as unknown as {layers?: ToolLayers}).layers;
}

/** DSH tool-skill registers one direct entry in the mount's own layer.
 * A same-name shadow, including one already present at step capture, is not it.
 * Only a verified mount can return a set, even when it excludes no names. */
export function nativeSkillMount(ctx: Context, agent: Agent, definition: ToolDefinition) {
  if (definition.name !== 'skill' || !ctx.registry?.get) return undefined;
  const host = verifiedToolsModule(ctx);
  if (!host) return undefined;
  const { scopeOf, scopeChainOf } = host('@deepseek-ai/dsh-scope');
  const layers = toolLayers(ctx);
  if (!layers || scopeOf(agent.ctx) !== agent) return undefined;
  const pkg = '@deepseek-ai/dsh-tool-skill';
  // FiberState is a const enum, unavailable in the Node type-stripping runtime.
  const active = 2;
  for (const req of hostPackageSources(ctx)) try {
    if (!isCompatibleDshVersion(req(pkg + '/package.json').version)) continue;
    const tool = createRequire(req.resolve(pkg));
    const registry = createRequire(tool.resolve('@deepseek-ai/dsh-skill'));
    if (!isCompatibleDshVersion(registry('@deepseek-ai/dsh-skill/package.json').version) ||
        Object.getPrototypeOf(ctx.get('skills')) !== registry('@deepseek-ai/dsh-skill').SkillRegistry.prototype ||
        registry('@deepseek-ai/dsh-scope').scopeOf(agent.ctx) !== agent) continue;
    for (const fiber of ctx.registry.get(req(pkg))?.fibers ?? []) {
      if (fiber.state !== active || fiber.ctx.fiber !== fiber || !fiber.getEffects().some(e => e.label === 'tools.register()')) continue;
      const scope = scopeOf(fiber.ctx);
      if (scope === undefined ? hasScopeTag(fiber.ctx) : !scopeChainOf(agent).includes(scope)) continue;
      const layer = scope === undefined ? layers.global : layers.peek(scope);
      if (layer?.tools.get('skill') !== definition) continue;
      if (['tools', 'skills', 'workingDirectory'].every(key =>
        serviceIdentity(ctx.get(key)) === serviceIdentity(fiber.ctx.get(key)) &&
        serviceIdentity(ctx.get(key)) === serviceIdentity(agent.ctx.get(key)))) {
        const names = (fiber.effectiveConfig as { excludedSkills?: string[] }).excludedSkills;
        if (!Array.isArray(names) || !names.every(n => typeof n === 'string')) return;
        const excluded = new Set(names);
        const { isModelInvocable } = registry('@deepseek-ai/dsh-skill') as typeof import('@deepseek-ai/dsh-skill');
        return { fiber, excluded, allows: (entry: SkillSummary) => !excluded.has(entry.name) && isModelInvocable(entry) };
      }
    }
  } catch { /* Unverified mounts confer no authority. */ }
  return undefined;
}

type HostTools = {
  selectRoot(scope?: object): object;
  selectBaseRoot(scope?: object): object;
};

// Cache only the module/prototype proof. Always resolve live layers and roots.
const verified = new WeakSet<object>();
function knownTools(ctx: Context): HostTools | undefined {
  const proto = Object.getPrototypeOf(ctx.tools);
  if (!verified.has(proto)) {
    if (!verifiedToolsModule(ctx)) return;
    verified.add(proto);
  }
  return ctx.tools as unknown as HostTools;
}

export function selectedRoot(ctx: Context, agent: Agent, requireUnshadowed = false) {
  try {
    const service = knownTools(ctx);
    if (!service || (requireUnshadowed && service.selectRoot() !== service.selectBaseRoot())) return;
    return service.selectRoot(agent);
  } catch { return undefined; }
}

export function childLayer(ctx: Context, agent: Agent) {
  return knownTools(ctx) && toolLayers(ctx)?.peek(agent);
}
