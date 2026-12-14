import { MAX_LOCAL_AGENT_IMAGES } from '../../core/local-agent-runs.ts';
import { basename } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { ToolRunContext } from '@deepseek-ai/dsh-tools';
import type {} from '@deepseek-ai/dsh-user-approval';
import { PreparationRefused } from '../../core/dispatch-receipt.ts';
import { effectiveLocalAgentsConfig, localAgentEnabled, localTurnWriteBoundary, type TaskConstraints } from '../../core/local-agents.ts';
import { routingConfigFingerprint, type RoutingConfig } from '../../core/routing-policy.ts';
import { OPEN_CODE_VERSION, OpenCodeFailure, openCodeMessage, type OpenCodeCode } from '../../core/opencode.ts';
import { resolveLocalAgentCommand } from '../agents/cli.ts';
import { verifiedImageModel, type OpenCodeImage } from '../engines/opencode/image.ts';
import { verifiedToolsModule, serviceIdentity, type HostToolCoverage } from './reviewed-coverage.ts';
import { selectOpenCodePng } from './opencode-image-file.ts';

const fields = new Set(['agent', 'model', 'category', 'prompt', 'description', 'image_paths', 'constraints',
  'workload', 'depth', 'focus', 'difficulty', 'run_in_background', 'require_task_report', 'worktree', 'cwd']);
const requirements = new Set(['writeMode', 'requiresImage', 'requiresStrictReadOnly']);

interface ImageRequest {
  args: Record<string, unknown> & { constraints?: TaskConstraints; worktree?: boolean };
  category: string;
  cwd: string;
  stateDir: string | undefined;
  brief: string;
  signedModel?: string;
  lifetime: AbortSignal;
  currentPolicy(): RoutingConfig;
}

/** This route never participates in ranking, probing, account lookup or resume. */
export async function prepareOpenCodeImage(ctx: Context, coverage: HostToolCoverage | undefined, exec: ToolRunContext,
  { args, category, cwd, stateDir, brief, lifetime, currentPolicy, signedModel }: ImageRequest) {
  const signed = !!signedModel && signedModel === args.model;
  if (typeof args.model !== 'string' || (!signed && !verifiedImageModel(args.model)))
    throw new PreparationRefused(openCodeMessage('opencode_image_model'));
  const model = args.model;
  if (args.agent !== 'opencode' || Object.keys(args).some(key => !fields.has(key)) || args.worktree ||
      Object.entries(args.constraints ?? {}).some(([key, value]) => !requirements.has(key) && value !== false))
    throw new PreparationRefused(openCodeMessage('opencode_image_scope'));
  if (args.cwd !== undefined && args.cwd !== '.' && args.cwd !== cwd)
    throw new PreparationRefused(openCodeMessage('opencode_workspace'));
  const routing = currentPolicy();
  const cfg = effectiveLocalAgentsConfig(routing.localAgents);
  if (!localAgentEnabled(cfg, 'opencode') ||
      localTurnWriteBoundary(cfg.writePolicy, category, args.constraints?.writeMode, args.worktree) !== 'read-only')
    throw new PreparationRefused(openCodeMessage('opencode_image_scope'));
  const fingerprint = routingConfigFingerprint(routing);
  const { command } = resolveLocalAgentCommand('opencode', cfg.agents.opencode?.command);
  if (!command) throw new PreparationRefused(openCodeMessage('opencode_missing'));
  const grant = await approveOpenCodeImage(ctx, coverage, exec, model, args.image_paths, cwd, stateDir, brief, lifetime,
    () => routingConfigFingerprint(currentPolicy()) === fingerprint, signed);
  return { ...grant, model, command, timeoutMs: cfg.timeoutSeconds * 1000 };
}

// Never forward a filename pasted into the brief or persist a split ACP echo.
function containsImage(text: string, name: string) {
  const compact = text.normalize('NFKC').replace(/[\s\p{Cf}]/gu, '');
  return compact.toLowerCase().includes(name.normalize('NFKC').replaceAll(' ', '').toLowerCase()) ||
    /data:image|iVBORw0KGgo|89504e470d0a1a0a/i.test(compact) || /[A-Za-z0-9+/_-]{80}/.test(text);
}

/** Only a direct native invocation may request an image export. Keep both the
 * live Host authorization and selected inode bound until the ACP write. */
