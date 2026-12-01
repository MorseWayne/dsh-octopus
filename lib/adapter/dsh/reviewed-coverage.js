import { createRequire } from 'node:module';
import { isAbsolute, join } from 'node:path';
import { types } from 'node:util';
export function hostPackageSources(ctx) {
    const sources = [createRequire(import.meta.url)];
    const profile = ctx.get?.('profileContext');
    if (profile?.installAnchor && isAbsolute(profile.installAnchor))
        sources.push(createRequire(profile.installAnchor));
    if (process.env.DSH_INSTALL_DIR)
        sources.push(createRequire(join(process.env.DSH_INSTALL_DIR, 'package.json')));
    return sources;
}
export function alpha3Coverage(ctx) {
    const sources = hostPackageSources(ctx);
    function prototypes(pkg, key) {
        const result = new Set();
        for (const req of sources)
            try {
                if (req(`${pkg}/package.json`).version !== '0.2.3-alpha.3')
                    continue;
                const proto = req(pkg)[key]?.prototype;
                if (proto)
                    result.add(proto);
            }
            catch { /* optional host package, incompatible version, or distinct module graph */ }
        return result;
    }
    let known;
    function load() {
        return known ??= {
            api: new Set([...prototypes('@deepseek-ai/dsh-llm-pi-ai', 'PiAiAdapter'), ...prototypes('@deepseek-ai/dsh-llm-deepseek', 'DeepSeekAdapter')]),
            native: prototypes('@deepseek-ai/dsh-tool-registry-native', 'NativeToolRegistry'),
        };
    }
    function directInstance(instance, audited) {
        if (!instance || types.isProxy(instance))
            return false;
        const proto = Object.getPrototypeOf(instance);
        return audited.has(proto) && !Reflect.ownKeys(instance).some(key => key in proto);
    }
    function assertTransport(provider, role) {
        // This id identifies a role restriction, never the implementation or its owner.
        if (provider === 'openai-codex') {
            if (role === 'parent')
                throw new Error('Reviewed routing: the Codex subscription is not a verified parent transport. Select a native API parent.');
            // In 3.2.36 the subscription plugin keeps the registered wrapper in a closure.
            // alpha.3's registration lacks an owner. No version, label or prototype comparison
            // can positively link the installed subscription module to this live registration.
            throw new Error('Reviewed routing: the Codex subscription is not a verified reviewer. Its live adapter registration has no owner attestation on this host.');
        }
        if (/acp|antigravity/i.test(provider))
            throw new Error(`Reviewed routing: the ${role} adapter is not a verified native API transport.`);
        // @internal alpha.3. Never probe an adapter, its settings or credentials to infer its transport.
        const llm = ctx.llm;
        if (!directInstance(llm.registration?.(provider)?.adapter, load().api))
            throw new Error(`Reviewed routing unsupported: the ${role} adapter is not a verified alpha.3 host-only API transport (agent-native/ACP paths are not covered).`);
    }
    function mounted(pkg, accept) {
        for (const req of sources)
            try {
                if (req(`${pkg}/package.json`).version !== '0.2.3-alpha.3')
                    continue;
                const hostReq = createRequire(req.resolve('@deepseek-ai/dsh-tools'));
                const { scopeOf } = hostReq('@deepseek-ai/dsh-scope');
                const rt = ctx.registry.get(req(pkg));
                if (rt && [...rt.fibers].some(f => f.state === 2 && scopeOf(f.ctx) === undefined && f.effectiveConfig && accept(f.effectiveConfig)))
                    return true;
            }
            catch { /* different package generation or scoped/unknown provider */ }
        return false;
    }
    function assertNativeRegistry(agent) {
        const tools = ctx.tools;
        if (!directInstance(tools.selectRoot?.(agent), load().native))
            throw new Error('Managed routing requires an audited alpha.3 native tool registry.');
    }
    return { assertNativeRegistry, assertParentTransport: provider => assertTransport(provider, 'parent'),
        assertReviewer: provider => assertTransport(provider, 'reviewer'), assertBackend(agent, native, team) {
            if (!mounted('@deepseek-ai/dsh-subagent-spawn-in-process', c => c.providerName === 'spawn') || !ctx.subagents.getProvider('spawn')?.prepareContinuable)
                throw new Error('Reviewed routing requires the verified alpha.3 fresh spawn backend, not an arbitrary in-process provider.');
            if (!team && (!native || native !== ctx.tools.get('subagent') || native !== ctx.tools.get('subagent', agent)
                || !mounted('@deepseek-ai/dsh-tool-subagent', c => (c.toolName ?? 'subagent') === 'subagent' && c.provider === 'spawn' && c.modelSelection === true)))
                throw new Error('Reviewed routing requires an admitted, unshadowed global alpha.3 model-selecting native spawn tool.');
        }, assertCaller(agent, provider) {
            assertTransport(provider, 'parent');
            assertNativeRegistry(agent);
        } };
}
//# sourceMappingURL=reviewed-coverage.js.map