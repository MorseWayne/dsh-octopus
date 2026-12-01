import { createRequire } from 'node:module';
import { join } from 'node:path';
import { types } from 'node:util';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { ToolDefinition } from '@deepseek-ai/dsh-tools';

/** rc.5 has no transport/executor attestation API. Isolate two read-only implementation probes;
 * exact class identity (never an adapter label) and released package versions are mandatory.
 * Unrecognized implementations stay closed, not implicitly treated as OpenAI-compatible/trusted. */
export interface ReviewedCoverage {
  assertParentTransport(provider: string): void;
  assertNativeExecutor(agent: Agent): void;
  assertCaller(agent: Agent, provider: string): void;
  assertReviewer(provider: string): void;
  assertBackend(agent: Agent, native: ToolDefinition|undefined, team: boolean): void;
}
export function rc5Coverage(ctx: Context): ReviewedCoverage {
  const local = createRequire(import.meta.url);
  const sources = [local, ...(process.env.DSH_INSTALL_DIR ? [createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json'))] : [])];
  function prototypes(pkg: string, key: string): Set<object> {
    const result = new Set<object>();
    for (const req of sources) try {
      if (req(`${pkg}/package.json`).version !== '0.2.2-rc.5') continue;
      const proto = req(pkg)[key]?.prototype;
      if (proto) result.add(proto);
    } catch { /* optional host package, incompatible version, or distinct module graph */ }
    return result;
  }
  let known: { api: Set<object>; native: Set<object> } | undefined;
  function load() {
    return known ??= {
      api: new Set([...prototypes('@deepseek-ai/dsh-llm-pi-ai','PiAiAdapter'), ...prototypes('@deepseek-ai/dsh-llm-deepseek','DeepSeekAdapter')]),
      native: prototypes('@deepseek-ai/dsh-tool-executor-native', 'NativeToolExecutor'),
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
      if (role === 'parent') throw new Error('Reviewed routing: the Codex subscription is not a verified parent transport. Select a native API parent.');
      // In 3.2.36 the subscription plugin keeps the registered wrapper in a closure.
      // rc.5's registration lacks an owner. No version, label or prototype comparison
      // can positively link the installed subscription module to this live registration.
      throw new Error('Reviewed routing: the Codex subscription is not a verified reviewer. Its live adapter registration has no owner attestation on this host.');
    }
    // @internal rc.5. Never probe an adapter, its settings or credentials to infer its transport.
    const llm = ctx.llm as unknown as { registration?(id: string): { adapter?: object } };
    if (!directInstance(llm.registration?.(provider)?.adapter, load().api))
      throw new Error(`Reviewed routing unsupported: the ${role} adapter is not a verified rc.5 host-only API transport (agent-native/ACP paths are not covered).`);
  }
  function mounted(pkg:string, accept:(config:Record<string,unknown>)=>boolean):boolean {
    for (const req of sources) try {
      if (req(`${pkg}/package.json`).version !== '0.2.2-rc.5') continue;
      const hostReq=createRequire(req.resolve('@deepseek-ai/dsh-tools'));
      const {scopeOf}=hostReq('@deepseek-ai/dsh-scope');
      const rt=ctx.registry.get(req(pkg));
      if (rt && [...rt.fibers].some(f=>f.state===2 && scopeOf(f.ctx)===undefined && f.effectiveConfig && accept(f.effectiveConfig as Record<string,unknown>))) return true;
    } catch { /* different package generation or scoped/unknown provider */ }
    return false;
  }
  function assertNativeExecutor(agent: Agent) {
    const tools = ctx.tools as unknown as { selectExecutor?(scope: Agent): object };
    if (!directInstance(tools.selectExecutor?.(agent), load().native)) throw new Error('Managed routing requires an audited rc.5 native tool executor.');
  }
  return { assertNativeExecutor, assertParentTransport: provider => assertTransport(provider, 'parent'),
    assertReviewer: provider => assertTransport(provider, 'reviewer'), assertBackend(agent,native,team) {
    if (!mounted('@deepseek-ai/dsh-subagent-spawn-in-process',c=>c.providerName==='spawn') || !ctx.subagents.getProvider('spawn')?.prepareContinuable)
      throw new Error('Reviewed routing requires the verified rc.5 fresh spawn backend, not an arbitrary in-process provider.');
    if (!team && (!native || native!==ctx.tools.get('subagent') || native!==ctx.tools.get('subagent',agent)
        || !mounted('@deepseek-ai/dsh-tool-subagent',c=>(c.toolName??'subagent')==='subagent' && c.provider==='spawn' && c.modelSelection===true)))
      throw new Error('Reviewed routing requires an admitted, unshadowed global rc.5 model-selecting native spawn tool.');
  }, assertCaller(agent, provider) {
    assertTransport(provider, 'parent');
    assertNativeExecutor(agent);
  } };
}
