import { randomUUID } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import type { Context } from '@deepseek-ai/cordis';
import { ToolCallId } from '@deepseek-ai/dsh-llm';
import type { ToolDefinition, ToolExecution, ToolRunContext } from '@deepseek-ai/dsh-tools';
import type { BridgeHostCapabilitiesPolicy } from '../../core/host-tool-policy.ts';
import { PreparationRefused } from '../../core/dispatch-receipt.ts';
import { openCodeSupportsMcp } from '../../core/opencode.ts';
import type { LocalAgentStatus } from '../../core/local-agents.ts';
import { safeSlice } from '../../core/local-agent-runs.ts';
import { alpha4ToolsModule, isTeamBoardQuery, serviceIdentity, type ReviewedCoverage } from './reviewed-coverage.ts';
import { captureTurnSkillCatalog } from './turn-skill.ts';
import { captureOpenCodeMnemon } from './opencode-mnemon.ts';
import { contextProjection, numberArg, queryArg, querySchema, safeText, schema, validate, workspaceTools } from './opencode-projection.ts';

type Fields = Record<string, unknown>;
const lifetimeMs = 10 * 60_000;
const refused = () => new PreparationRefused('[opencode_denied] Shared context requires current one-time approval, the original native step and an unchanged local project. Do not retry or switch channels.');
const board = [
  schema('team_task_list', 'List shared Team task IDs and summaries.', { cursor: { type: 'integer', minimum: 0 } }),
  schema('team_task_get', 'Read one Team task by ID.', { task_id: { type: 'string', maxLength: 128 } }, ['task_id']),
];

function boardText(name: string, value: unknown, remember: (text: string) => void) {
  const view = (task: Fields) => {
    const { id, subject, status, ready, description } = task;
    validate(typeof id === 'string' && typeof subject === 'string' && typeof status === 'string' && typeof ready === 'boolean');
    const title = safeSlice(subject, 160);
    remember(title);
    if (name === 'team_task_list') return { id, subject: title, status, ready };
    validate(typeof description === 'string');
    const text = safeSlice(description, 3000);
    remember(text);
    return { id, subject: title, status, ready, description: text, truncated: text.length < description.length };
  };
  if (name === 'team_task_get') return JSON.stringify(view(value as Fields));
  const { tasks, nextCursor } = value as { tasks: Fields[]; nextCursor?: number };
  validate(Array.isArray(tasks) && tasks.length <= 10 && (nextCursor === undefined || Number.isSafeInteger(nextCursor)));
  return JSON.stringify({ tasks: tasks.map(view), nextCursor });
}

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
export function captureOpenCodeContext(ctx: Context, coverage: ReviewedCoverage | undefined, exec: ToolRunContext,
  cwd: string, policy: BridgeHostCapabilitiesPolicy, lifetime: AbortSignal, permitted: () => boolean) {
  try {
    return capture(ctx, coverage, exec, cwd, policy, lifetime, permitted);
  } catch { throw refused(); }
}