async function approveOpenCodeImage(ctx: Context, coverage: HostToolCoverage | undefined, exec: ToolRunContext,
  model: string, selection: unknown, cwd: string, stateDir: string | undefined, brief: string,
  lifetime: AbortSignal, permitted: () => boolean, signed: boolean) {
  const { agent, toolStep: step, definition, callId } = exec;
  const api: typeof import('@deepseek-ai/dsh-tools/pipeline') | undefined =
    verifiedToolsModule(ctx)?.('@deepseek-ai/dsh-tools/pipeline');
  const root = agent && coverage?.auditedRoot?.(agent);
  const wd = ctx.get('workingDirectory'), approval = ctx.get('approval');
  const refused = (code: OpenCodeCode = 'opencode_image_approval') => new PreparationRefused(openCodeMessage(code));
  if (!agent || !api || !step || !definition || !callId || exec.rootCallId !== callId || exec.parent ||
      typeof exec.token !== 'symbol' || Object.getPrototypeOf(step) !== api.ToolStep.prototype ||
      step.agent !== agent || !step.declares(definition) || root?.kind !== 'native' ||
      !stateDir || !wd || !approval?.request) throw refused();

  const { session } = agent;
  const withdrawn = new AbortController();
  const signal = AbortSignal.any([lifetime, exec.signal, withdrawn.signal]);
  const check = () => {
    try {
      if (!signal.aborted && (signed || verifiedImageModel(model)) && permitted() && agent.session === session &&
          session.id === agent.id && ctx.agents.get(agent.id) === agent &&
          coverage?.auditedRoot?.(agent)?.root === root.root && ctx.tools.get(definition.name, agent) === definition &&
          serviceIdentity(ctx.get('workingDirectory')) === serviceIdentity(wd) && wd.get(session) === cwd && !wd.host(session) &&
          serviceIdentity(ctx.get('approval')) === serviceIdentity(approval) &&
          serviceIdentity(agent.ctx.get('approval')) === serviceIdentity(approval) &&
          (approval.overrideOf(session) ?? approval.config?.policy) === 'ask' && !ctx.tools.checkGuards(exec)) return;
    } catch { /* Do not disclose a Host or guard error. */ }
    withdrawn.abort();
    throw new OpenCodeFailure('opencode_image_approval');
  };
  const refresh = () => { try { check(); } catch { /* sticky revocation */ } };
  let reason: string | undefined;
  let requestId: string | undefined;
  let confirmed = false;
  const off = [
    ctx.on('loader/volatile-update', refresh, { global: true }),
    ctx.on('tools/change', refresh, { global: true }),
    ctx.on('agent/disposed', ({ agent: lost }) => { if (lost === agent) withdrawn.abort(); }, { global: true }),
    ctx.on('session/event', (s, e) => {
      if (s !== session) return;
      if (e.type === 'approval/asked' && reason && e.data.reason === reason && e.data.toolName === definition.name &&
          e.data.callId === callId) {
        if (requestId) withdrawn.abort();
        requestId = e.data.id;
      }
      if (e.type === 'approval/decided' && requestId && e.data.id === requestId) confirmed = e.data.outcome === 'allowed-once';
      if (['approval/policy', 'workspace-root/change'].includes(e.type)) withdrawn.abort();
    }, { global: true }),
  ];
  const dispose = () => { for (const remove of off.splice(0)) remove(); withdrawn.abort(); };
  try {
    check();
    if (!Array.isArray(selection) || !selection.length || selection.length > (signed ? MAX_LOCAL_AGENT_IMAGES : 1) ||
        new Set(selection).size !== selection.length) throw new OpenCodeFailure('opencode_image_file');
    const files = selection.map(path => selectOpenCodePng(cwd, [path], stateDir));
    const names = files.map(file => basename(file.path));
    if (names.some(name => containsImage(brief, name))) throw new OpenCodeFailure('opencode_image_file');
    const listing = files.map(file => `“${file.path}” (${file.size} B)`).join(', ');
    reason = `Send ${files.length === 1 ? 'one PNG' : files.length + ' PNGs'} to ${model} via OpenCode${signed ? '' : ' ' + OPEN_CODE_VERSION} for this turn only? OpenCode and the provider may retain images and charges may apply. No folders or tools are shared.`;
    const result = await approval.request({ agent, toolName: definition.name, callId, signal, reason,
      displayReason: { en: `${reason} Selected project files: ${listing}.`,
        'zh-CN': `仅本轮通过 OpenCode 向 ${model} 发送项目内的 ${files.length} 张 PNG 吗？${listing}。OpenCode 和服务商可能留存图片，并可能产生费用。此次确认不共享目录或工具。` } });
    if (result !== 'allowed-once' || !confirmed) throw refused();
    check();
    const data = files.map(file => ({ mimeType: 'image/png', data: file.read() }));
    let used = false;
    const image: OpenCodeImage = {
      take(target) {
        if (used || model !== target) throw new OpenCodeFailure('opencode_image_approval');
        used = true;
        for (const file of files) file.recheck();
        check();
        return data;
      },
      echoes: text => names.some(name => containsImage(text, name)) || data.some(part => text.includes(part.data)),
    };
    return { image, dispose, check, submitted: () => used };
  } catch (error) {
    dispose();
    throw refused(error instanceof OpenCodeFailure ? error.code : 'opencode_image_approval');
  }
}
