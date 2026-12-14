import { randomUUID } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import type { Context } from '@deepseek-ai/cordis';
import { ToolCallId } from '@deepseek-ai/dsh-llm';
import { projectToolSchema, type ToolDefinition, type ToolExecution, type ToolRunContext } from '@deepseek-ai/dsh-tools';
import { parseMcpToolServerName, resolvePermittedBridgeToolNames, type BridgeHostCapabilitiesPolicy } from '../../core/host-tool-policy.ts';
import { PreparationRefused } from '../../core/dispatch-receipt.ts';
import { openCodeSupportsMcp } from '../../core/opencode.ts';
import type { LocalAgentStatus } from '../../core/local-agents.ts';
import { safeSlice } from '../../core/local-agent-runs.ts';
import { verifiedToolsModule, serviceIdentity, type HostToolCoverage } from './reviewed-coverage.ts';
import type { BridgeToolAnnotations } from './local-agent-bridge.ts';
import { captureTurnSkillCatalog } from './turn-skill.ts';
import { captureOpenCodeMnemon } from './opencode-mnemon.ts';
import { contextProjection, numberArg, queryArg, querySchema, safeText, schema, validate, workspaceTools } from './opencode-projection.ts';

type Fields = Record<string, unknown>;
const lifetimeMs = 10 * 60_000;
const refused = () => new PreparationRefused('[opencode_denied] Shared context requires current one-time approval, the original native step and an unchanged local project. Do not retry or switch channels.');
// Keep only turn-local comparisons. Neither ACP events nor tracker evidence
// should contain a tool result, a native failure or a private source body.
function echoFilter() {
  const parts = new Set<string>();
  const remember = (text: string) => {
    if (text.trim()) parts.add(text.trim());
    for (const line of text.split(/\r?\n/)) if (line.trim().length >= 12) parts.add(line.trim());
  };
  const matches = (text: string) => {
    if (text.length > 65536) return true;
    for (const part of parts) {
      if (text.includes(part) || text.includes(JSON.stringify(part).slice(1, -1))) return true;
    }
    return false;
  };
  return { remember, matches, clear: () => parts.clear() };
}

function directory(path: string) {
  const { dev, ino } = statSync(path, { bigint: true });
  return { path: realpathSync.native(path), dev, ino };
}

/** Freeze the upper bound before probing the CLI. No provider receives data
 * and no MCP endpoint exists until the selected target has been approved. */
export function captureOpenCodeContext(ctx: Context, coverage: HostToolCoverage | undefined, exec: ToolRunContext,
  cwd: string, policy: BridgeHostCapabilitiesPolicy, lifetime: AbortSignal, permitted: () => boolean) {
  try {
    return capture(ctx, coverage, exec, cwd, policy, lifetime, permitted);
  } catch { throw refused(); }
}

