import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { Context } from '@deepseek-ai/cordis';
import type { Agent } from '@deepseek-ai/dsh-agent';
import { ToolCallId } from '@deepseek-ai/dsh-llm';
import type { ToolExecution, ToolRunContext } from '@deepseek-ai/dsh-tools';
import { safeSlice } from '../../core/local-agent-runs.ts';
import { PreparationRefused } from '../../core/dispatch-receipt.ts';
import { safeNativeText } from '../../core/opencode-native-text.ts';
import { alpha4ToolsModule, ownsNativeSkill, serviceIdentity, type ReviewedCoverage } from './reviewed-coverage.ts';
import type { TurnSkill } from './local-agent-executor.ts';

// Invocation-neutral alpha.4 registry views. The optional host service is not a
// plugin dependency. Never treat discovery or get() alone as authorization.
interface Summary {
  name: string;
  provider: string;
  source: string;
  path?: string;
  description: string;
  whenToUse?: string;
  invocation: { modelInvocable: boolean; userInvocable: boolean };
  resourceBase?: { kind: string; path?: string };
}
type Lookup = { scope: Agent; cwd: string; signal: AbortSignal };
interface Registry {
  snapshot(options: Lookup): Promise<{ complete: boolean; skills: Summary[] }>;
  get(name: string, options: Lookup): Promise<(Summary & { content: string; metadata?: Record<string, unknown> }) | undefined>;
}

declare module '@deepseek-ai/cordis' {
  interface Events { 'skills/change'(): void }
}

const withdrawn = () => new PreparationRefused('[opencode_skill] DSH skill unavailable or changed. Check the exact name and permissions in the owning session. No skill sent.');
const unsupported = () => new PreparationRefused('Choose a self-contained DSH text skill up to 16 KiB without scripts, code fences, links, resource paths or attachments. No skill sent.');
const unconfirmed = () => new PreparationRefused('[opencode_skill] DSH skill export requires one-time host approval. This request was not approved. No skill sent.');

export function isTurnSkillName(name: unknown): name is string {
  return typeof name === 'string' && name.length <= 128 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name);
}

