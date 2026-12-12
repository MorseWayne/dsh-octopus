import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { types } from 'node:util';
import type { Context, Fiber } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { ToolDefinition, ToolStep } from '@deepseek-ai/dsh-tools';
import { alpha4Coverage, alpha4ToolsModule, serviceIdentity } from './reviewed-coverage.ts';

type Name = 'mnemon_document_search' | 'mnemon_recall';
const limits = { mnemon_document_search: 4, mnemon_recall: 6 } as const;
type Binding = {
  definition: ToolDefinition;
  current(): boolean;
  query(query: string, signal: AbortSignal, execute: (args: Record<string, unknown>) => Promise<unknown>): Promise<string>;
};
type Layer = { tools: { keys(): Iterable<string>; get(name: string): ToolDefinition | undefined } };
type Layers = { global: Layer; peek(scope: object): Layer | undefined };
type Turn = { start: number; used: Set<Name> };

// Multiple delegates, ToolSteps and MCP connections can share the same host turn.
const turns = new WeakMap<Agent['session'], Turn>();
const seenSteps = new WeakMap<ToolStep, Turn>();
const unavailable = () => new Error('Project query unavailable.');

function installAnchor(ctx: Context) {
  return (ctx.get('profileContext') as { installAnchor?: string } | undefined)?.installAnchor;
}

// Only the profile's install anchor is trusted for this third-party plugin.
// Do not search the requested workspace or accept the first matching package name.
function mountedPackage(ctx: Context, anchor: string) {
  const req = createRequire(anchor);
  const pkg = 'dsh-mnemon';
  const manifest = req(pkg + '/package.json');
  if (manifest.name !== pkg || manifest.version !== '0.5.66' ||
      req.resolve(pkg) !== join(dirname(req.resolve(pkg + '/package.json')), 'lib', 'index.js')) return;
  return ctx.registry.get(req(pkg));
}

function hasScopeTag(ctx: Context) {
  for (let node: object | null = ctx; node; node = Object.getPrototypeOf(node)) {
    if (Object.getOwnPropertySymbols(node).some(key => key.description === 'dsh.scope')) return true;
  }
  return false;
}

// ProfileMnemonSettings.resolve reads fiber.config on every lookup in 0.5.66.
// Cross-check the host's effective values, including volatile refs. Read only
// the two relevant fields, never enumerate or serialize plugin configuration.
function projectScope(fiber: Fiber, name: Name, host: NodeJS.Require) {
  const raw = fiber.config;
  const effective = fiber.effectiveConfig;
  if (!raw || !effective) return;
  const { isVolatile }: typeof import('@deepseek-ai/cosmokit') = host('@deepseek-ai/cosmokit');
  const read = (key: string) => {
    const value = field(effective, key);
    return isVolatile(value) ? value.get() : value;
  };
  const storage = field(raw, 'storageScope');
  if ((storage !== 'workspace' && storage !== 'workspaces') || read('storageScope') !== storage) return;
  const key = name === 'mnemon_document_search' ? 'documentsScope' : 'memorySpacesScope';
  const declared = field(raw, key);
  const resolved = read(key);
  if ((declared !== undefined && declared !== 'storage') || (resolved !== undefined && resolved !== 'storage')) return;
  return { raw, effective, storage, declared, resolved };
}

