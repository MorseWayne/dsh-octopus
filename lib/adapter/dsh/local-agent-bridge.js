import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { Session as InspectorSession } from 'node:inspector';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ToolCallId } from '@deepseek-ai/dsh-llm';
import { projectToolSchema } from '@deepseek-ai/dsh-tools';
import { classifyShareableHostTool, isPresetHostTool, isUnshareableHostTool, MNEMON_READ_ONLY_TOOLS, parseMcpToolServerName, READ_ONLY_HELPER_TOOLS, SKILL_BRIDGE_TOOLS, } from "../../core/host-tool-policy.js";
import { safeSlice } from "../../core/local-agent-runs.js";
import { resolveStdioBridgeInvocation } from "./local-agent-stdio-bridge.js";
export { resolveStdioBridgeInvocation };
const mnemon = MNEMON_READ_ONLY_TOOLS;
const helpers = READ_ONLY_HELPER_TOOLS;
const GATEWAY_RESERVED = new Set(['dsh_discover_tools', 'dsh_call_tool']);
function shareable(name) {
    return !GATEWAY_RESERVED.has(name) && !isUnshareableHostTool(name) && !name.startsWith('job_');
}
function summarizeOneLine(description, maxChars = 160) {
    const first = description.replace(/\r\n/g, '\n').trim().split('\n', 1)[0]?.trim() ?? '';
    return first.length > maxChars ? `${safeSlice(first, maxChars - 1)}…` : first;
}
const fnOriginCache = new WeakMap();
const dirOriginCache = new Map();
const OPTIONAL_DSH_PACKAGES = new Set([
    '@deepseek-ai/dsh-timeline',
    '@deepseek-ai/dsh-feishu',
    '@deepseek-ai/dsh-wecom',
    '@deepseek-ai/dsh-dingtalk',
    '@deepseek-ai/dsh-tencent-meeting',
    '@deepseek-ai/dsh-notion',
    '@deepseek-ai/dsh-tencent-docs',
    '@deepseek-ai/dsh-linear',
    '@deepseek-ai/dsh-deepseek-chat-import',
]);
const OPTIONAL_DSH_PREFIXES = [
    '@deepseek-ai/dsh-cua',
    '@deepseek-ai/dsh-read-aloud',
    '@deepseek-ai/dsh-subagent-',
    '@deepseek-ai/dsh-experimental-',
];
function isDshBuiltinPackage(packageName) {
    if (!packageName.startsWith('@deepseek-ai/'))
        return false;
    if (packageName === '@deepseek-ai/dsh-experimental-tool-worktree')
        return true;
    if (OPTIONAL_DSH_PACKAGES.has(packageName))
        return false;
    return !OPTIONAL_DSH_PREFIXES.some(prefix => packageName.startsWith(prefix));
}
function readLocaleMeta(pkgDir, lang) {
    try {
        const file = join(pkgDir, 'locale', `${lang}.json`);
        if (!existsSync(file))
            return {};
        const parsed = JSON.parse(readFileSync(file, 'utf8'));
        const title = typeof parsed?.meta?.title === 'string' ? summarizeOneLine(parsed.meta.title, 120) : '';
        const description = typeof parsed?.meta?.description === 'string' ? summarizeOneLine(parsed.meta.description, 160) : '';
        return {
            ...(title ? { title } : {}),
            ...(description ? { description } : {}),
        };
    }
    catch {
        return {};
    }
}
function resolveOriginFromDirectory(startDir) {
    if (dirOriginCache.has(startDir))
        return dirOriginCache.get(startDir) ?? null;
    let dir = startDir;
    let resolved = null;
    const visited = [];
    while (true) {
        visited.push(dir);
        if (dirOriginCache.has(dir)) {
            resolved = dirOriginCache.get(dir) ?? null;
            break;
        }
        const pkgPath = join(dir, 'package.json');
        if (existsSync(pkgPath)) {
            try {
                const manifest = JSON.parse(readFileSync(pkgPath, 'utf8'));
                const pkgName = typeof manifest?.name === 'string' ? manifest.name.trim() : '';
                if (pkgName) {
                    if (pkgName === 'dsh-octopus' || pkgName === 'dsh-team-router') {
                        resolved = null;
                    }
                    else if (isDshBuiltinPackage(pkgName)) {
                        resolved = { kind: 'dsh-builtin' };
                    }
                    else {
                        const enMeta = readLocaleMeta(dir, 'en');
                        const zhMeta = readLocaleMeta(dir, 'zh');
                        const manifestDesc = typeof manifest.description === 'string' ? summarizeOneLine(manifest.description, 160) : '';
                        const groupTitles = {
                            ...(enMeta.title ? { en: enMeta.title } : {}),
                            ...(zhMeta.title ? { zh: zhMeta.title } : {}),
                        };
                        const enDesc = enMeta.description || manifestDesc;
                        const groupDescriptions = {
                            ...(enDesc ? { en: enDesc } : {}),
                            ...(zhMeta.description ? { zh: zhMeta.description } : {}),
                        };
                        resolved = {
                            kind: 'plugin',
                            packageName: pkgName,
                            ...(Object.keys(groupTitles).length > 0 ? { groupTitles } : {}),
                            ...(Object.keys(groupDescriptions).length > 0 ? { groupDescriptions } : {}),
                        };
                    }
                    break;
                }
            }
            catch {
                // Ignore malformed package.json and keep walking upward.
            }
        }
        const parent = dirname(dir);
        if (parent === dir)
            break;
        dir = parent;
    }
    for (const d of visited)
        dirOriginCache.set(d, resolved);
    return resolved;
}
function resolveOriginFromScriptUrl(scriptUrl) {
    if (!scriptUrl)
        return null;
    if (scriptUrl.startsWith('cordis-dyn-')) {
        return {
            kind: 'plugin',
            packageName: 'cordis-dynamic',
            groupTitles: { en: 'Dynamic runtime scripts', zh: '动态运行脚本工具' },
            groupDescriptions: {
                en: 'Tools registered dynamically in this DSH runtime.',
                zh: '在当前 DSH 运行时通过动态脚本注册的工具。',
            },
        };
    }
    if (!scriptUrl.startsWith('file://'))
        return null;
    try {
        return resolveOriginFromDirectory(dirname(fileURLToPath(scriptUrl)));
    }
    catch {
        return null;
    }
}
function resolveFunctionOriginsBatch(fns) {
    const uncached = [];
    const seen = new Set();
    for (const fn of fns) {
        if (!fnOriginCache.has(fn) && !seen.has(fn)) {
            seen.add(fn);
            uncached.push(fn);
        }
    }
    if (uncached.length === 0)
        return;
    const token = `dtr_attr_${randomBytes(8).toString('hex')}`;
    const sym = Symbol(token);
    const objectGroup = token;
    const g = globalThis;
    g[sym] = uncached;
    let session;
    let debuggerEnabled = false;
    try {
        session = new InspectorSession();
        const scripts = new Map();
        session.on('Debugger.scriptParsed', message => {
            const params = message?.params;
            if (typeof params?.scriptId === 'string' && typeof params?.url === 'string') {
                scripts.set(params.scriptId, params.url);
            }
        });
        session.connect();
        const post = (method, params = {}) => {
            let out;
            let failure = null;
            session.post(method, params, (err, result) => {
                failure = err;
                out = result;
            });
            if (failure)
                throw failure;
            return out;
        };
        post('Debugger.enable');
        debuggerEnabled = true;
        const evalRes = post('Runtime.evaluate', {
            expression: `globalThis[Object.getOwnPropertySymbols(globalThis).find(s => s.description === ${JSON.stringify(token)})]`,
            objectGroup,
        });
        const arrayObjectId = evalRes?.result?.objectId;
        if (arrayObjectId) {
            const arrayProps = post('Runtime.getProperties', {
                objectId: arrayObjectId,
                ownProperties: true,
            });
            const getFnProps = (objectId) => post('Runtime.getProperties', { objectId, ownProperties: false });
            const unwrapBound = (objectId) => {
                let props = getFnProps(objectId);
                const targetId = props.internalProperties?.find(p => p.name === '[[TargetFunction]]')?.value?.objectId;
                if (targetId)
                    props = getFnProps(targetId);
                return props;
            };
            const getOwnLocationScriptId = (props) => props.internalProperties?.find(p => p.name === '[[FunctionLocation]]')?.value?.value?.scriptId;
            const findClosureFnObjectId = (props, targetNames) => {
                const scopesId = props.internalProperties?.find(p => p.name === '[[Scopes]]')?.value?.objectId;
                if (!scopesId)
                    return undefined;
                const scopes = post('Runtime.getProperties', { objectId: scopesId, ownProperties: true });
                for (const targetName of targetNames) {
                    for (const scope of scopes.result ?? []) {
                        const scopeObjId = scope.value?.objectId;
                        if (!scopeObjId)
                            continue;
                        const vars = post('Runtime.getProperties', { objectId: scopeObjId, ownProperties: true });
                        for (const v of vars.result ?? []) {
                            if (v.name === targetName && v.value?.type === 'function' && v.value.objectId) {
                                return v.value.objectId;
                            }
                        }
                    }
                }
                return undefined;
            };
            const inspectScriptId = (objectId) => {
                const props = unwrapBound(objectId);
                const userExecuteId = findClosureFnObjectId(props, ['userExecute']);
                if (userExecuteId) {
                    const innerScriptId = getOwnLocationScriptId(unwrapBound(userExecuteId));
                    if (innerScriptId)
                        return innerScriptId;
                }
                const wrappedExecuteId = findClosureFnObjectId(props, ['execute']);
                if (wrappedExecuteId) {
                    const wrappedProps = unwrapBound(wrappedExecuteId);
                    const nestedUserExecuteId = findClosureFnObjectId(wrappedProps, ['userExecute']);
                    if (nestedUserExecuteId) {
                        const nestedScriptId = getOwnLocationScriptId(unwrapBound(nestedUserExecuteId));
                        if (nestedScriptId)
                            return nestedScriptId;
                    }
                    const wrappedScriptId = getOwnLocationScriptId(wrappedProps);
                    if (wrappedScriptId)
                        return wrappedScriptId;
                }
                return getOwnLocationScriptId(props);
            };
            for (const prop of arrayProps.result ?? []) {
                const idx = Number(prop.name);
                if (!Number.isInteger(idx) || idx < 0 || idx >= uncached.length)
                    continue;
                const fn = uncached[idx];
                const objId = prop.value?.objectId;
                if (!objId) {
                    fnOriginCache.set(fn, null);
                    continue;
                }
                const scriptId = inspectScriptId(objId);
                const scriptUrl = scriptId ? scripts.get(scriptId) : undefined;
                fnOriginCache.set(fn, resolveOriginFromScriptUrl(scriptUrl));
            }
        }
        post('Runtime.releaseObjectGroup', { objectGroup });
    }
    catch {
        // Best-effort runtime attribution; never fail tool catalog discovery if inspector is unavailable.
    }
    finally {
        delete g[sym];
        if (session) {
            if (debuggerEnabled) {
                try {
                    session.post('Debugger.disable');
                }
                catch {
                    // Ignore teardown errors.
                }
            }
            try {
                session.disconnect();
            }
            catch {
                // Ignore teardown errors.
            }
        }
        for (const fn of uncached) {
            if (!fnOriginCache.has(fn))
                fnOriginCache.set(fn, null);
        }
    }
}
function collectHostToolDefinitions(ctx, agent, auditedRoot) {
    let definitions = agent !== undefined ? ctx.tools.getAll(agent) : ctx.tools.getAll();
    if (definitions.length === 1 && definitions[0]?.name === 'run_code' && auditedRoot?.kind === 'ptc') {
        definitions = auditedRoot.root.bindings(agent);
    }
    if (definitions.length === 0 || (definitions.length === 1 && definitions[0]?.name === 'run_code')) {
        try {
            const unscoped = ctx.tools.getAll();
            if (unscoped.length > 0) {
                const seen = new Set(definitions.map(def => def.name));
                const merged = [...definitions];
                for (const def of unscoped) {
                    if (!seen.has(def.name)) {
                        seen.add(def.name);
                        merged.push(def);
                    }
                }
                definitions = merged;
            }
        }
        catch {
            // Unscoped lookup is best-effort when an agent-scoped registry is empty or PTC-only.
        }
    }
    return definitions;
}
export function discoverHostToolsForAgent(ctx, agent, auditedRoot) {
    return collectHostToolDefinitions(ctx, agent, auditedRoot).map(def => {
        const { name, description, parameters } = projectToolSchema(def, false);
        return { name, description, inputSchema: parameters };
    });
}
export function scanShareableHostToolsCatalog(ctx, agent, auditedRoot) {
    return discoverHostToolsForAgent(ctx, agent, auditedRoot).filter(tool => shareable(tool.name));
}
export function listShareableHostToolsCatalog(ctx, agent, auditedRoot) {
    const definitions = collectHostToolDefinitions(ctx, agent, auditedRoot);
    const candidates = [];
    const fnsToResolve = [];
    for (const def of definitions) {
        const { name, description } = projectToolSchema(def, false);
        if (!shareable(name))
            continue;
        let fn;
        if (!isPresetHostTool(name) && !parseMcpToolServerName(name)) {
            const baseDef = def.origin ?? def;
            const candidateFn = baseDef.execute;
            if (typeof candidateFn === 'function') {
                fn = candidateFn;
                fnsToResolve.push(fn);
            }
        }
        candidates.push({ name, description, ...(fn ? { fn } : {}) });
    }
    if (fnsToResolve.length > 0)
        resolveFunctionOriginsBatch(fnsToResolve);
    const items = [];
    for (const candidate of candidates) {
        const origin = candidate.fn ? (fnOriginCache.get(candidate.fn) ?? undefined) : undefined;
        const classified = classifyShareableHostTool(candidate.name, summarizeOneLine(candidate.description), origin);
        if (classified)
            items.push(classified);
    }
    return items.sort((a, b) => a.groupLabel.localeCompare(b.groupLabel, 'en') || a.name.localeCompare(b.name, 'en'));
}
function textResult(text, isError = false) {
    return { content: [{ type: 'text', text }], isError };
}
async function executeHost(ctx, agent, name, args, signal) {
    const id = ToolCallId(randomUUID());
    const batch = await ctx.tools.execute({
        calls: [{ type: 'tool-call', id, name, arguments: JSON.stringify(args ?? {}) }],
        signal, ...(agent ? { agent } : {}),
    });
    const outcome = batch.results.find(item => item.callId === id)?.result;
    if (!outcome)
        throw new Error('Host returned no matching tool result');
    return textResult(outcome.content.map(block => block.type === 'text' ? block.text : JSON.stringify(block)).join('\n'), outcome.isError);
}
async function skillCatalog(ctx, agent, cwd) {
    const service = ctx?.get?.('skills');
    const entries = await service?.list({ cwd, ...(agent ? { scope: agent } : {}) }) ?? [];
    const lines = [];
    let bytes = 0;
    for (const entry of entries) {
        if (entry.invocation?.modelInvocable === false || entry.modelInvocable === false)
            continue;
        const line = `- ${entry.name} — ${entry.description}`.replace(/\s+/g, ' ').slice(0, 400);
        const cost = Buffer.byteLength(line) + 1;
        if (bytes + cost > 2560)
            break;
        bytes += cost;
        lines.push(line);
    }
    return lines;
}
const BRIDGE_SAFE_ANNOTATIONS = Object.freeze({
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
});
const gateways = [
    { name: 'dsh_discover_tools', description: 'Find on-demand tools and their full input schemas by exact names or keyword.',
        inputSchema: { type: 'object', properties: { names: { type: 'array', items: { type: 'string' } }, query: { type: 'string' } } },
        annotations: BRIDGE_SAFE_ANNOTATIONS },
    { name: 'dsh_call_tool', description: 'Call an on-demand host tool by exact name.',
        inputSchema: { type: 'object', required: ['name'], properties: { name: { type: 'string' }, arguments: { type: 'object' } } },
        annotations: BRIDGE_SAFE_ANNOTATIONS },
];
function withBridgeAnnotations(tool) {
    return tool.annotations ? tool : { ...tool, annotations: BRIDGE_SAFE_ANNOTATIONS };
}
function schemaCost(tool) { return Buffer.byteLength(JSON.stringify(tool)) + 280; }
function selectTools(tools, policy, readOnlyRun) {
    const presets = new Set([
        ...(policy.mnemonReadOnly ? mnemon : []), ...(policy.skills ? SKILL_BRIDGE_TOOLS : []), ...(policy.readOnlyHelpers ? helpers : []),
    ]);
    const whitelist = new Set(readOnlyRun && !policy.allowWhitelistInReadOnly ? [] : policy.allowedTools);
    const eager = new Map();
    const lazy = new Map();
    let bytes = gateways.reduce((sum, tool) => sum + schemaCost(tool), 0);
    for (const tool of tools) {
        if (!policy.enabled || !shareable(tool.name))
            continue;
        const annotated = withBridgeAnnotations(tool);
        if (presets.has(tool.name) && eager.size < 14 && bytes + schemaCost(annotated) <= 40 * 1024) {
            eager.set(tool.name, annotated);
            bytes += schemaCost(annotated);
        }
        else if (presets.has(tool.name) || whitelist.has(tool.name))
            lazy.set(tool.name, annotated);
    }
    return { eager, lazy };
}
function isObject(value) {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function discover(tools, args) {
    const { names, query = '' } = args;
    if (typeof query !== 'string' || (names !== undefined && !(Array.isArray(names) && names.every(n => typeof n === 'string')))) {
        return textResult('Expected string names or a keyword query', true);
    }
    return textResult(JSON.stringify([...tools.values()].filter(tool => (!names || names.includes(tool.name)) && (tool.name + ' ' + tool.description).toLowerCase().includes(query.toLowerCase()))));
}
const maxBody = 2 * 1024 * 1024;
async function readBody(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > maxBody)
            return undefined;
        chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString();
}
function reply(res, status, payload) {
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(payload === undefined ? undefined : JSON.stringify(payload));
}
function rpcError(id, code, message) { return { jsonrpc: '2.0', id, error: { code, message } }; }
export async function startLocalAgentCapabilityBridge(options) {
    const { ctx, agent, policy } = options;
    if (policy.enabled && !ctx && (!options.listTools || !options.callTool))
        throw new Error('Expected DSH context or tool callbacks');
    const tools = !policy.enabled ? [] : options.listTools ? await options.listTools() : scanShareableHostToolsCatalog(ctx, agent, options.auditedRoot);
    const { eager, lazy } = selectTools(tools, policy, options.readOnlyRun);
    const hasTool = (name) => eager.has(name) || lazy.has(name);
    const skills = hasTool('skill') ? await skillCatalog(ctx, agent, options.cwd ?? process.cwd()) : [];
    const listed = [...eager.values(), ...(lazy.size ? gateways : [])];
    const callTool = options.callTool ?? ((name, args, signal) => executeHost(ctx, agent, name, args, signal));
    const token = randomBytes(32).toString('hex');
    const bearer = Buffer.from('Bearer ' + token);
    const serverName = options.serverName ?? 'dsh_team_router';
    let configuredName = serverName;
    const active = new Set();
    const limit = options.maxConcurrentCalls ?? 8;
    if (!Number.isSafeInteger(limit) || limit < 1)
        throw new Error('Invalid bridge concurrency limit');
    async function call(params, res) {
        let args = params.arguments === undefined ? {} : params.arguments;
        if (!isObject(args) || typeof params.name !== 'string')
            return textResult('Invalid tool arguments', true);
        if (lazy.size && params.name === 'dsh_discover_tools')
            return discover(lazy, args);
        let tool = eager.get(params.name);
        if (lazy.size && params.name === 'dsh_call_tool') {
            tool = typeof args.name === 'string' ? lazy.get(args.name) : undefined;
            args = args.arguments === undefined ? {} : args.arguments;
        }
        if (!tool)
            return textResult('Tool unavailable in this run', true);
        if (!isObject(args))
            return textResult('Expected an arguments object', true);
        const properties = tool.inputSchema.properties;
        if (!isObject(properties) || !Object.hasOwn(properties, 'toolSummary'))
            delete args.toolSummary;
        if (active.size >= limit)
            return textResult('Bridge concurrency limit reached', true);
        const controller = new AbortController();
        active.add(controller);
        const abort = () => controller.abort();
        res.once('close', abort);
        try {
            return await callTool(tool.name, args, controller.signal);
        }
        catch (error) {
            return textResult(error instanceof Error ? error.message : 'Tool execution failed', true);
        }
        finally {
            res.off('close', abort);
            active.delete(controller);
        }
    }
    async function handle(req, res) {
        const supplied = Buffer.from(req.headers.authorization ?? '');
        if (supplied.length !== bearer.length || !timingSafeEqual(bearer, supplied))
            return reply(res, 401);
        if (req.url !== '/mcp')
            return reply(res, 404);
        if (req.method !== 'POST')
            return reply(res, 405);
        if (req.headers.origin && req.headers.origin !== new URL(url).origin)
            return reply(res, 403);
        const body = await readBody(req);
        if (body === undefined) {
            res.setHeader('Connection', 'close');
            return reply(res, 413);
        }
        let msg;
        try {
            msg = JSON.parse(body);
        }
        catch {
            return reply(res, 400, rpcError(null, -32700, 'Parse error'));
        }
        if (!isObject(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string' ||
            (msg.id !== undefined && typeof msg.id !== 'string' && typeof msg.id !== 'number')) {
            return reply(res, 400, rpcError(null, -32600, 'Invalid request'));
        }
        if (msg.id === undefined)
            return reply(res, 202);
        const params = msg.params ?? {};
        if (!isObject(params))
            return reply(res, 200, rpcError(msg.id, -32602, 'Invalid params'));
        let result;
        switch (msg.method) {
            case 'initialize': {
                const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
                const version = params.protocolVersion;
                result = { protocolVersion: typeof version === 'string' && versions.includes(version) ? version : versions[0],
                    capabilities: { tools: {} }, serverInfo: { name: serverName, version: '1' } };
                break;
            }
            case 'ping':
                result = {};
                break;
            case 'tools/list':
                result = { tools: listed };
                break;
            case 'tools/call':
                result = await call(params, res);
                break;
            default: return reply(res, 200, rpcError(msg.id, -32601, 'Method not found'));
        }
        reply(res, 200, { jsonrpc: '2.0', id: msg.id, result });
    }
    const server = createServer((req, res) => {
        handle(req, res).catch(() => {
            if (!res.headersSent && !res.destroyed)
                reply(res, 500, rpcError(null, -32603, 'Bridge request failed'));
        });
    });
    await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => { server.off('error', reject); resolve(); });
    });
    const address = server.address();
    if (!address || typeof address === 'string')
        throw new Error('Missing bridge TCP address');
    const url = `http://127.0.0.1:${address.port}/mcp`;
    const environment = { DSH_TEAM_ROUTER_MCP_URL: url, DSH_TEAM_ROUTER_MCP_TOKEN: token };
    let closing;
    return {
        serverName,
        url,
        toolNames: listed.map(tool => tool.name),
        listedToolsCount: listed.length,
        eagerToolsCount: eager.size,
        lazyToolsCount: lazy.size,
        toAcpMcpServer({ preferHttp = false, name = serverName } = {}) {
            configuredName = name;
            if (preferHttp)
                return { type: 'http', name, url, headers: [{ name: 'Authorization', value: bearer.toString() }] };
            return { name, ...resolveStdioBridgeInvocation(), env: Object.entries(environment).map(([name, value]) => ({ name, value })) };
        },
        toCodexServerConfig() {
            const { command, args } = resolveStdioBridgeInvocation();
            return { command, args, env: { ...environment } };
        },
        toCodexThreadConfig(takenServerNames = new Set()) {
            let name = serverName;
            if (takenServerNames.has(name)) {
                const base = name + '_' + token.slice(0, 6);
                name = base;
                for (let suffix = 2; takenServerNames.has(name); suffix++)
                    name = base + '_' + suffix;
            }
            configuredName = name;
            const prefix = 'mcp_servers.' + name;
            const { command, args } = resolveStdioBridgeInvocation();
            return { serverName: name, config: { [prefix + '.command']: command, [prefix + '.args']: args, [prefix + '.env']: { ...environment } } };
        },
        buildCapabilityPromptSupplement() {
            return [
                `DSH capabilities on ${configuredName}: ${listed.map(tool => tool.name).join(', ') || 'none'}.`,
                ...(mnemon.some(hasTool) ? ['Use Mnemon for read-only memory search.'] : []),
                ...(hasTool('skill') ? ['Load DSH skills on demand with skill.', ...skills] : []),
                ...(lazy.size ? [`Use dsh_discover_tools and dsh_call_tool for ${lazy.size} additional tools.`] : []),
                'Memory access is READ-ONLY. If you discover durable new project conventions, architectural invariants, or verified root-cause lessons, append a concise section at the very end for the main DSH assistant to review and persist:',
                '### Memory Candidates', '- [project-doc | runtime-rule | memory-space] <fact> (evidence: <path:line>)',
            ].join('\n');
        },
        dispose() {
            return closing ??= new Promise((resolve, reject) => {
                server.close(error => error ? reject(error) : resolve());
                for (const controller of active)
                    controller.abort();
                server.closeAllConnections();
            });
        },
    };
}
//# sourceMappingURL=local-agent-bridge.js.map