function capture(ctx: Context, coverage: ReviewedCoverage | undefined, exec: ToolRunContext,
  cwd: string, policy: BridgeHostCapabilitiesPolicy, lifetime: AbortSignal, permitted: () => boolean) {
  const { agent, toolStep: step, definition: delegate } = exec;
  const api: typeof import('@deepseek-ai/dsh-tools/pipeline') | undefined = alpha4ToolsModule(ctx)?.('@deepseek-ai/dsh-tools/pipeline');
  const approval = ctx.get('approval');
  const wd = ctx.get('workingDirectory');
  validate(policy.enabled && api && agent && delegate && !exec.parent && exec.rootCallId === exec.callId &&
    step && step.agent === agent && step.declares(delegate) &&
    Object.getPrototypeOf(step) === api.ToolStep.prototype && exec.callId && approval?.request && wd);
  const { session } = agent;
  const root = coverage?.auditedRoot?.(agent);
  validate(root?.kind === 'native' && !wd.environment(session) &&
    (approval.overrideOf?.(session) ?? approval.config?.policy) === 'ask');
  const base = wd.get(session);
  const registry = serviceIdentity(ctx.tools);
  const ownerDirectory = directory(base);
  const projection = contextProjection();
  const echoes = echoFilter();
  const cancelled = new AbortController();
  const expires = Date.now() + lifetimeMs;
  const signal = AbortSignal.any([exec.signal, lifetime, cancelled.signal, AbortSignal.timeout(lifetimeMs)]);
  const tools = [...workspaceTools];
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
  for (const tool of board) {
    if (!policy.allowWhitelistInReadOnly || !policy.allowedTools.includes(tool.name)) continue;
    const def = step.declarations.find(d => d.name === tool.name);
    if (def && offer(def, () => coverage?.ownsTeamQuery?.(agent, def) === true)) tools.push(tool);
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
          wd.get(session) === base && !wd.environment(session) && isDeepStrictEqual(directory(base), ownerDirectory) &&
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
      else if (s === session && ['approval/policy', 'workspace-root/change', 'team/mode'].includes(e.type)) refresh();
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
      rootCallId: exec.rootCallId, callId: ToolCallId(randomUUID()), parent: { token: exec.token, environment: exec.environment } });
    inner = prepared.exec;
    guards.add(inner);
    const outcome = prepared.kind === 'dispatch' ? await pipeline.dispatch(prepared.exec) : prepared;
    const result = await pipeline.complete(prepared.exec, outcome);
    check();
    validate(entered && !active.aborted && !result.isError && !result.concludesTurn && !result.additionalContexts?.length &&
      isDeepStrictEqual(result.content, definition.output.render(args, result.value)));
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
    } else if (name === 'skill_list' && skills) {
      const page = await skills.list(args.query === undefined ? '' : queryArg(args.query), numberArg(args.offset, 0, 30000), active);
      for (const entry of page.items) if (entry.description) echoes.remember(entry.description);
      text = JSON.stringify(page);
    } else if (name === 'skill' && skills) {
      const skill = queryArg(args.name);
      text = await skills.load(skill, active, () => executeNative(name, { name: skill }, active));
      echoes.remember(text);
    } else if (isTeamBoardQuery(name)) {
      const params = name === 'team_task_list' ? { cursor: numberArg(args.cursor, 0, 30000), limit: 10 } : { task_id: queryArg(args.task_id) };
      if (params.task_id) validate(params.task_id.length <= 128);
      text = boardText(name, await executeNative(name, params, active), echoes.remember);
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
    requireTeam: boolean,
    status: LocalAgentStatus,
  ) => {
    if (requested || !openCodeSupportsMcp(status, model) ||
        (requireTeam && !tools.some(tool => isTeamBoardQuery(tool.name)))) throw refused();
    requested = true;
    workspace = identity;
    check();
    const names = tools.map(t => t.name).join(', ');
    const sources = [
      ['project code and repository documents', '项目代码和仓库文档'],
      ...(skills ? [['visible text skills', '可见的纯文本技能']] : []),
      ...(tools.some(t => isTeamBoardQuery(t.name)) ? [['Team tasks', 'Team 看板']] : []),
      ...(mnemon.has('mnemon_document_search') ? [['Mnemon project documents', 'Mnemon 项目文档']] : []),
      ...(mnemon.has('mnemon_recall') ? [['long-term project memories', '项目长期记忆']] : []),
    ];
    const reason = `Allow this turn only to send ${sources.map(s => s[0]).join(', ')} to ${model} via keyless OpenCode Zen? Enabled queries (${names}) may send excerpts and text bodies on demand, up to 24 calls and 64 KiB in 10 minutes. History may retain and reuse them. Sent data cannot be recalled.`;
    try {
      const outcome = await approval.request({ agent, toolName: delegate.name, callId: exec.callId, reason, signal,
        displayReason: { en: reason, 'zh-CN': `仅本轮允许通过免密 OpenCode Zen 向 ${model} 按需发送${sources.map(s => s[1]).join('、')}的只读片段或正文吗？已开放 ${names}。10 分钟内最多 24 次、合计 64 KiB。历史可能保留并在续聊时使用，发出后无法撤回。` } });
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