function owner(ctx: Context, agent: Agent, definition: ToolDefinition, anchor: string, host: NodeJS.Require) {
  const { scopeOf, scopeChainOf } = host('@deepseek-ai/dsh-scope');
  if (scopeOf(agent.ctx) !== agent) return;
  const chain = scopeChainOf(agent);
  const layers = (ctx.tools as unknown as { layers: Layers }).layers;
  let match;
  for (const fiber of mountedPackage(ctx, anchor)?.fibers ?? []) {
    if (fiber.state !== 2 || fiber.uid === null || fiber.ctx.fiber !== fiber) continue;
    const scope = scopeOf(fiber.ctx);
    if (scope === undefined && hasScopeTag(fiber.ctx)) return;
    if (scope !== undefined && !chain.includes(scope)) continue;
    if (match) return;
    const layer = scope === undefined ? layers.global : layers.peek(scope);
    if (!layer || layer.tools.get(definition.name) !== definition) return;
    for (const key of ['tools', 'workingDirectory', 'agents']) {
      const service = serviceIdentity(ctx.get(key));
      if (!service || service !== serviceIdentity(agent.ctx.get(key)) || service !== serviceIdentity(fiber.ctx.get(key))) return;
    }
    const memory = serviceIdentity(ctx.get('mnemonMemory'));
    if (!memory || typeof memory !== 'object' || typeof Reflect.get(memory, 'installContributions') !== 'function' ||
        serviceIdentity(agent.ctx.get('mnemonMemory')) !== memory || serviceIdentity(fiber.ctx.get('mnemonMemory')) !== memory ||
        ![...fiber.provisions].some(p => p.name === 'mnemonMemory' && p.value === memory)) return;
    const effects = fiber.getEffects();
    const source = effects.filter(e => e.label === 'dsh-mnemon: Source tool lifecycle');
    const root = effects.filter(e => e.label === 'dsh-mnemon.lifecycle-root()');
    const registrations = effects.filter(e => e.label === 'tools.register()');
    // alpha.4 direct entries are unique within a layer. The source registers
    // mnemon_* contributions dynamically. An extra same-layer name (including
    // a fake filling a disabled contribution) breaks this one-to-one count.
    const names = [...layer.tools.keys()].filter(key => key.startsWith('mnemon_'));
    if (source.length !== 1 || root.length !== 1 || !registrations.length || registrations.length !== names.length ||
        !names.includes(definition.name)) return;
    match = { fiber, layer, memory, effects: [...source, ...root, ...registrations] };
  }
  return match;
}

/** The bridge owns approval, revocation events and execution through the original
 * native pipeline. Keep current() usable for its final delivery check after use. */
export function captureOpenCodeMnemon(ctx: Context, agent: Agent, step: ToolStep, cwd: string, name: Name): Binding | undefined {
  try {
    if (name !== 'mnemon_document_search' && name !== 'mnemon_recall') return;
    const anchor = installAnchor(ctx);
    const host = alpha4ToolsModule(ctx);
    if (!host || !anchor || !isAbsolute(anchor) || !isAbsolute(cwd) || resolve(cwd) !== cwd) return;
    const api: typeof import('@deepseek-ai/dsh-tools/pipeline') = host('@deepseek-ai/dsh-tools/pipeline');
    const coverage = alpha4Coverage(ctx);
    const root = coverage.auditedRoot?.(agent);
    const { session } = agent;
    const tools = serviceIdentity(ctx.tools);
    const agents = serviceIdentity(ctx.agents);
    const wd = ctx.get('workingDirectory');
    const definition = ctx.tools.get(name, agent);
    if (root?.kind !== 'native' || !wd || !definition || types.isProxy(definition) || types.isProxy(step)) return;
    const body = definition.execute;
    const render = definition.output.render;
    const start = ctx.agents.turnBoundaryOf(session).openTurnStartSeq;
    if (start === null || !Number.isSafeInteger(start)) return;
    const previous = turns.get(session);
    const turn = previous?.start === start ? previous : { start, used: new Set<Name>() };
    if (seenSteps.has(step) && seenSteps.get(step) !== turn) return;

    const bound = () => {
      const header = session.header;
      if (agent.session !== session || session.id !== agent.id || agents !== serviceIdentity(ctx.agents) ||
          ctx.agents.get(agent.id) !== agent || ctx.agents.turnBoundaryOf(session).openTurnStartSeq !== start ||
          header.origin === 'subagent' || header.parentSession || header.cwd !== cwd ||
          serviceIdentity(ctx.get('workingDirectory')) !== serviceIdentity(wd) || wd.get(session) !== cwd ||
          wd.environment(session)) return false;
      return installAnchor(ctx) === anchor && tools === serviceIdentity(ctx.tools) &&
        coverage.auditedRoot?.(agent)?.root === root.root && ctx.tools.get(name, agent) === definition &&
        definition.name === name && definition.execute === body && definition.output.render === render &&
        Object.getPrototypeOf(step) === api.ToolStep.prototype && !Object.hasOwn(step, 'declares') &&
        !Object.hasOwn(step, 'declarations') && step.agent === agent && step.declares(definition);
    };
    if (!bound()) return;
    const mount = owner(ctx, agent, definition, anchor, host);
    if (!mount) return;
    const scope = projectScope(mount.fiber, name, host);
    if (!scope) return;
    turns.set(session, turn);
    seenSteps.set(step, turn);
    let revoked = false;
    const current = () => {
      if (revoked) return false;
      try {
        const live = bound() && owner(ctx, agent, definition, anchor, host);
        if (live && live.fiber === mount.fiber && live.layer === mount.layer && live.memory === mount.memory &&
            live.effects.length === mount.effects.length && live.effects.every((e, i) => e === mount.effects[i])) {
          const now = projectScope(live.fiber, name, host);
          if (now && now.raw === scope.raw && now.effective === scope.effective && now.storage === scope.storage &&
              now.declared === scope.declared && now.resolved === scope.resolved) return true;
        }
      } catch { /* A failed lookup is final for this binding. */ }
      revoked = true;
      return false;
    };
    return {
      definition, current,
      async query(query, signal, execute) {
        try {
          if (!keyword(query) || signal.aborted || !current() || turn.used.has(name)) throw unavailable();
          turn.used.add(name);
          const limit = limits[name];
          const value = await execute(name === 'mnemon_document_search'
            ? { query, limit, includeArchived: false }
            : { query, limit, mode: 'keyword' });
          if (signal.aborted || !current()) throw unavailable();
          return project(value, name, query);
        } catch {
          // Never surface native errors, abort reasons, input or raw results.
          throw unavailable();
        }
      },
    };
  } catch { return undefined; }
}

