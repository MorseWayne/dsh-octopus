import { isDeepStrictEqual } from 'node:util';
import { statSync } from 'node:fs';
import type { Context } from '@deepseek-ai/cordis';
import type { ToolRunContext } from '@deepseek-ai/dsh-tools';
import { PreparationRefused } from '../../core/dispatch-receipt.ts';
import type { LocalAgentRunEvidence, LocalAgentWorktreeInfo } from '../../core/local-agent-runs.ts';
import type { LocalAgentModelEntry, LocalAgentsConfig } from '../../core/local-agents.ts';
import { loginIntent, loginSignal } from '../engines/opencode/native-login.ts';
import { nativeLoginModel } from '../../core/opencode-login.ts';
import { resemblesNativeSecret } from '../../core/opencode-native-text.ts';
import { allowedOpenCodeModel, OpenCodeFailure } from '../../core/opencode.ts';
import type { LocalAgentRunTracker } from './local-agent-tracker.ts';
import type { LocalAgentRunner } from './local-agent-tools.ts';
import type { CompletedLocalTurn } from './local-agent-turn-driver.ts';
import { alpha4ToolsModule, serviceIdentity, type ReviewedCoverage } from './reviewed-coverage.ts';
import { applyEdit, checkEditSource, checkEditWorktree, createEditWorktree, editPath, readEditSource } from './opencode-worktree.ts';

const denied = () => new PreparationRefused('[opencode_denied] A new single-file edit requires the original local root tool call, worktree policy and one-time host approval.');
const fields = new Set(['agent', 'category', 'description', 'prompt', 'model', 'worktree', 'editPaths', 'run_in_background', 'constraints']);

export function editRequest(raw: Record<string, unknown>, config: LocalAgentsConfig) {
  const constraints = raw.constraints;
  if (raw.agent !== 'opencode' || raw.worktree !== true || !Array.isArray(raw.editPaths) || raw.editPaths.length !== 1 ||
      Object.keys(raw).some(key => !fields.has(key)) ||
      (constraints !== undefined && (!constraints || typeof constraints !== 'object' || Array.isArray(constraints) ||
        Object.entries(constraints).some(([k, v]) => !((k === 'writeMode' && v === 'worktree') || (k === 'requiresWorktree' && v === true))))) ||
      config.writePolicy !== 'worktree' || config.worktreeSetupCommand || config.worktreeSharedDirs?.length ||
      config.worktreeSyncUncommitted || !config.agents.opencode?.enabled) throw denied();
  return editPath(raw.editPaths[0]);
}

// Capture the native step before the first await. Losing the caller, local
// workspace, guarded definition, policy or approval service invalidates the turn.
export function captureEdit(ctx: Context, coverage: ReviewedCoverage | undefined, exec: ToolRunContext,
  stateDir: string | undefined, path: string, lifetime: AbortSignal, checkParent: (project: string) => void) {
  const { agent, definition, toolStep } = exec;
  const api = alpha4ToolsModule(ctx)?.('@deepseek-ai/dsh-tools/pipeline');
  if (!agent || !stateDir || !definition || !api || !toolStep || Object.getPrototypeOf(toolStep) !== api.ToolStep.prototype ||
      exec.parent || exec.environment || exec.rootCallId !== exec.callId || !exec.callId || typeof exec.token !== 'symbol' ||
      toolStep.agent !== agent || !toolStep.declares(definition)) throw denied();
  const root = coverage?.auditedRoot?.(agent);
  const wd = ctx.get('workingDirectory');
  const approval = ctx.get('approval');
  const sandbox = agent.ctx.get('sandboxPolicy');
  if (root?.kind !== 'native' || !wd || !approval?.request || !sandbox?.resolve) throw denied();
  const session = agent.session;
  const project = wd.get(session);
  const policy = sandbox.resolve({ session });
  if (!project || policy.sessionId !== agent.id || policy.workspaceRoot !== project ||
      (policy.mode !== 'workspace-write' && policy.mode !== 'danger-full-access')) throw denied();
  const binding = JSON.stringify(policy);
  const revoked = new AbortController();
  const signal = AbortSignal.any([lifetime, exec.signal, revoked.signal]);
  let login: LocalAgentModelEntry | undefined;
  let approved: string | undefined;
  const check = () => {
    try {
      if (login) loginSignal(login);
      signal.throwIfAborted();
      checkParent(project);
      if (agent.session === session && ctx.agents.get(agent.id) === agent && session.id === agent.id &&
          coverage?.auditedRoot?.(agent)?.root === root.root && ctx.tools.get(definition.name, agent) === definition &&
          toolStep.declares(definition) && !ctx.tools.checkGuards(exec) &&
          serviceIdentity(ctx.get('workingDirectory')) === serviceIdentity(wd) && wd.get(session) === project && !wd.environment(session) &&
          serviceIdentity(agent.ctx.get('sandboxPolicy')) === serviceIdentity(sandbox) && JSON.stringify(sandbox.resolve({ session })) === binding &&
          serviceIdentity(ctx.get('approval')) === serviceIdentity(approval) && serviceIdentity(agent.ctx.get('approval')) === serviceIdentity(approval) &&
          (approval.overrideOf(session) ?? approval.config.policy) === 'ask') return;
    } catch { /* A broken provider cannot confer authority. */ }
    revoked.abort();
    throw denied();
  };
  check();
  const source = readEditSource(project, stateDir, path);
  const refresh = () => { try { check(); } catch { revoked.abort(); } };
  const off = [
    ctx.on('agent/disposed', event => { if (event.agent === agent) revoked.abort(); }, { global: true }),
    ctx.on('session/event', (s, e) => {
      if (s === session && ['approval/policy', 'sandbox/mode', 'workspace-root/change'].includes(e.type)) revoked.abort();
    }, { global: true }),
    ctx.on('loader/volatile-update', refresh, { global: true }),
    ctx.on('tools/change', refresh, { global: true }),
  ];
  const dispose = () => { for (const remove of off.splice(0)) remove(); revoked.abort(); };
  const approve = async (model: string, row?: LocalAgentModelEntry) => {
    if (row && (row.id !== model || !nativeLoginModel(row) || resemblesNativeSecret(source.content))) throw denied();
    login = row;
    check();
    if (!login && !allowedOpenCodeModel(model)) throw denied();
    checkEditSource(source);
    const recipient = login ? `${model} via the current native OpenCode login (retained in OpenCode history)` : `anonymous ${model} via OpenCode Zen`;
    const via = login ? 'OpenCode 当前原生登录（会写入 OpenCode 历史）' : 'OpenCode Zen 免密';
    const reason = `Send ${project}/${path} at ${source.head} (${Buffer.byteLength(source.content)} bytes) and the task to ${recipient}? Allow the host to replace only this file once in a private Git worktree for review. No merge or project write.`;
    const outcome = await approval.request({ agent, toolName: definition.name, callId: exec.callId,
      signal: login ? AbortSignal.any([signal, loginSignal(login)]) : signal, reason,
      displayReason: { en: reason, 'zh-CN': `本轮通过 ${via}向 ${model} 发送任务和 ${project}/${path}（${source.head}，${Buffer.byteLength(source.content)} 字节），并允许宿主仅在专用 Git 工作树替换此文件一次，留待审阅？不会合并或写回项目。` } });
    if (outcome !== 'allowed-once') throw denied();
    check();
    checkEditSource(source);
    approved = model;
  };
  const claim = (model: string) => {
    check();
    if (approved !== model) throw denied();
    approved = undefined;
    return login;
  };
  return { agent, source, signal, check, approve, claim, dispose };
}