function capture(ctx: Context, coverage: HostToolCoverage | undefined, exec: ToolRunContext,
  cwd: string, policy: BridgeHostCapabilitiesPolicy, lifetime: AbortSignal, permitted: () => boolean) {
  const { agent, toolStep: step, definition: delegate } = exec;
  const api: typeof import('@deepseek-ai/dsh-tools/pipeline') | undefined = verifiedToolsModule(ctx)?.('@deepseek-ai/dsh-tools/pipeline');
  const approval = ctx.get('approval');
  const wd = ctx.get('workingDirectory');
  validate(policy.enabled && api && agent && delegate && !exec.parent && exec.rootCallId === exec.callId &&
    step && step.agent === agent && step.declares(delegate) &&
    Object.getPrototypeOf(step) === api.ToolStep.prototype && exec.callId && approval?.request && wd);
  const { session } = agent;
  const root = coverage?.auditedRoot?.(agent);
  validate(root?.kind === 'native' && !wd.host(session) &&
    (approval.overrideOf?.(session) ?? approval.config?.policy) === 'ask');
  const base = wd.get(session);
  const registry = serviceIdentity(ctx.tools);
  const ownerDirectory = directory(base);
  const projection = contextProjection();
  const echoes = echoFilter();
  const cancelled = new AbortController();
  const expires = Date.now() + lifetimeMs;
  const signal = AbortSignal.any([exec.signal, lifetime, cancelled.signal, AbortSignal.timeout(lifetimeMs)]);
  const tools: (ReturnType<typeof schema> & { annotations?: BridgeToolAnnotations })[] = [...workspaceTools];
  const definitions = new Map<string, ToolDefinition>();
  const guards = new Set<ToolExecution>();
  const checks: (() => boolean)[] = [];
  const visible = (def: ToolDefinition) => step.declares(def) && ctx.tools.get(def.name, agent) === def;
  const offer = (def: ToolDefinition, current: () => boolean) => {
    // A guard may veto a whole category before any arguments are known.
    // The actual invocation is still independently prepared and guarded.
    const available = () => visible(def) && current() &&
      !ctx.tools.checkGuards({ ...exec, name: def.name, definition: def, arguments: {} });
    if (!available()) return false;
    definitions.set(def.name, def);
    checks.push(available);
    return true;
  };
  const catalog = policy.skills ? captureTurnSkillCatalog(ctx, exec, base) : undefined;
  const skills = catalog && offer(catalog.definition, catalog.current) ? catalog : undefined;
  if (skills) {
    tools.push(schema('skill_list', 'Discover visible candidate skills by keyword. Only independent text can be loaded.',
      { query: querySchema, offset: { type: 'integer', minimum: 0 } }),
    schema('skill', 'Load one self-contained text skill discovered via skill_list. No folders or resources.',
      { name: { type: 'string', maxLength: 128 } }, ['name']));
  }
  const mnemon = new Map<string, NonNullable<ReturnType<typeof captureOpenCodeMnemon>>>();
  if (policy.mnemonReadOnly) for (const name of ['mnemon_document_search', 'mnemon_recall'] as const) {
    const def = step.declarations.find(d => d.name === name);
    if (!def || !visible(def)) continue;
    const adapter = captureOpenCodeMnemon(ctx, agent, step, cwd, name);
    if (adapter?.definition !== def || !offer(def, () => adapter.current())) continue;
    mnemon.set(name, adapter);
    tools.push(schema(name, name === 'mnemon_recall' ? 'Find relevant long-term project memories.' :
      'Find relevant Mnemon project documents.', { query: querySchema }, ['query']));
  }

  // The native registry has no trusted read-only classifier for arbitrary MCP
  // servers. Approval covers discovery only. Each outbound call needs a separate
  // decision on the exact arguments, before the normal DSH policy pipeline.
  const extensions = new Map<string, ReturnType<typeof projectToolSchema>>();
  const allowed = resolvePermittedBridgeToolNames(step.declarations.map(d => d.name), policy, true);
  for (const def of step.declarations) {
    if (!allowed.has(def.name) || !parseMcpToolServerName(def.name) || !visible(def)) continue;
    const projected = projectToolSchema(def, false);
    const json = JSON.stringify(projected);
    if (Buffer.byteLength(json) > 12000 || !safeText(json)) continue;
    if (offer(def, () => JSON.stringify(projectToolSchema(def, false)) === json))
      extensions.set(def.name, projected);
  }
  if (extensions.size) {
    tools.push(schema('dsh_discover_tools', 'Search approved MCP tool schemas by keyword or exact names. Use offset for more.',
      { query: querySchema, names: { type: 'array', items: { type: 'string' }, maxItems: 16 }, offset: { type: 'integer', minimum: 0 } }),
      { ...schema('dsh_call_tool', 'Request one approved MCP call. Each call requires human confirmation. Never send private material.',
        { name: { type: 'string' }, arguments: { type: 'object' } }, ['name', 'arguments']),
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true } });
  }

  let target: string | undefined;
  let checkTurn: (() => void) | undefined;
  let workspace: ReturnType<typeof directory> | undefined;
  const off: (() => void)[] = [];
  const dispose = () => {
    signal.removeEventListener('abort', dispose);
    for (const remove of off.splice(0)) remove();
    cancelled.abort();
    projection.clear();
    echoes.clear();
    guards.clear();
  };
  const current = () => {
    try {
      if (!signal.aborted && Date.now() < expires && permitted() && agent.session === session && agent.id === session.id &&
          ctx.agents.get(agent.id) === agent && coverage?.auditedRoot?.(agent)?.root === root.root &&
          serviceIdentity(ctx.tools) === registry && serviceIdentity(agent.ctx.tools) === registry &&
          ctx.tools.get(delegate.name, agent) === delegate && step.declares(delegate) && !ctx.tools.checkGuards(exec) &&
          serviceIdentity(ctx.get('workingDirectory')) === serviceIdentity(wd) &&
          serviceIdentity(agent.ctx.get('workingDirectory')) === serviceIdentity(wd) &&
          wd.get(session) === base && !wd.host(session) && isDeepStrictEqual(directory(base), ownerDirectory) &&
          (!workspace || isDeepStrictEqual(directory(cwd), workspace)) &&
          serviceIdentity(ctx.get('approval')) === serviceIdentity(approval) &&
          serviceIdentity(agent.ctx.get('approval')) === serviceIdentity(approval) &&
          (approval.overrideOf?.(session) ?? approval.config?.policy) === 'ask' &&
          checks.every(check => check()) && [...guards].every(call => !ctx.tools.checkGuards(call))) {
        checkTurn?.();
        return true;
      }
    } catch { /* Registry, guard and filesystem failures are private. */ }
    dispose();
    return false;
  };
  const check = () => { if (!current()) throw refused(); };
  check();
  const refresh = () => { current(); };
  signal.addEventListener('abort', dispose, { once: true });
  off.push(ctx.on('loader/volatile-update', refresh, { global: true }),
    ctx.on('tools/change', refresh, { global: true }),
    ctx.on('agent/disposed', ({ agent: lost }) => { if (agent === lost) dispose(); }, { global: true }),
    ctx.on('session/event', (s, e) => {
      if (s === session && mnemon.size && e.type === 'turn/end') dispose();
      else if (s === session && ['approval/policy', 'workspace-root/change'].includes(e.type)) refresh();
    }, { global: true }));
  if (skills) off.push(ctx.on('skills/change', dispose, { global: true }));

  const dispatch = async (definition: ToolDefinition, args: Fields, active: AbortSignal) => {
    const { name } = definition;
    let inner: ToolExecution | undefined;
    let entered = false;
    const pipeline = new api.ToolExecutionPipeline(ctx, {
      get(called, scope, original) {
        if (called !== name || scope !== agent || original !== step || active.aborted) return;
        check();
        if (inner) {
          validate(!entered && inner.definition === definition && isDeepStrictEqual(inner.arguments, args));
          entered = true;
        }
        return definition;
      },
    });
    const prepared = await pipeline.prepare({ name, arguments: args, agent, toolStep: step, signal: active,
      rootCallId: exec.rootCallId, callId: ToolCallId(randomUUID()), parent: { token: exec.token, host: exec.host } });
    inner = prepared.exec;
    guards.add(inner);
    const outcome = prepared.kind === 'dispatch' ? await pipeline.dispatch(prepared.exec) : prepared;
    const result = await pipeline.complete(prepared.exec, outcome);
    check();
    validate(entered && !active.aborted && !result.isError && !result.concludesTurn && !result.additionalContexts?.length &&
      isDeepStrictEqual(result.content, definition.output.render(args, result.value)));
    if (extensions.has(name)) {
      // Only the final text the host would present. Never export hidden values,
      // embedded resources, raw execution errors or private tool metadata.
      validate(result.content.length > 0 && result.content.every(block => block.type === 'text'));
      return result.content.map(block => block.type === 'text' ? block.text : '').join('\n');
    }
    return result.value;
  };

  // The HTTP bridge admits two calls. Serialize native work unless both
  // definitions explicitly classify the respective arguments as parallel.
  const pending = new Set<Promise<unknown>>();
  let exclusive: Promise<unknown> | undefined;
  const executeNative = async (name: string, args: Fields, active: AbortSignal) => {
    const definition = definitions.get(name);
    validate(definition);
    const parallel = definition.isConcurrencySafe?.(args) === true;
    const prior = parallel ? exclusive : Promise.allSettled(pending);
    const execution = (async () => {
      await prior;
      active.throwIfAborted();
      check();
      return dispatch(definition, args, active);
    })();
    pending.add(execution);
    if (!parallel) exclusive = execution;
    try { return await execution; }
    finally {
      pending.delete(execution);
      if (exclusive === execution) exclusive = undefined;
    }
  };

  let calls = 0;
  let remaining = 64 * 1024;
  const call = async (name: string, args: Fields, request: AbortSignal) => {
    check();
    const active = AbortSignal.any([signal, request]);
    const tool = tools.find(t => t.name === name);
    validate(target && checkTurn && !active.aborted && remaining > 0 && ++calls <= 24 && tool &&
      Object.keys(args).every(k => Object.hasOwn(tool.inputSchema.properties, k)) &&
      tool.inputSchema.required.every(k => Object.hasOwn(args, k)));
    const json = JSON.stringify(args);
    validate(Buffer.byteLength(json) <= 2048 && !echoes.matches(json) && safeText(json));
    let text: string;
    const adapter = mnemon.get(name);
    if (adapter) {
      let used = false;
      let success = false;
      text = await adapter.query(queryArg(args.query), active, async params => {
        validate(!used);
        used = true;
        const value = await executeNative(name, params, active);
        success = true;
        return value;
      });
      validate(success && typeof text === 'string' && Buffer.byteLength(text) <= 16 * 1024);
      echoes.remember(text);
      // A projection may itself be JSON. Also protect its text fields from
      // verbatim copies without treating every key or numeric ID as a body.
      try {
        JSON.parse(text, (_key, field) => {
          if (typeof field === 'string' && field.length >= 12) echoes.remember(field);
          return field;
        });
      } catch { /* Plain text is already covered. */ }
    } else if (name === 'dsh_discover_tools') {
      const query = args.query === undefined ? '' : queryArg(args.query).toLowerCase();
      const names = args.names;
      validate(names === undefined || (Array.isArray(names) && names.length <= 16 && names.every(n => typeof n === 'string')));
      const matches = [...extensions.values()].filter(d => (!names || names.includes(d.name)) &&
        (d.name + ' ' + d.description).toLowerCase().includes(query));
      const offset = numberArg(args.offset, 0, extensions.size);
      const items = [];
      let bytes = 0;
      for (const item of matches.slice(offset)) {
        if ((bytes += Buffer.byteLength(JSON.stringify(item)) + 1) > 15000) break;
        items.push(item);
      }
      const next = offset + items.length;
      text = JSON.stringify({ items, ...(next < matches.length && { nextOffset: next }) });
    } else if (name === 'dsh_call_tool') {
      const toolName = queryArg(args.name);
      const params = args.arguments;
      validate(extensions.has(toolName) && params && typeof params === 'object' && !Array.isArray(params));
      const details = JSON.stringify(params);
      const reason = `Allow OpenCode (${target}) to call ${toolName} once with ${details}? The server may change external data. The model receives the text result.`;
      const decision = await approval.request({ agent, toolName, callId: exec.callId, reason, signal: active,
        displayReason: { en: reason, 'zh-CN': `允许 OpenCode（${target}）本次调用 ${toolName} 吗？参数为 ${details}。服务可能修改外部数据，模型会收到文本结果。` } });
      validate(decision === 'allowed-once');
      check();
      const output = await executeNative(toolName, params as Fields, active);
      validate(typeof output === 'string' && Buffer.byteLength(output) <= 16 * 1024);
      text = output;
      echoes.remember(text);
    } else if (name === 'skill_list' && skills) {
      const page = await skills.list(args.query === undefined ? '' : queryArg(args.query), numberArg(args.offset, 0, 30000), active);
      for (const entry of page.items) if (entry.description) echoes.remember(entry.description);
      text = JSON.stringify(page);
    } else if (name === 'skill' && skills) {
      const skill = queryArg(args.name);
      text = await skills.load(skill, active, () => executeNative(name, { name: skill }, active));
      echoes.remember(text);
    } else {
      text = projection.query(name, args, echoes.remember);
    }
    check();
    const bytes = Buffer.byteLength(text);
    validate(!active.aborted && safeText(text) && bytes <= 16 * 1024 && bytes <= remaining);
    remaining -= bytes;
    return text;
  };

  let requested = false;
  const approve = async (
    model: string,
    identity: ReturnType<typeof directory>,
    status: LocalAgentStatus,
  ) => {
    if (requested || !openCodeSupportsMcp(status, model)) throw refused();
    requested = true;
    workspace = identity;
    check();
    const names = tools.map(t => t.name).join(', ');
    const sources = [
      ['project code and repository documents', '项目代码和仓库文档'],
      ...(extensions.size ? [['MCP schemas (' + [...extensions.keys()].join(', ') + '), calls confirmed separately',
        'MCP 工具说明（' + [...extensions.keys()].join('、') + '），调用需逐次确认']] : []),
      ...(skills ? [['visible text skills', '可见的纯文本技能']] : []),
      ...(mnemon.has('mnemon_document_search') ? [['Mnemon project documents', 'Mnemon 项目文档']] : []),
      ...(mnemon.has('mnemon_recall') ? [['long-term project memories', '项目长期记忆']] : []),
    ];
    const reason = `Allow this turn only to send ${sources.map(s => s[0]).join(', ')} to ${model} via OpenCode? Enabled queries (${names}) may send excerpts and text bodies on demand, up to 24 calls and 64 KiB in 10 minutes. History may retain and reuse them. Sent data cannot be recalled.`;
    try {
      const outcome = await approval.request({ agent, toolName: delegate.name, callId: exec.callId, reason, signal,
        displayReason: { en: reason, 'zh-CN': `仅本轮允许通过 OpenCode 向 ${model} 按需发送${sources.map(s => s[1]).join('、')}的只读片段或正文吗？已开放 ${names}。10 分钟内最多 24 次、合计 64 KiB。历史可能保留并在续聊时使用，发出后无法撤回。` } });
      if (outcome !== 'allowed-once') throw refused();
      check();
    } catch { dispose(); throw refused(); }
    target = model;
    return {
      signal, tools, call, current, dispose,
      bind(model: string, account: string | undefined, owner: string, path: string, verify: () => void) {
        validate(!checkTurn && model === target && account === undefined && agent.id === owner && path === cwd);
        checkTurn = verify;
        check();
      },
      addFile(path: string, bytes: Buffer) {
        validate(checkTurn && !signal.aborted);
        projection.add(path, bytes);
      },
      begin(model: string | undefined) {
        validate(model === target && checkTurn);
        check();
      },
      rejects: echoes.matches,
    };
  };
  return { signal, approve, check, dispose };
}

export type ContextRequest = ReturnType<typeof captureOpenCodeContext>;
export type ApprovedContext = Awaited<ReturnType<ContextRequest['approve']>>;