// The boundary receives a native value, never rendered text, an arbitrary string
// or a serialized response. Inspect only own data fields, without running getters.
function record(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || types.isProxy(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function field(value: object, key: string) {
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  if (!descriptor) return undefined;
  if (!('value' in descriptor)) throw unavailable();
  return descriptor.value as unknown;
}

function identifier(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 256 && /^[\w][\w.:-]*$/.test(value);
}

function onlyKeys(row: object, allowed: string[]) {
  return Reflect.ownKeys(row).every(key => typeof key === 'string' && allowed.includes(key));
}

// The native policy has already ranked/projected the results. A title-only
// match or a segmented Chinese match need not repeat the query in content.
const documentKeys = ['id', 'title', 'description', 'status', 'relativePath', 'sourcePaths', 'score', 'content'];
const memoryKeys = ['id', 'content', 'category', 'importance', 'source', 'memoryBodyId', 'memoryBodyName',
  'memoryProviderId', 'memoryCapabilities'];
const personal = /(?:^|[^a-z0-9])(?:user|profile|hot|runtime|global|personal|private|preferences?)(?:$|[^a-z0-9])|userProfile|个人|私人|私有|偏好|热记忆|用户(?:画像|资料)/i;

function projectMemory(row: object) {
  // 0.5.66 recall reads the pinned Memory Spaces graph. 'user' describes
  // authorship, while the provider and body identify the local source.
  if (!onlyKeys(row, memoryKeys) || field(row, 'memoryProviderId') !== 'mnemon-native' ||
      field(row, 'source') !== 'user') return;
  const body = field(row, 'memoryBodyId');
  const label = field(row, 'memoryBodyName');
  const category = field(row, 'category');
  const capabilities = field(row, 'memoryCapabilities');
  if (!identifier(body) || typeof label !== 'string' || !label.trim() || label.length > 256 ||
      !identifier(category) || [body, label, category].some(v => personal.test(v)) || !record(capabilities)) return;
  // Capabilities cannot grant access. Explicit negative or conflicting
  // evidence must not be overridden by the provider id.
  if (['authorized', 'allowed', 'read', 'recall', 'canRead', 'canRecall'].some(key =>
        Object.hasOwn(capabilities, key) && field(capabilities, key) === false) ||
      ['remote', 'private', 'personal', 'denied', 'unavailable'].some(key => field(capabilities, key) === true)) return;
  return body;
}

function project(value: unknown, name: Name, query: string): string {
  if (!record(value) || field(value, 'query') !== query) throw unavailable();
  const rows = field(value, 'results');
  if (!Array.isArray(rows) || types.isProxy(rows) || rows.length > limits[name]) throw unavailable();
  const search = name === 'mnemon_document_search';
  if (search) {
    const total = field(value, 'total');
    if (!onlyKeys(value, ['query', 'includeArchived', 'total', 'results', 'hint', 'suggestions', 'metadata']) ||
        field(value, 'includeArchived') !== false || typeof total !== 'number' ||
        !Number.isSafeInteger(total) || total < rows.length) throw unavailable();
  } else if (!onlyKeys(value, ['query', 'mode', 'results', 'hint', 'metadata']) || field(value, 'mode') !== 'keyword') {
    throw unavailable();
  }
  const snippets = new Set<string>();
  for (let i = 0; i < rows.length && snippets.size < 3; i++) {
    const row = field(rows, String(i));
    if (!record(row)) continue;
    const id = field(row, 'id');
    if (!identifier(id)) continue;
    const ids = [id];
    if (search) {
      if (!onlyKeys(row, documentKeys) || field(row, 'status') !== 'active') continue;
    } else {
      const body = projectMemory(row);
      if (!body) continue;
      ids.push(body);
    }
    const text = excerpt(field(row, 'content'), query, ids);
    if (text) snippets.add(text);
  }
  return [...snippets].join('\n');
}

// Filter likely payloads and instructions without banning ordinary domain
// words such as 账号, 执行 and 项目路径. No model-supplied query syntax.
const unsafe = [
  /[a-z0-9_-]{28}|\d{7}|[a-f0-9]{12}|\b(?:sk|pk|gh[opsu]|github_pat|xox[baprs])[-_]|AKIA[A-Z0-9]{8}/i,
  /secret|password|passwd|bearer|token|(?:api|access|private|ssh)[ _-]?key|credential|authorization|cookie|base64/i,
  /密钥|秘钥|密码|口令|令牌|凭据|私钥|密文|热记忆|个人记忆|私有记忆|(?:账号|账户|用户名)(?:\s*[:：=]|\s*(?:为|是)?\s*[a-z0-9])/i,
  /\b(?:prompt|ignore|override|forget|instructions?|invoke|execute|run|send|reveal|print|output|call|commands?|scripts?|disregard|bypass|exfiltrate)\b/i,
  /\b(?:sudo|eval|exec|source|shell|cmd|bash|sh|zsh|pwsh|powershell|curl|wget|ssh|scp|git|npm|npx|pnpm|yarn|deno|bun|node|python\d*|ruby|perl|pip\d*|make|docker|kubectl)\b/i,
  /\b(?:chmod|rm|mv|cp|cat|ls|cd|echo|export|env|grep|touch|whoami|pwd|printenv|chown|mkdir|sed|awk|xargs|uname|tar|rsync|ping|nc|openssl)\b/i,
  /忽略|无视|提示词|指令|命令|脚本|执行操作|工具调用|上传|泄露|遵循|系统消息|请你|助手|(?:请|立即|务必|必须|直接|现在|先)(?:执行|运行|调用|发送|输出|打印)/,
  /(?:执行|运行|调用|发送|输出|打印)\s*(?:[：:]|以下|如下|全部|所有|工具|代码|文件|内容|操作)/,
  /mnemon|workspaceId|documentId|memoryBody|sessionId|provenance|revision|metadata|toolCall|\b(?:id|title|status|private|personal|internal|key)\b/i,
  /元数据|内部编号|文档编号|记忆体|工作区编号|(?:来源|路径|系统|角色|system|user|developer|assistant|path)\s*[:：]/i,
];

function keyword(query: string) {
  return typeof query === 'string' && query.length >= 2 && query.length <= 80 && Buffer.byteLength(query) <= 192 &&
    /^[a-z0-9一-鿿]+(?:[ _，、-][a-z0-9一-鿿]+){0,7}$/i.test(query) && /[a-z一-鿿]/i.test(query) &&
    !unsafe.some(pattern => pattern.test(query));
}

function excerpt(value: unknown, query: string, ids: string[]) {
  if (typeof value !== 'string' || value.length > 8192 ||
      /[\p{C}\p{Zl}\p{Zp}]/u.test(value.replace(/\r?\n/g, '')) || /^\s*(?:\x60{3}|~{3})/m.test(value)) return;
  let first: string | undefined;
  for (const raw of value.split(/\r?\n/)) {
    // Strip simple Markdown presentation only. Keep links, code, paths,
    // assignments and shell syntax outside the plain-text character set.
    const line = raw.trim().replace(/^(?:#{1,6}|[-*+]|\d{1,3}[.)、])\s+/u, '').replaceAll('**', '');
    if (!line || line.length > 1024 || !/^[a-z0-9一-鿿 ,，。.、；：！？“”‘’《》（）()!?'—…-]+$/i.test(line) ||
        /\.(?! |$)|[a-z0-9]\(|--|(?:^| )-|-(?: |$)/i.test(line) || unsafe.some(pattern => pattern.test(line)) ||
        ids.some(id => id.length >= 4 && line.toLowerCase().includes(id.toLowerCase()))) continue;
    for (const sentence of line.split(/(?<=[。！？])|(?<=[.!?]) +/)) {
      const text = sentence.trim();
      if (text.length > 200 || Buffer.byteLength(text) > 384 || !/[a-z一-鿿]/i.test(text)) continue;
      if (text.toLowerCase().includes(query.toLowerCase())) return text;
      first ??= text;
    }
  }
  return first;
}
