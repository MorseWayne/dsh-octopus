import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { isAbsolute, join } from 'node:path';
import { types } from 'node:util';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { LazyToolRegistry } from './lazy-tool-registry.ts';
import { CoordinatorRegistry } from './coordinator-preset.ts';
import type { ToolDefinition, ToolStep } from '@deepseek-ai/dsh-tools';

// The probes below use non-public host details. Accept the baseline 0.4.x release line
// (0.4.0-alpha.1 and newer 0.4.x builds) alongside runtime prototype identity verification.
export const VERIFIED_DSH = '0.4.0-alpha.1';

export function isCompatibleDshVersion(version: unknown): boolean {
  if (typeof version !== 'string') return false;
  const trimmed = version.trim();
  if (trimmed === VERIFIED_DSH) return true;
  const match = /^0\.4\.(\d+)(?:-(alpha|beta|rc)\.(\d+))?$/.exec(trimmed);
  if (!match) return false;
  const patch = Number(match[1]);
  const stage = match[2];
  const prerelease = match[3] === undefined ? undefined : Number(match[3]);
  if (patch > 0) return true;
  if (stage === undefined) return true;
  if (stage === 'beta' || stage === 'rc') return true;
  return prerelease !== undefined && prerelease >= 1;
}

export interface VerifiedPtcRoot {
  bindings(scope?: Agent, toolStep?: ToolStep): readonly ToolDefinition[];
}
export type AuditedRoot = { kind: 'native'; root: object } | { kind: 'ptc'; root: VerifiedPtcRoot };

export interface HostToolCoverage {
  auditedRoot?(agent: Agent): AuditedRoot | undefined;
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
 * A linked plugin may use a different module graph. */
export function verifiedToolsModule(ctx: Context) {
  for (const source of hostPackageSources(ctx)) try {
    const host = createRequire(source.resolve('@deepseek-ai/dsh-tools'));
    if (isCompatibleDshVersion(host('@deepseek-ai/dsh-tools/package.json').version) &&
        host('@deepseek-ai/dsh-tools').ToolsService.prototype === Object.getPrototypeOf(ctx.tools)) return host;
  } catch { /* optional install anchor */ }
  return undefined;
}

// RC.2 tags scoped contexts with a module-private Symbol('dsh.scope').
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
type Layer = { tools: RegistryLookup };
type ToolLayers = {global: Layer; peek(scope: object): Layer | undefined};

// RC.2 registers native tools directly in the fiber's scope. A root lookup
// by name alone can instead return an inherited or included tool.
function toolLayers(context: Context): ToolLayers | undefined {
  return (context.tools as unknown as {layers?: ToolLayers}).layers;
}

/** RC.2 tool-skill registers one direct entry in the mount's own layer.
 * A same-name shadow, including one already present at step capture, is not it.
 * Only a verified mount can return a set, even when it excludes no names. */
export function nativeSkillExcludedNames(ctx: Context, agent: Agent, definition: ToolDefinition): ReadonlySet<string> | undefined {
  if (definition.name !== 'skill' || !ctx.registry?.get) return undefined;
  const host = verifiedToolsModule(ctx);
  if (!host) return undefined;
  const { scopeOf, scopeChainOf } = host('@deepseek-ai/dsh-scope');
  const layers = toolLayers(ctx);
  if (!layers || scopeOf(agent.ctx) !== agent) return undefined;
  const pkg = '@deepseek-ai/dsh-tool-skill';
  for (const req of hostPackageSources(ctx)) try {
    if (!isCompatibleDshVersion(req(pkg + '/package.json').version)) continue;
    const tool = createRequire(req.resolve(pkg));
    const registry = createRequire(tool.resolve('@deepseek-ai/dsh-skill'));
    if (!isCompatibleDshVersion(registry('@deepseek-ai/dsh-skill/package.json').version) ||
        Object.getPrototypeOf(ctx.get('skills')) !== registry('@deepseek-ai/dsh-skill').SkillRegistry.prototype ||
        registry('@deepseek-ai/dsh-scope').scopeOf(agent.ctx) !== agent) continue;
    for (const fiber of ctx.registry.get(req(pkg))?.fibers ?? []) {
      if (fiber.state !== 2 || fiber.ctx.fiber !== fiber || !fiber.getEffects().some(e => e.label === 'tools.register()')) continue;
      const scope = scopeOf(fiber.ctx);
      if (scope === undefined ? hasScopeTag(fiber.ctx) : !scopeChainOf(agent).includes(scope)) continue;
      const layer = scope === undefined ? layers.global : layers.peek(scope);
      if (layer?.tools.get('skill') !== definition) continue;
      if (['tools', 'skills', 'workingDirectory'].every(key =>
        serviceIdentity(ctx.get(key)) === serviceIdentity(fiber.ctx.get(key)) &&
        serviceIdentity(ctx.get(key)) === serviceIdentity(agent.ctx.get(key)))) {
        return new Set((fiber.effectiveConfig as { excludedSkills?: string[] }).excludedSkills);
      }
    }
  } catch { /* Unverified mounts confer no authority. */ }
  return undefined;
}

export function ownsNativeSkill(ctx: Context, agent: Agent, definition: ToolDefinition, name: string) {
  const excluded = nativeSkillExcludedNames(ctx, agent, definition);
  return excluded !== undefined && !excluded.has(name);
}

export function hostToolCoverage(ctx: Context): HostToolCoverage {
  const sources = hostPackageSources(ctx);
  function prototypes(pkg: string, key: string): Set<object> {
    const result = new Set<object>();
    for (const req of sources) try {
      if (!isCompatibleDshVersion(req(`${pkg}/package.json`).version)) continue;
      const proto = req(pkg)[key]?.prototype;
      if (proto) result.add(proto);
    } catch { /* optional host package, incompatible version, or distinct module graph */ }
    return result;
  }
  let known: { native: Set<object>; ptc: Set<object> } | undefined;
  function load() {
    return known ??= {
      native: prototypes('@deepseek-ai/dsh-tool-registry-native', 'NativeToolRegistry'),
      ptc: prototypes('@deepseek-ai/dsh-tool-registry-ptc', 'PtcToolRegistry'),
    };
  }
  function directInstance(instance: object | undefined, audited: Set<object>): boolean {
    if (!instance || types.isProxy(instance)) return false;
    const proto = Object.getPrototypeOf(instance);
    return audited.has(proto) && !Reflect.ownKeys(instance).some(key => key in proto);
  }
  function auditedRoot(agent: Agent): AuditedRoot | undefined {
    const tools = ctx.tools as unknown as { selectRoot?(scope: Agent): object };
    const root = tools.selectRoot?.(agent);
    if (root && (directInstance(root, load().native) || directInstance(root, new Set([CoordinatorRegistry.prototype])))) return { kind: 'native', root };
    if (root instanceof LazyToolRegistry && !types.isProxy(root)) return { kind: 'native', root };
    if (directInstance(root, load().ptc)) return { kind: 'ptc', root: root as VerifiedPtcRoot };
    return undefined;
  }
  return {auditedRoot};
}