// No resource I/O. A directory locator is normal for a standalone SKILL.md.
// Reject explicit resource dependencies and executable or encoded payloads.
function standalone(skill: Summary & { content: string; metadata?: Record<string, unknown> }) {
  const { content, resourceBase: base, path, metadata } = skill;
  if (typeof content !== 'string' || !content.trim() || Buffer.byteLength(content) > 16 * 1024 ||
      /[\p{Cc}\p{Cs}\uFFFD]/u.test(content.replace(/[\r\n\t]/g, '')) ||
      (base && (base.kind !== 'directory' || !base.path || content.includes(base.path))) ||
      (path && content.includes(path)) ||
      Object.keys(metadata ?? {}).some(k => /^(?:resources?|scripts?|attachments?|assets?|files?|dependencies|references?|templates?)$/i.test(k)))
    return false;
  const text = content.normalize('NFKC').replaceAll('\\', '/');
  return ![
    /!\[|\]\s*\(|^\s*\[[^\]]+\]:|\b(?:file|https?):|\bdata:[^,\s]*,|<\/?(?:img|script|iframe|object|embed|skill_\w+)\b/im,
    /(?:^|[\s`"'(])(?:~?\/|\.{1,2}\/|[a-z]:\/)|\b(?:references?|resources?|assets?|templates?|scripts?|examples?|attachments?)\//im,
    /\.(?:mdx?|txt|rst|csv|tsv|jsonl?|ya?ml|toml|xml|pdf|docx?|xlsx?|pptx?|png|jpe?g|webp|gif|svg|zip|bin|wasm|sh|bash|ps1|bat|cmd|py|rb|[cm]?[jt]s|html?)\b/i,
    /^\s*---\s*\n[\w-]+:\s|^\s*(?:#!|\x60{3,}|~{3,})|\b(?:base64|SKILL_DIR|SKILL_ROOT)\b|[A-Za-z0-9+/]{128}/im,
    /(?:^|\s)(?:bash|sh|python\d*|node|pwsh)\s+-\w|\b(?:curl|wget)\s+\S/im,
    /\b(?:read|load|use|open|see|require[sd]?)\s+(?:the\s+)?(?:attached|attachments?|bundled|companion|external|reference files?)\b|(?:依赖|读取|参见|使用|打开)(?:外部|附带的?)?(?:附件|脚本|模板|资源文件)/i,
    /\b(?:run|execute|source|invoke)\s+(?:the\s+)?(?:script|python\d*|bash|node)\b|(?:执行|运行|调用)(?:附带的?)?脚本/i,
  ].some(pattern => pattern.test(text));
}

function identity(skill: Summary) {
  const { name, provider, source, path, description, whenToUse, invocation, resourceBase } = skill;
  if (invocation?.modelInvocable !== true) throw withdrawn();
  return JSON.stringify([name, provider, source, path, description, whenToUse, invocation, resourceBase]);
}

/** Capture before asynchronous route selection. Keep the originating scope and
 * call live through background setup, without granting the adapter host access. */
export function captureTurnSkill(ctx: Context, coverage: ReviewedCoverage | undefined, exec: ToolRunContext,
  name: string, lifetime: AbortSignal, permitted: () => boolean) {
  if (!isTurnSkillName(name))
    throw new PreparationRefused('skillName must be one exact DSH skill name.');
  const { agent, toolStep: step, definition: delegate } = exec;
  const host = alpha4ToolsModule(ctx);
  const api: typeof import('@deepseek-ai/dsh-tools/pipeline') | undefined = host?.('@deepseek-ai/dsh-tools/pipeline');
  if (!api || !agent || !step || !delegate || !exec.callId || Object.getPrototypeOf(step) !== api.ToolStep.prototype ||
      step.agent !== agent || !step.declares(delegate))
    throw new PreparationRefused('Sharing a DSH skill requires the owning session’s original native tool step.');
  const root = coverage?.auditedRoot?.(agent);
  const definition = step.declarations.find(d => d.name === 'skill');
  const registry = ctx.get('skills') as Registry | undefined;
  const wd = ctx.get('workingDirectory');
  const approval = ctx.get('approval');
  if (!approval?.request || (approval.overrideOf?.(agent.session) ?? approval.config?.policy) === 'never')
    throw new PreparationRefused('[opencode_skill] DSH skill export requires one-time host approval. Approval prompts are disabled or unavailable in this session. No skill sent.');
  if (!registry || !definition || !wd || root?.kind !== 'native') throw withdrawn();
  const { session } = agent;
  const cwd = wd.get(session);
  const revoked = new AbortController();
  const signal = AbortSignal.any([exec.signal, lifetime, revoked.signal]);
  let inner: ToolExecution | undefined;
  const check = () => {
    let ok = false;
    try {
      ok = !signal.aborted && permitted() && session === agent.session && session.id === agent.id &&
        ctx.agents.get(agent.id) === agent && coverage?.auditedRoot?.(agent)?.root === root.root &&
        ctx.tools.get(delegate.name, agent) === delegate && ctx.tools.get('skill', agent) === definition &&
        serviceIdentity(ctx.get('skills')) === serviceIdentity(registry) &&
        serviceIdentity(ctx.get('workingDirectory')) === serviceIdentity(wd) && wd.get(session) === cwd && !wd.environment(session) &&
        serviceIdentity(ctx.get('approval')) === serviceIdentity(approval) &&
        serviceIdentity(agent.ctx.get('approval')) === serviceIdentity(approval) &&
        (approval.overrideOf?.(session) ?? approval.config?.policy) !== 'never' &&
        ownsNativeSkill(ctx, agent, definition, name) && !ctx.tools.checkGuards(exec) && (!inner || !ctx.tools.checkGuards(inner));
    } catch { /* Never propagate a provider, guard or host exception. */ }
    if (!ok) { revoked.abort(); throw withdrawn(); }
  };
  check();
  const refresh = () => { try { check(); } catch { /* withdrawal is final */ } };
  const off = [
    // alpha.4 invalidations carry no name. A remove/re-add with identical
    // metadata must not resurrect a grant while approval or I/O is pending.
    ctx.on('skills/change', () => revoked.abort(), { global: true }),
    ctx.on('loader/volatile-update', refresh, { global: true }),
    ctx.on('tools/change', refresh, { global: true }),
    ctx.on('agent/disposed', ({ agent: lost }) => { if (lost === agent) revoked.abort(); }, { global: true }),
    ctx.on('session/event', (s, e) => {
      if (s === session && ['approval/policy', 'workspace-root/change'].includes(e.type)) refresh();
    }, { global: true }),
  ];
  const stopWatching = () => { for (const remove of off.splice(0)) remove(); };
  const dispose = () => { stopWatching(); revoked.abort(); };

  const load = async () => {
    check();
    // Run the original native definition through the owning host pipeline.
    // No batch log or nested history. Recheck at the actual body lookup after
    // pre-execute, possible tool approval, guards and async around-wrappers.
    let entered = false;
    const pipeline = new api.ToolExecutionPipeline(ctx, {
      get(called, scope, original) {
        if (called !== 'skill' || scope !== agent || original !== step) return undefined;
        check();
        if (inner) entered = true;
        return definition;
      },
    });
    const args = { name };
    const prepared = await pipeline.prepare({ name: 'skill', callId: ToolCallId(randomUUID()), rootCallId: exec.rootCallId,
      arguments: args, agent, toolStep: step, parent: { token: exec.token, environment: exec.environment }, signal });
    inner = prepared.exec;
    const outcome = prepared.kind === 'dispatch' ? await pipeline.dispatch(prepared.exec) : prepared;
    const result = await pipeline.complete(prepared.exec, outcome);
    check();
    if (!entered || result.isError || result.concludesTurn || result.additionalContexts?.length ||
        !isDeepStrictEqual(result.content, definition.output.render(args, result.value))) throw withdrawn();
    return result.value;
  };

  const prepare = async (model: string, account?: { accountId: string; label?: string }, nativeLogin = false): Promise<TurnSkill> => {
    const value = await load().catch(() => { throw withdrawn(); });
    let pinned: string | undefined;
    const read = async (active: AbortSignal) => {
      try {
        check();
        const lookup = { scope: agent, cwd, signal: active };
        const snapshot = await registry.snapshot(lookup);
        check();
        const visible = snapshot.skills.find(s => s.name === name);
        if (!snapshot.complete || !visible) throw withdrawn();
        const key = identity(visible);
        if (pinned !== undefined && key !== pinned) throw withdrawn();
        const skill = await registry.get(name, lookup);
        check();
        if (!skill || identity(skill) !== key) throw withdrawn();
        const { provider, content, resourceBase } = skill;
        if (!isDeepStrictEqual(value, { name, provider, content, ...(resourceBase && { resourceBase }) })) throw withdrawn();
        pinned = key;
        return { valid: standalone(skill) && (!nativeLogin || safeNativeText(content, 16 * 1024)), content };
      } catch { throw withdrawn(); }
    };
    const initial = await read(signal);
    if (!initial.valid) throw unsupported();
    check();
    const bytes = Buffer.byteLength(initial.content);
    const via = nativeLogin ? 'the current native OpenCode login (saved in OpenCode history)'
      : account ? `OpenCode Zen (${account.label ?? account.accountId})` : 'keyless OpenCode Zen';
    const viaZh = nativeLogin ? ' OpenCode 当前原生登录（会写入 OpenCode 历史）'
      : account ? `OpenCode Zen（${account.label ?? account.accountId}）` : '免密 OpenCode Zen';
    const reason = `Send DSH skill "${name}" (${bytes} bytes of text only) to ${model} via ${via} for this turn? No folders or tools are shared by this approval. The text may remain in history and be used in later turns. It cannot be recalled.`;
    try {
      const outcome = await approval.request({ agent, toolName: delegate.name, callId: exec.callId, reason, signal,
        displayReason: { en: reason, 'zh-CN': `本轮通过${viaZh}向 ${model} 发送技能“${name}”的正文（${bytes} 字节）？本次确认不授权目录或工具。正文可能留在历史中供续聊使用，发送后无法撤回。` } });
      if (outcome !== 'allowed-once') throw unconfirmed();
    } catch { throw unconfirmed(); }
    check();
    if (!(await read(signal)).valid) throw withdrawn();
    let used = false;
    return async (target, turnSignal, submit) => {
      if (used || model !== target) throw withdrawn();
      used = true;
      const active = AbortSignal.any([signal, turnSignal]);
      const { valid, content } = await read(active);
      check();
      if (!valid || active.aborted) throw withdrawn();
      // submit writes synchronously, with no intervening await or queued callback.
      try { return submit(content); }
      finally { stopWatching(); }
    };
  };
  return { check, prepare, dispose, signal };
}

export type SkillRequest = ReturnType<typeof captureTurnSkill>;

/** On-demand metadata only. Bind a later native skill result to exactly the
 * visible version discovered by this turn. Never inspect a resource directory. */
export function captureTurnSkillCatalog(ctx: Context, exec: ToolRunContext, cwd: string) {
  const { agent, toolStep } = exec;
  const definition = toolStep?.declarations.find(d => d.name === 'skill');
  const registry = ctx.get('skills') as Registry | undefined;
  if (!agent || !definition || !registry) return;
  const current = (name = '') => serviceIdentity(ctx.get('skills')) === serviceIdentity(registry) &&
    ctx.tools.get('skill', agent) === definition && ownsNativeSkill(ctx, agent, definition, name);
  if (!current()) return;
  const allowed = (name: string) => isTurnSkillName(name) && current(name) &&
    !ctx.tools.checkGuards({ ...exec, definition, name: 'skill', arguments: { name } });
  const discovered = new Map<string, string>();
  const snapshot = async (signal: AbortSignal) => {
    const result = await registry.snapshot({ scope: agent, cwd, signal });
    if (!result.complete || !current() || signal.aborted) throw withdrawn();
    return result.skills;
  };
  return {
    definition, current,
    async list(query: string, offset: number, signal: AbortSignal) {
      const items = [];
      let skipped = 0;
      for (const entry of await snapshot(signal)) {
        const { name, description } = entry;
        if (!entry.invocation?.modelInvocable || !isTurnSkillName(name) ||
            !(name + ' ' + description).toLowerCase().includes(query.toLowerCase()) ||
            !standalone({ ...entry, content: description }) || !allowed(name)) continue;
        if (skipped++ < offset) continue;
        if (items.length >= 10) return { items, nextOffset: offset + items.length };
        const key = identity(entry);
        if (discovered.has(name) && discovered.get(name) !== key) throw withdrawn();
        discovered.set(name, key);
        items.push({ name, description: safeSlice(description.replace(/\s+/g, ' '), 160) });
      }
      return { items };
    },
    async load(name: string, signal: AbortSignal, execute: () => Promise<unknown>) {
      const matches = (entry: Summary | undefined) => entry && allowed(name) && identity(entry) === discovered.get(name);
      if (!discovered.has(name) || !matches((await snapshot(signal)).find(s => s.name === name))) throw withdrawn();
      const value = await execute();
      const skill = await registry.get(name, { scope: agent, cwd, signal });
      if (!skill || !matches(skill) || !standalone(skill) || signal.aborted) throw withdrawn();
      const { provider, content, resourceBase } = skill;
      if (!isDeepStrictEqual(value, { name, provider, content, ...(resourceBase && { resourceBase }) })) throw withdrawn();
      return content;
    },
  };
}