export async function executeEdit(grant: ReturnType<typeof captureEdit>, tracker: LocalAgentRunTracker,
  runner: LocalAgentRunner, runId: string, model: string, command: string, prompt: string, timeoutMs: number,
  runSignal: AbortSignal): Promise<CompletedLocalTurn> {
  const { agent, source } = grant;
  const login = grant.claim(model);
  const end = performance.now() + timeoutMs;
  const timer = AbortSignal.timeout(timeoutMs);
  const signal = AbortSignal.any([runSignal, grant.signal, timer]);
  let worktree: LocalAgentWorktreeInfo | undefined;
  const check = () => {
    runSignal.throwIfAborted();
    if (timer.aborted || performance.now() >= end) throw new OpenCodeFailure('opencode_timeout');
    grant.check();
    const current = tracker.get(runId, false);
    if (signal.aborted || !tracker.isLiveTurn(runId, 1) || current?.agent !== 'opencode' || current.sessionId !== agent.id ||
        current.cliModel !== model || current.accountId !== undefined || current.threadId || current.cancelRequested ||
        !isDeepStrictEqual(current.worktree, worktree) || current.cwd !== (worktree?.path ?? source.project)) throw denied();
  };
  const evidence: LocalAgentRunEvidence = { writeBoundary: 'worktree', approvalPolicy: 'review' };
  check();
  checkEditSource(source);
  const wt = createEditWorktree(source, runId);
  worktree = wt;
  tracker.updateMeta(runId, { cwd: wt.path, worktree: wt, evidence, readOnly: false });
  tracker.assertRunPersisted(runId);
  tracker.setPhase(runId, 'running', 'OpenCode · read-only single-file proposal');
  check();
  let submitted = false;
  const identity = statSync(wt.path, { bigint: true });
  const intent = login && loginIntent(login, false, { path: wt.path, dev: identity.dev, ino: identity.ino },
    check, { proposal: source.path });
  const instructions = 'Read-only. Return only JSON {"path":"' + source.path + '","content":"complete replacement text"} in that order. ' +
    'No markdown fences, tools, commands, or patches. UTF-8, at most 16 KiB. The host alone reviews and applies proposals.';
  // Do not publish native thread handles or raw proposal events as worker
  // output. Only a verified replacement below can produce a completion.
  const result = await runner({
    ...intent,
    agent: 'opencode', runId, ownerSessionId: agent.id, command, cliModel: model, turnIndex: 1,
    openCodeProposal: { path: source.path, sha256: source.sha256 },
    cwd: wt.path, inWorktree: false, allowWrite: false, requiresStrictReadOnly: true, signal, timeoutMs,
    systemInstructions: instructions, prompt: prompt + '\n\n' + instructions + '\nOriginal file as JSON string:\n' + JSON.stringify(source.content),
    checkOpenCodeTurn: () => {
      check();
      if (submitted) throw denied();
      checkEditWorktree(source.stateDir, runId, wt);
      checkEditSource(source);
      check();
      submitted = true;
    },
  });
  check();
  if (!submitted || result.policyDenials || result.resumedVia || result.changedFiles ||
      (login ? result.threadId || result.continuationMode : !result.threadId || result.continuationMode !== 'new_thread'))
    throw denied();
  if (login) evidence.openCodeGrant = { nativeLogin: true, skillSent: false, teamQueries: [] };
  const updated = applyEdit(source, runId, wt, result.response, check);
  evidence.changedFiles = [source.path];
  tracker.updateMeta(runId, { worktree: updated, evidence, ...(result.usage && { usage: result.usage }) });
  tracker.assertRunPersisted(runId);
  return { status: 'completed', runId, turn: 1, agent: 'opencode', model, readOnly: false, worktree: updated,
    durationMs: result.durationMs, evidence, response: `Verified host edit of ${source.path} in the private Git worktree. Review the diff or discard it. No merge or project write.` };
}
