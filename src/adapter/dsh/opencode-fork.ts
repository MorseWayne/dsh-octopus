import { createHash } from 'node:crypto';
import { realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Context } from '@deepseek-ai/cordis';
import type { ToolRunContext } from '@deepseek-ai/dsh-tools';
import { PreparationRefused } from '../../core/dispatch-receipt.ts';
import { allowedOpenCodeModel, OpenCodeFailure, openCodeMessage } from '../../core/opencode.ts';
import { sourceGeneration, type ForkSource } from '../engines/opencode/session-state.ts';
import type { OpenCodeFork } from '../engines/opencode/fork.ts';
import type { LocalAgentRunTracker } from './local-agent-tracker.ts';
import { VERIFIED_DSH, verifiedToolsModule, hostPackageSources, serviceIdentity, type HostToolCoverage } from './reviewed-coverage.ts';

const keys = new Set(['agent', 'fork_run_id', 'category', 'prompt', 'description', 'run_in_background']);
export function forkRequest(raw: Record<string, unknown>) {
  if (!Object.hasOwn(raw, 'fork_run_id')) return;
  if (raw.agent !== 'opencode' || typeof raw.fork_run_id !== 'string' || !/^lar-[a-f0-9]{12}$/.test(raw.fork_run_id) ||
      Object.keys(raw).some(key => !keys.has(key)))
    throw new PreparationRefused('fork_run_id requires explicit OpenCode, category, prompt and description. Only run_in_background is optional. Omit resume_run_id and all overrides.');
  return raw.fork_run_id;
}

const denied = () => new PreparationRefused('[opencode_denied] Forking history requires one-time host approval in the original native tool step. No history sent.');
const mismatch = () => new PreparationRefused(openCodeMessage('opencode_session_mismatch'));

function readSource(tracker: LocalAgentRunTracker, run: string, owner: string, cwd: string): ForkSource {
  const snapshot = tracker.get(run, false);
  if (!snapshot || snapshot.sessionId !== owner || snapshot.agent !== 'opencode' || snapshot.phase !== 'completed' ||
      !snapshot.turns || !Number.isSafeInteger(snapshot.turns) || snapshot.turns < 1 || !snapshot.threadId || snapshot.readOnly !== true || snapshot.worktree || snapshot.readPaths?.length ||
      snapshot.accountId !== undefined || snapshot.evidence?.accountId !== undefined ||
      snapshot.evidence?.writeBoundary !== 'read-only' || snapshot.evidence.threadId !== snapshot.threadId ||
      !allowedOpenCodeModel(snapshot.cliModel) || snapshot.model !== snapshot.cliModel ||
      snapshot.cwd !== cwd || !snapshot.cwdIdentity || snapshot.cancelRequested) throw mismatch();
  const turn = snapshot.turns;
  const result = tracker.turnResult(run, turn);
  if (result?.status !== 'completed' || !result.response?.trim() || result.accountId !== undefined ||
      result.evidence?.accountId !== undefined || result.evidence?.threadId !== snapshot.threadId ||
      result.evidence.writeBoundary !== 'read-only' || result.receipt?.source !== 'worker' ||
      result.receipt.acceptance === 'incomplete' || result.receipt.delivery === 'missing') throw mismatch();
  const stat = statSync(cwd, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isDirectory()) throw mismatch();
  const { dev, ino } = stat;
  if (snapshot.cwdIdentity !== dev + '/' + ino) throw mismatch();
  return { run, owner, turn, thread: snapshot.threadId, cwd: realpathSync.native(cwd),
    dev: String(dev), ino: String(ino), model: snapshot.cliModel,
    answerHash: createHash('sha256').update(result.response.trim()).digest('hex') };
}

/** The grant stays in memory, attached to one native call and one immutable
 * generation. Only the source run ID and turn belong in the child's receipt. */
export async function approveFork(ctx: Context, coverage: HostToolCoverage | undefined, exec: ToolRunContext,
  tracker: LocalAgentRunTracker, stateDir: string, run: string, lifetime: AbortSignal, permitted: () => boolean) {
  const { agent, definition, toolStep: step, callId } = exec;
  const pipeline = verifiedToolsModule(ctx)?.('@deepseek-ai/dsh-tools/pipeline');
  const approval = ctx.get('approval');
  const wd = ctx.get('workingDirectory');
  if (!agent || !step || !definition || !pipeline || Object.getPrototypeOf(step) !== pipeline.ToolStep.prototype ||
      !callId || exec.rootCallId !== callId || exec.parent || typeof exec.token !== 'symbol' ||
      step.agent !== agent || !step.declares(definition) || !wd || !approval?.request ||
      !hostPackageSources(ctx).some(require => {
        try {
          return require('@deepseek-ai/dsh-user-approval/package.json').version === VERIFIED_DSH &&
            Object.getPrototypeOf(approval) === require('@deepseek-ai/dsh-user-approval').ApprovalService.prototype;
        } catch { return false; }
      })) throw denied();
  const root = coverage?.auditedRoot?.(agent);
  if (root?.kind !== 'native') throw denied();
  const { session } = agent;
  const cwd = wd.get(session);
  const revoked = new AbortController();
  const signal = AbortSignal.any([exec.signal, lifetime, revoked.signal]);
  const guard = () => {
    try {
      if (!signal.aborted && permitted() && agent.session === session && session.id === agent.id &&
          ctx.agents.get(agent.id) === agent && coverage?.auditedRoot?.(agent)?.root === root.root &&
          ctx.tools.get(definition.name, agent) === definition && !ctx.tools.checkGuards(exec) &&
          serviceIdentity(ctx.get('workingDirectory')) === serviceIdentity(wd) && !wd.host(session) &&
          wd.get(session) === cwd && serviceIdentity(ctx.get('approval')) === serviceIdentity(approval) &&
          serviceIdentity(agent.ctx.get('approval')) === serviceIdentity(approval) &&
          (approval.overrideOf(session) ?? approval.config.policy) === 'ask') return;
    } catch { /* keep guard/provider errors private */ }
    revoked.abort();
    throw denied();
  };
  guard();
  const source = Object.freeze(readSource(tracker, run, String(agent.id), cwd));
  let directory: string;
  try { directory = join(realpathSync.native(stateDir), 'opencode'); }
  catch { throw mismatch(); }
  const generation = sourceGeneration(directory, source);
  const check = () => {
    guard();
    if (JSON.stringify(readSource(tracker, run, source.owner, cwd)) !== JSON.stringify(source) ||
        sourceGeneration(directory, source) !== generation) throw mismatch();
  };
  const refresh = () => { try { guard(); } catch { /* irrevocable */ } };
  const off = [
    ctx.on('agent/disposed', ({ agent: lost }) => { if (lost === agent) revoked.abort(); }, { global: true }),
    ctx.on('loader/volatile-update', refresh, { global: true }),
    ctx.on('tools/change', refresh, { global: true }),
    ctx.on('session/event', (s, e) => {
      if (s === session && ['approval/policy', 'workspace-root/change'].includes(e.type)) refresh();
    }, { global: true }),
  ];
  const dispose = () => { for (const remove of off.splice(0)) remove(); revoked.abort(); };
  try {
    const reason = `Fork ${run} through turn ${source.turn}? OpenCode Zen will resend the parent history, including any previously sent skills, tool results and private materials, to the original model ${source.model}. This cannot be recalled. No tool permissions transfer.`;
    const outcome = await approval.request({ agent, toolName: definition.name, callId, signal, reason,
      displayReason: { en: reason, 'zh-CN': `从 ${run} 第 ${source.turn} 轮分叉？OpenCode Zen 将把父会话历史（可能含已发送的技能正文、工具结果和私有资料）再次发送给原模型 ${source.model}。发送后无法撤回。本次不继承工具授权。` },
    }).catch(() => { throw denied(); });
    if (outcome !== 'allowed-once') throw denied();
    check();
    let used = false;
    const grant: OpenCodeFork = { root: directory, source, signal,
      check() {
        try { check(); }
        catch { throw new OpenCodeFailure('opencode_denied'); }
      },
      claim() {
        if (used) throw new OpenCodeFailure('opencode_denied');
        used = true;
        this.check();
      },
    };
    return { grant, dispose };
  } catch (error) { dispose(); throw error; }
}
