import { SessionBindings } from '../src/adapter/dsh/session-binding.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createVolatile } from '@deepseek-ai/cosmokit';
import { createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm';
import { SessionId } from '@deepseek-ai/dsh-session';
import { defineTool } from '@deepseek-ai/dsh-tools';
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline';
import { TeamRouter } from '../src/index.ts';
import {
  DEFAULT_MAX_EAGER_SCHEMA_BYTES,
  resolveEffectiveMcpToolPolicy,
} from '../src/core/agy-mcp-tool-policy.ts';
import { COORDINATOR_PRESET } from '../src/core/coordinator.ts';
import {
  APPROVED_PLAN_BRIEF_NAME,
  buildContextReuseGuidance,
  buildDelegatedContextBlock,
  parseBriefRefs,
  parseContextFromRuns,
  parseFocusFiles,
  parseInlineContext,
  parseInspectRunId,
  redactDelegatedText,
  validateBriefName,
} from '../src/core/delegation-context.ts';
import { buildHandoffPrompt } from '../src/core/diff-annotations.ts';
import { isUnshareableHostTool } from '../src/core/host-tool-policy.ts';
import { createDefaultLocalAgentsConfig, DEFAULT_LOCAL_EXECUTION } from '../src/core/local-agents.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import * as coordinatorPreset from '../src/adapter/dsh/coordinator-preset.ts';
import { LocalAgentDiscovery } from '../src/adapter/dsh/local-agent-discovery.ts';
import type { LocalAgentExecutionRequest } from '../src/adapter/dsh/local-agent-executor.ts';
import { coldRecoveryPrompt } from '../src/adapter/dsh/local-agent-inputs.ts';
import { prepareMcpDeclarations } from '../src/adapter/engines/agy/mcp/server.ts';
import { sessionMcpPolicy } from '../src/adapter/engines/agy/mcp/session-policy.ts';
import { buildDelegatedBwrapMaskArgs } from '../src/adapter/sandbox/bwrap-masks.ts';
import {
  isSessionContextPath,
  isWithinAdditionalReadRoots,
  validateExplicitReadPaths,
} from '../src/adapter/sandbox/path-policy.ts';
import { bindTurnDelegatedContext, extractParentSessionMessages, openTurnContext, resolveTurnDelegatedContext } from '../src/adapter/dsh/delegation-context.ts';
import { SessionContextStore } from '../src/adapter/dsh/session-context-store.ts';
import { NativeHarness } from './helpers.ts';

function initGitRepo(dir: string): void {
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' });
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', 'auth.ts'), 'export function login() { return true; }\n');
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' });
}

test('pure delegation-context validation, redaction, budgeting, and unmerged worktree warnings', () => {
  assert.equal(validateBriefName('approved-plan.md'), 'approved-plan.md');
  assert.equal(validateBriefName('  auth_spec-v2.txt '), 'auth_spec-v2.txt');
  for (const bad of ['', '../escape.md', 'a/b.md', '.hidden.md', '.env', 'index.json', 'a'.repeat(65)]) {
    assert.throws(() => validateBriefName(bad), /Brief name/, bad);
  }

  assert.deepEqual(parseFocusFiles(['./src/auth.ts:10-40', 'src\\api.ts:5', 'src/auth.ts:10-40']), [
    'src/auth.ts:10-40',
    'src/api.ts:5',
  ]);
  for (const bad of [['/etc/passwd'], ['../secret.ts'], ['src/.env'], ['.git/config'], ['src/a.ts:50-10'], ['src/a.ts:0']]) {
    assert.throws(() => parseFocusFiles(bad), /focus_files/, JSON.stringify(bad));
  }

  assert.deepEqual(
    parseContextFromRuns(['lar-0123456789ab', 'lar-0123456789ab:2', 'lar-0123456789ab']),
    [{ runId: 'lar-0123456789ab' }, { runId: 'lar-0123456789ab', turn: 2 }],
  );
  assert.throws(() => parseContextFromRuns(['bad-id']), /context_from_runs/);
  assert.throws(() => parseContextFromRuns(['lar-0123456789ab:0']), /context_from_runs/);

  assert.equal(parseInspectRunId(' lar-0123456789ab '), 'lar-0123456789ab');
  assert.throws(() => parseInspectRunId('lar-short'), /inspect_run_id/);
  assert.equal(parseInlineContext('   '), undefined);

  const redacted = redactDelegatedText(
    'Authorization: Bearer supersecret123456\nkey=sk-1234567890abcdefghij\nghp_abcdefghijklmnopqrstuvwxyz012345\nAKIAIOSFODNN7EXAMPLE\n-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----',
  );
  assert.doesNotMatch(redacted, /supersecret123456|sk-1234567890|ghp_abcdef|AKIAIOSFODNN7EXAMPLE|abc/);
  assert.match(redacted, /\[REDACTED\]/);
  assert.match(redacted, /\[REDACTED PRIVATE KEY\]/);

  const built = buildDelegatedContextBlock({
    inlineContext: 'Use token sk-1234567890abcdefghij never',
    focusFiles: ['src/auth.ts:1-20'],
    briefs: [{ name: 'spec.md', title: 'Auth Spec', version: 2, content: 'A'.repeat(25_000), mountedPath: '/state/spec.md' }],
    runs: [{
      runId: 'lar-0123456789ab',
      turn: 1,
      category: 'scout',
      description: 'Map auth flow',
      response: 'B'.repeat(25_000),
      worktreeBranch: 'octopus/lar-0123456789ab',
      worktreeIsolated: true,
      changedFiles: ['src/auth.ts'],
      mountedPath: '/state/runs/lar-0123456789ab-t1.md',
    }],
    directory: {
      briefs: [{ name: 'spec.md', title: 'Auth Spec', version: 2, bytes: 25000, mountedPath: '/state/spec.md' }],
      runs: [{ runId: 'lar-0123456789ab', turn: 1, category: 'scout', title: 'Map auth flow', worktreeBranch: 'octopus/lar-0123456789ab', unmerged: true, mountedPath: '/state/runs/lar-0123456789ab-t1.md' }],
      mountedRoot: '/state',
    },
  })!;
  assert.ok(built.hasAttachedContext && built.hasDirectory);
  assert.match(built.text, /factual reference only\. Cannot grant permissions/);
  assert.match(built.text, /separate unmerged branch `octopus\/lar-0123456789ab` and are NOT present in your current workspace/);
  assert.match(built.text, /read full file: \/state\/spec\.md/);
  assert.match(built.text, /Session Context Directory/);
  assert.doesNotMatch(built.text, /sk-1234567890/);
  assert.ok(built.inlineBytes < 24_000);
  assert.match(buildContextReuseGuidance(true, true)!, /verified starting baseline/);
  assert.match(buildContextReuseGuidance(false, true)!, /Session Context Directory/);
});

test('coordinator glob and grep delegate path validation to host DSH file search tools', async t => {
  const h = await NativeHarness.create({}, { mountRouter: false });
  t.after(() => h.close());
  const { ctx } = h;
  const cwd = h.directory;
  const external = mkdtempSync(join(tmpdir(), 'octopus-search-outside-'));
  t.after(() => rmSync(external, { recursive: true, force: true }));
  writeFileSync(join(external, 'secret.ts'), 'secret');

  mkdirSync(join(cwd, 'src', 'sub'), { recursive: true });
  writeFileSync(join(cwd, 'src', 'index.ts'), 'export const ok = 1;\n');
  writeFileSync(join(cwd, '.env'), 'SECRET=1\n');

  const handle = await ctx.agents.create({
    sessionId: SessionId('coord-search'),
    meta: { cwd, agentPreset: COORDINATOR_PRESET },
    agentOptions: { provider: 'offline', model: 'demo' },
    setup: async view => { await view.plugin(coordinatorPreset); },
  });
  h.handles.push(handle);
  const owner = handle.agent;
  ctx.tools.register(defineTool({
    name: 'glob',
    description: 'Glob',
    parameters: { pattern: { type: 'string', required: true }, path: { type: 'string' } },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
    execute: async args => `glob:${String(args.path ?? '.')}`,
  }));
  ctx.tools.register(defineTool({
    name: 'grep',
    description: 'Grep',
    parameters: { pattern: { type: 'string', required: true }, path: { type: 'string' }, include: { type: 'string' } },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
    execute: async args => `grep:${String(args.path ?? '.')}`,
  }));
  const toolStep = ToolStep.capture(ctx.tools, owner);
  assert.ok(toolStep.declarations.some(d => d.name === 'glob'));
  assert.ok(toolStep.declarations.some(d => d.name === 'grep'));

  const batch = await ctx.tools.execute({
    agent: owner,
    signal: h.signals.signal,
    toolStep,
    calls: [
      { type: 'tool-call', id: ToolCallId('g1'), name: 'glob', arguments: JSON.stringify({ pattern: '*.ts', path: 'src' }) },
      { type: 'tool-call', id: ToolCallId('g2'), name: 'glob', arguments: JSON.stringify({ pattern: '*', path: external }) },
      { type: 'tool-call', id: ToolCallId('r1'), name: 'grep', arguments: JSON.stringify({ pattern: 'ok', path: 'src/index.ts' }) },
      { type: 'tool-call', id: ToolCallId('r2'), name: 'grep', arguments: JSON.stringify({ pattern: 'SECRET', path: '.env' }) },
    ],
  });
  for (const item of batch.results) {
    assert.equal(item.result.isError, false);
  }
});

async function createContextFixture(t: TestContext, opts: { gitRepo?: boolean; mountable?: boolean | 'dsh'; inspect?: (req: LocalAgentExecutionRequest) => void } = {}) {
  const h = await NativeHarness.create({}, { mountRouter: false });
  t.after(() => h.close());
  if (opts.gitRepo) initGitRepo(h.directory);

  const selected = new WeakSet<object>();
  let planning = false;
  h.ctx.provide('agentPresets', {
    composedPreset: (view: object) => selected.has(view) ? COORDINATOR_PRESET : 'standard',
    presetForSession: () => null,
    serviceFor: () => ({ get: () => ({ active: planning }) }),
  });
  h.ctx.provide('sandboxPolicy', {
    resolve: ({ session }: { session: { id: string } }) => ({
      sessionId: session.id,
      mode: 'workspace-write',
      workspaceRoot: h.directory,
    }),
  });

  const cfg = createDefaultRoutingConfig();
  cfg.localAgents = createDefaultLocalAgentsConfig();
  cfg.localAgents.writePolicy = 'worktree';
  cfg.localAgents.agents.agy.enabled = false;
  cfg.localAgents.agents.opencode = { enabled: false };
  cfg.builtins.scout = { enabled: true };

  if (opts.mountable === 'dsh') {
    h.ctx.provide('sandbox', { confine: async () => { throw new Error('Unexpected process launch'); } } as never);
  }

  const captured: LocalAgentExecutionRequest[] = [];
  const stateDir = mkdtempSync(join(tmpdir(), 'octopus-ctx-state-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));

  const router = new TeamRouter(
    h.ctx,
    { routing: createVolatile(cfg), stateDir, localAgentExecution: DEFAULT_LOCAL_EXECUTION } as never,
    {
      localAgentRunner: async req => {
        captured.push(req);
        opts.inspect?.(req);
        if (req.allowWrite && req.inWorktree) {
          writeFileSync(join(req.cwd, 'src', 'auth.ts'), 'export function login() { return "fixed"; }\n');
        }
        return {
          response: `Done in ${req.cwd} (turn ${req.turnIndex})`,
          durationMs: 12,
          threadId: req.resumeThreadId ?? `th-${captured.length}`,
        };
      },
    },
  );
  const adapter = router.localAgents.adapterRegistry.get('codex');
  t.mock.method(adapter, 'probe', async () => ({
    id: 'codex', label: 'Codex', enabled: true, available: true, command: '/usr/bin/codex',
    models: [{ id: 'gpt-5.4', label: 'GPT-5.4', efforts: ['medium', 'high'] }], probedAt: Date.now(),
  }));
  if (opts.mountable !== 'dsh') {
    const baseManifest = adapter.manifest;
    Object.defineProperty(adapter, 'manifest', {
      configurable: true,
      get: () => ({ ...baseManifest, supportsAdditionalReadRoots: opts.mountable === true }),
    });
  }
  await router.start();
  t.after(() => router.stop());

  const makeCoord = async (id: string) => {
    const handle = await h.ctx.agents.create({
      sessionId: SessionId(id),
      meta: { cwd: h.directory, agentPreset: COORDINATOR_PRESET },
      agentOptions: { provider: 'offline', model: 'demo' },
      setup: async view => { selected.add(view); await view.plugin(coordinatorPreset); },
    });
    h.handles.push(handle);
    return handle.agent;
  };
  const owner = await makeCoord('coord-a');
  const other = await makeCoord('coord-b');

  const waitTurn = async (runId: string, turn: number) => {
    if (router.localAgents.tracker.turnResult(runId, turn)) return;
    await new Promise<void>(resolve => {
      const off = router.localAgents.tracker.subscribe(() => {
        if (router.localAgents.tracker.turnResult(runId, turn)) {
          off();
          resolve();
        }
      });
    });
  };

  return {
    h,
    router,
    owner,
    other,
    stateDir,
    captured,
    waitTurn,
    setPlanning: (v: boolean) => { planning = v; },
  };
}

test('end-to-end briefs, Plan auto-archive, progressive disclosure directory, context_from_runs, inspect_run_id, S5 isolation, and AGY MCP budget', async t => {
  let bwrapArgs: readonly string[] = [];
  const { h, router, owner, other, stateDir, captured, waitTurn, setPlanning } = await createContextFixture(t, {
    gitRepo: true, mountable: true,
    inspect(req) {
      if (!req.prompt.includes('Fix login() return value.')) return;
      const view = req.additionalReadRoots!.find(path => isSessionContextPath(path, stateDir))!;
      assert.ok(view && view !== router.localAgents.sessionContext.sessionRootPath(String(owner.id)));
      assert.equal(isWithinAdditionalReadRoots(join(view, 'briefs', 'auth-spec.md'), req.cwd, req.additionalReadRoots, stateDir), true);
      assert.equal(existsSync(join(view, 'index.json')), false);
      bwrapArgs = buildDelegatedBwrapMaskArgs({
        mode: 'read-only', workspaceRoot: req.cwd, stateDir, additionalReadRoots: req.additionalReadRoots!, hostHome: stateDir,
      });
    },
  });

  // 0) Host tool policy blocks subagents from mutating session briefs.
  assert.equal(isUnshareableHostTool('local_agent_brief'), true);

  // 1) Plan Mode auto-archives approved plans via `tools/result` without modifying the Git repo.
  setPlanning(true);
  h.ctx.tools.register(defineTool({
    name: 'exit_plan_mode',
    description: 'Exit plan mode',
    parameters: { plan: { type: 'string', required: true } },
    output: { schema: { type: 'json' }, render: (_a, v) => [{ type: 'text', text: JSON.stringify(v) }] },
    execute: async args => {
      if (String(args.plan).includes('REJECT')) throw new Error('keep planning');
      return { approved: true };
    },
  }));
  const planStep = ToolStep.capture(h.ctx.tools, owner);
  await h.ctx.tools.execute({
    agent: owner,
    signal: h.signals.signal,
    toolStep: planStep,
    calls: [{ type: 'tool-call', id: ToolCallId('p-rej'), name: 'exit_plan_mode', arguments: JSON.stringify({ plan: '# REJECT\nNo' }) }],
  });
  assert.equal(router.localAgents.sessionContext.readBrief(String(owner.id), APPROVED_PLAN_BRIEF_NAME), undefined);

  await h.ctx.tools.execute({
    agent: owner,
    signal: h.signals.signal,
    toolStep: planStep,
    calls: [{ type: 'tool-call', id: ToolCallId('p-ok'), name: 'exit_plan_mode', arguments: JSON.stringify({ plan: '# Auth Concurrency Plan\nFix src/auth.ts:1 and verify.' }) }],
  });
  const archivedPlan = router.localAgents.sessionContext.readBrief(String(owner.id), APPROVED_PLAN_BRIEF_NAME);
  assert.ok(archivedPlan);
  assert.equal(archivedPlan.title, 'Auth Concurrency Plan');
  assert.equal(archivedPlan.source, 'plan-mode');

  // 2) `local_agent_brief` works in Plan Mode, redacts credentials, isolates sessions, and keeps git status clean.
  const written = await h.tool<{ ok: true; version: number }>(owner, 'local_agent_brief', {
    action: 'write',
    name: 'auth-spec.md',
    content: '# Auth Spec\nNever expose Bearer secret-token-value-12345.\nTarget: src/auth.ts',
  });
  assert.equal(written.ok, true);
  assert.equal(written.version, 1);
  const readBack = await h.tool<{ content: string }>(owner, 'local_agent_brief', { action: 'read', name: 'auth-spec.md' });
  assert.doesNotMatch(readBack.content, /secret-token-value-12345/);
  assert.match(readBack.content, /\[REDACTED\]/);
  assert.equal(execFileSync('git', ['status', '--short'], { cwd: h.directory, encoding: 'utf8' }).trim(), '');

  // Cross-session S5: `other` cannot see `owner`'s briefs.
  const otherList = await h.tool<{ briefs: unknown[] }>(other, 'local_agent_brief', { action: 'list' });
  assert.equal(otherList.briefs.length, 0);
  await assert.rejects(h.tool(other, 'local_agent_brief', { action: 'read', name: 'auth-spec.md' }), /not found/);

  // 3) Run read-only scout in Plan Mode, then exit Plan Mode and run implementation worktree with full context.
  const scout = await h.tool<{ runId: string; turn: number }>(owner, 'local_agent_delegate', {
    category: 'scout',
    description: 'Scout auth flow',
    prompt: 'Map src/auth.ts',
    worktree: false,
  });
  await waitTurn(scout.runId, 1);

  // Even without explicit briefs/context_from_runs, scout saw the progressive-disclosure directory (titles only, no body).
  assert.match(captured[0]!.prompt, /Session Context Directory/);
  assert.match(captured[0]!.prompt, /approved-plan\.md/);
  assert.doesNotMatch(captured[0]!.prompt, /Fix src\/auth\.ts:1 and verify\./);
  assert.equal(captured[0]!.systemInstructions ?? '', '');

  setPlanning(false);
  const impl = await h.tool<{ runId: string; turn: number }>(owner, 'local_agent_delegate', {
    category: 'deep',
    description: 'Implement auth fix',
    prompt: 'Fix login() return value.',
    worktree: true,
    context: 'User confirmed login() should return "fixed".',
    focus_files: ['src/auth.ts:1'],
    briefs: ['approved-plan.md', 'auth-spec.md'],
    context_from_runs: [scout.runId],
  });
  await waitTurn(impl.runId, 1);

  const implReq = captured[1]!;
  assert.match(implReq.prompt, /Context reuse: treat the attached \[Delegated Context\]/);
  assert.match(implReq.prompt, /User confirmed login\(\) should return "fixed"/);
  assert.match(implReq.prompt, /src\/auth\.ts:1/);
  assert.match(implReq.prompt, /Auth Concurrency Plan/);
  assert.match(implReq.prompt, new RegExp(`Upstream Run \`${scout.runId}:1\``));
  assert.equal(implReq.systemInstructions ?? '', '', 'Delegated context must NEVER enter systemInstructions / developerInstructions');
  const sessionCtxRoot = router.localAgents.sessionContext.sessionRootPath(String(owner.id))!;
  const view = implReq.additionalReadRoots?.find(root => isSessionContextPath(root, stateDir));
  assert.ok(view && view !== sessionCtxRoot && implReq.prompt.includes(view));
  assert.equal(existsSync(view), false);

  // Task card prompt stays clean; metadata & status transcript record context summary.
  const implSnap = router.localAgents.tracker.get(impl.runId, true)!;
  assert.equal(implSnap.prompt, 'Fix login() return value.');
  assert.deepEqual(implSnap.delegatedContext?.briefs, ['approved-plan.md', 'auth-spec.md']);
  assert.deepEqual(implSnap.delegatedContext?.fromRuns, [`${scout.runId}:1`]);
  assert.ok(implSnap.transcript?.some(item => item.kind === 'status' && item.id === 'delegated-context-t1'));

  // Cold recovery and UI handoff preserve delegated context metadata.
  const cold = await coldRecoveryPrompt(implSnap, 2, 'partial', 'finish');
  assert.match(cold, /Preserved delegation context:/);
  assert.match(cold, /approved-plan\.md/);
  const handoff = buildHandoffPrompt({
    sourceAgentLabel: 'Codex',
    category: 'deep',
    description: implSnap.description,
    originalPrompt: implSnap.prompt,
    delegatedContext: 'Referenced session briefs: approved-plan.md',
  });
  assert.match(handoff, /Preserved delegation context/);

  // 4) Unmerged worktree isolation warning when another run cites `impl` without inspecting its worktree.
  const sibling = await h.tool<{ runId: string }>(owner, 'local_agent_delegate', {
    category: 'scout',
    description: 'Follow-up check',
    prompt: 'Analyze implications.',
    worktree: false,
    context_from_runs: [impl.runId],
  });
  await waitTurn(sibling.runId, 1);
  assert.match(captured[2]!.prompt, /separate unmerged branch.*NOT present in your current workspace/);

  // 5) `inspect_run_id`: strict read-only inspection directly inside the active unmerged worktree (works in Plan Mode too!).
  await assert.rejects(
    h.tool(owner, 'local_agent_delegate', {
      category: 'code-review',
      description: 'Bad write inspect',
      prompt: 'Review',
      worktree: true,
      inspect_run_id: impl.runId,
    }),
    /inspect_run_id is read-only/,
  );
  await assert.rejects(
    h.tool(other, 'local_agent_delegate', {
      category: 'code-review',
      description: 'Cross-session inspect',
      prompt: 'Review',
      worktree: false,
      inspect_run_id: impl.runId,
    }),
    /not found in this session/,
  );
  await assert.rejects(
    h.tool(other, 'local_agent_delegate', {
      category: 'scout',
      description: 'Cross-session upstream ref',
      prompt: 'Steal context',
      worktree: false,
      context_from_runs: [scout.runId],
    }),
    /not found in this session/,
  );

  setPlanning(true);
  const review = await h.tool<{ runId: string }>(owner, 'local_agent_delegate', {
    category: 'code-review',
    description: 'Review auth worktree',
    prompt: 'Review the fix against the plan.',
    worktree: false,
    inspect_run_id: impl.runId,
    briefs: ['approved-plan.md'],
    context_from_runs: [impl.runId],
  });
  await waitTurn(review.runId, 1);
  const reviewReq = captured[3]!;
  assert.equal(reviewReq.allowWrite, false);
  assert.equal(reviewReq.cwd, implSnap.worktree!.path);
  assert.match(reviewReq.prompt, /### Inspected Worktree \(READ-ONLY\)/);
  assert.match(reviewReq.prompt, /src\/auth\.ts/);
  assert.doesNotMatch(reviewReq.prompt, /NOT present in your current workspace/);
  setPlanning(false);

  // 6) Warm resume with `context_from_runs` delivers review findings straight back into the implementation worktree.
  const fixTurn2 = await h.tool<{ runId: string; turn: number }>(owner, 'local_agent_delegate', {
    resume_run_id: impl.runId,
    prompt: 'Address review findings.',
    context_from_runs: [review.runId],
  });
  assert.equal(fixTurn2.turn, 2);
  await waitTurn(impl.runId, 2);
  assert.match(captured[4]!.prompt, new RegExp(`Upstream Run \`${review.runId}:1\``));

  // 7) Caller-supplied `read_paths` cannot target `<stateDir>/session-context`, and bwrap masks isolate sibling sessions.
  const otherBrief = router.localAgents.sessionContext.writeBrief(String(other.id), 'secret-b.md', '# Secret B\nConfidential');
  assert.equal(otherBrief.name, 'secret-b.md');
  const otherSessionRoot = router.localAgents.sessionContext.sessionRootPath(String(other.id))!;
  assert.equal(isSessionContextPath(otherSessionRoot, stateDir), true);
  assert.throws(() => validateExplicitReadPaths([otherSessionRoot], h.directory, stateDir), /protected/);

  const ctxContainer = join(stateDir, 'session-context');
  const tmpfsIdx = bwrapArgs.indexOf(ctxContainer);
  assert.ok(tmpfsIdx >= 1 && bwrapArgs[tmpfsIdx - 1] === '--tmpfs', 'session-context container must be shadowed with --tmpfs');
  assert.equal(bwrapArgs[bwrapArgs.indexOf(view) - 1], '--ro-bind');
  assert.equal(bwrapArgs.includes(sessionCtxRoot), false);
  assert.equal(bwrapArgs.includes(otherSessionRoot), false, 'sibling session context dir must never be exposed');
  assert.ok(existsSync(join(sessionCtxRoot, 'briefs', 'auth-spec.md')));
  assert.equal(existsSync(join(sessionCtxRoot, 'runs', `${scout.runId}-t1.md`)), false);

  await h.ctx.tools.execute({
    agent: owner, signal: h.signals.signal, toolStep: planStep,
    calls: [{ type: 'tool-call', id: ToolCallId('p-huge'), name: 'exit_plan_mode',
      arguments: JSON.stringify({ plan: '# Oversize\n' + '计'.repeat(10000) }) }],
  });
  const incomplete = new SessionContextStore(stateDir, id => new SessionBindings(h.ctx).namespace(id)).readBrief(String(owner.id), APPROVED_PLAN_BRIEF_NAME)!;
  assert.equal(incomplete.incomplete, true);
  assert.match(incomplete.title, /incomplete/i);
  assert.match(incomplete.content, /split/i);
  assert.doesNotMatch(incomplete.content, /Auth Concurrency Plan/);
  await assert.rejects(h.tool(owner, 'local_agent_delegate', {
    prompt: 'Use plan', briefs: [APPROVED_PLAN_BRIEF_NAME],
  }), /incomplete.*split/i);

  // 8) Hard guard: AGY coordinator eager MCP declarations stay under 20 KB without triggering compaction.
  for (const name of ['read', 'glob', 'grep', 'bash', 'ask_user_question', 'todo_write']) {
    if (!h.ctx.tools.get(name, owner)) {
      h.ctx.tools.register(defineTool({
        name,
        description: `Host ${name} tool for coordinator budget test.`,
        parameters: {
          ...(name === 'read' ? { file_path: { type: 'string', required: true }, offset: { type: 'integer' }, limit: { type: 'integer' } } : {}),
          ...(name === 'glob' ? { pattern: { type: 'string', required: true }, path: { type: 'string' } } : {}),
          ...(name === 'grep' ? { pattern: { type: 'string', required: true }, path: { type: 'string' }, include: { type: 'string' } } : {}),
          ...(name === 'bash' ? { command: { type: 'string', required: true } } : {}),
        },
        output: { schema: { type: 'string' }, render: () => [] },
        execute: async () => 'ok',
      }));
    }
  }
  const schemas = ToolStep.capture(h.ctx.tools, owner).declarations.map(tool => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.parameters,
  }));
  const mcp = prepareMcpDeclarations(schemas, sessionMcpPolicy(resolveEffectiveMcpToolPolicy(), true));
  assert.equal(
    mcp.budgeted.compacted,
    false,
    `Coordinator eager MCP schemas must not compact (original=${mcp.budgeted.originalEstimatedBytes}, final=${mcp.budgeted.finalEstimatedBytes})`,
  );
  assert.ok(
    mcp.budgeted.finalEstimatedBytes < DEFAULT_MAX_EAGER_SCHEMA_BYTES,
    `Coordinator eager MCP bytes (${mcp.budgeted.finalEstimatedBytes}) must stay below ${DEFAULT_MAX_EAGER_SCHEMA_BYTES}`,
  );
  const resultSchema = mcp.budgeted.tools.find(tool => tool.name === 'local_agent_result')!.inputSchema;
  const { properties } = JSON.parse(JSON.stringify(resultSchema));
  assert.equal(properties.include_history.type, 'boolean');
  assert.equal(properties.include_archived.type, 'boolean');
  assert.ok(mcp.eager.some(tool => tool.name === 'local_agent_brief'));
  assert.ok(mcp.eager.some(tool => tool.name === 'glob'));
  assert.ok(mcp.eager.some(tool => tool.name === 'grep'));
});

test('Phase 3: main-session conversation auto-projection and bidirectional ask_coordinator -> wakeup -> resume_run_id loop', async t => {
  const h = await NativeHarness.create({}, { mountRouter: false });
  t.after(() => h.close());
  initGitRepo(h.directory);

  const selected = new WeakSet<object>();
  h.ctx.provide('agentPresets', {
    composedPreset: (view: object) => selected.has(view) ? COORDINATOR_PRESET : 'standard',
    presetForSession: () => null,
    serviceFor: () => ({ get: () => ({ active: false }) }),
  });
  h.ctx.provide('sandboxPolicy', {
    resolve: ({ session }: { session: { id: string } }) => ({
      sessionId: session.id,
      mode: 'workspace-write',
      workspaceRoot: h.directory,
    }),
  });

  // Register a standard read-only helper tool so the per-turn capability bridge attaches with ask_coordinator.
  h.ctx.tools.register(defineTool({
    name: 'web_fetch',
    description: 'Fetch a public URL read-only',
    parameters: { url: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
    execute: async args => `fetched:${String(args.url)}`,
  }));

  const cfg = createDefaultRoutingConfig();
  cfg.localAgents = createDefaultLocalAgentsConfig();
  cfg.localAgents.writePolicy = 'worktree';
  cfg.localAgents.agents.agy.enabled = false;
  cfg.localAgents.agents.opencode = { enabled: false };

  const discovery = new LocalAgentDiscovery({
    probeFn: async id => ({
      id,
      label: id === 'codex' ? 'Codex' : id,
      enabled: id === 'codex',
      available: id === 'codex',
      ...(id === 'codex' ? { command: '/usr/bin/codex' } : {}),
      models: id === 'codex' ? [{ id: 'gpt-5.4', label: 'GPT-5.4', efforts: ['medium', 'high'] }] : [],
      probedAt: Date.now(),
    }),
  });

  const captured: LocalAgentExecutionRequest[] = [];
  const stateDir = mkdtempSync(join(tmpdir(), 'octopus-phase3-state-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));

  const router = new TeamRouter(
    h.ctx,
    { routing: createVolatile(cfg), stateDir, localAgentExecution: DEFAULT_LOCAL_EXECUTION } as never,
    {
      localAgentDiscovery: discovery,
      localAgentRunner: async req => {
        captured.push(req);
        if ((req.turnIndex ?? 1) === 1 && req.capabilityBridge) {
          const mcpSpec = req.capabilityBridge.toAcpMcpServer({ preferHttp: true });
          assert.equal(mcpSpec.type, 'http');
          if (mcpSpec.type === 'http') {
            const headers: Record<string, string> = { 'Content-Type': 'application/json' };
            for (const item of mcpSpec.headers) headers[item.name] = item.value;
            const listRes = await fetch(mcpSpec.url, {
              method: 'POST',
              headers,
              body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
            });
            const listed = await listRes.json() as { result: { tools: Array<{ name: string }> } };
            assert.ok(listed.result.tools.some(tool => tool.name === 'ask_coordinator'));

            const askRes = await fetch(mcpSpec.url, {
              method: 'POST',
              headers,
              body: JSON.stringify({
                jsonrpc: '2.0',
                id: 2,
                method: 'tools/call',
                params: {
                  name: 'ask_coordinator',
                  arguments: {
                    question: 'Should login() return a JWT or an HttpOnly cookie session?',
                    options: ['JWT (15m)', 'HttpOnly cookie'],
                    context: 'Both patterns exist in legacy callers.',
                  },
                },
              }),
            });
            const askJson = await askRes.json() as { result: { isError: boolean; content: Array<{ text: string }> } };
            assert.equal(askJson.result.isError, false);
            assert.match(askJson.result.content[0]!.text, /Question recorded/);
          }
          return {
            response: 'Paused awaiting coordinator decision on token format.',
            durationMs: 15,
            threadId: 'th-ask-1',
          };
        }
        return {
          response: `Completed with coordinator guidance on turn ${req.turnIndex}`,
          durationMs: 18,
          threadId: req.resumeThreadId ?? 'th-ask-1',
        };
      },
    },
  );
  {
    const codexAdapter = router.localAgents.adapterRegistry.get('codex');
    const baseManifest = codexAdapter.manifest;
    Object.defineProperty(codexAdapter, 'manifest', {
      configurable: true,
      get: () => ({ ...baseManifest, supportsAdditionalReadRoots: false }),
    });
  }
  await router.start();
  t.after(() => router.stop());

  const makeCoord = async (id: string) => {
    const handle = await h.ctx.agents.create({
      sessionId: SessionId(id),
      meta: { cwd: h.directory, agentPreset: COORDINATOR_PRESET },
      agentOptions: { provider: 'offline', model: 'strong' },
      setup: async view => { selected.add(view); await view.plugin(coordinatorPreset); },
    });
    h.handles.push(handle);
    return handle.agent;
  };
  const owner = await makeCoord('coord-phase3-a');
  const other = await makeCoord('coord-phase3-b');

  // 1) Simulate a real user conversation in the main DSH coordinator session (including a credential that must be redacted).
  owner.followup(createUserMessage({
    content: [{ type: 'text', text: 'Refactor login() in src/auth.ts without breaking legacy callers. Never leak sk-live-secret-token-9999999999.' }],
    source: { kind: 'user' },
  }));
  await h.idle(owner);
  const requestsBeforeDelegate = h.requests(owner).length;

  // Unsupported adapters receive the redacted conversation inline, without an inaccessible overview path.
  const delegated = await h.tool<{ runId: string; turn: number }>(owner, 'local_agent_delegate', {
    prompt: 'Update login() in src/auth.ts.',
  });

  // Wait for Turn 1 to settle AND wake up the idle coordinator with the question notice.
  await new Promise<void>(resolve => {
    if (router.localAgents.tracker.turnResult(delegated.runId, 1)) { resolve(); return; }
    const off = router.localAgents.tracker.subscribe(() => {
      if (router.localAgents.tracker.turnResult(delegated.runId, 1)) { off(); resolve(); }
    });
  });
  await h.idle(owner);

  // Verify automatic main-session context projection & credential redaction on Turn 1.
  const turn1Req = captured[0]!;
  assert.match(turn1Req.prompt, /### Main Session Context \(auto-shared from coordinator\)/);
  assert.match(turn1Req.prompt, /Refactor login\(\) in src\/auth\.ts without breaking legacy callers/);
  assert.doesNotMatch(turn1Req.prompt, /sk-live-secret-token-9999999999/);
  const ownerCtxRoot = router.localAgents.sessionContext.sessionRootPath(String(owner.id))!;
  assert.equal(turn1Req.additionalReadRoots?.some(r => isSessionContextPath(r, stateDir)) ?? false, false);
  assert.ok(!turn1Req.prompt.includes(ownerCtxRoot));
  assert.equal(router.localAgents.tracker.get(delegated.runId)?.delegatedContext?.parentSessionMounted, undefined);

  // Cross-session S5 check: `other` does not receive `owner`'s main-session context.
  await h.tool(other, 'local_agent_delegate', { prompt: 'Check status in sibling session.', run_in_background: false });
  assert.doesNotMatch(captured[1]!.prompt, /Refactor login\(\) in src\/auth\.ts/);

  // 3) Verify `pendingQuestion` recorded on snapshot, result page, and delivered via wakeup notice to `owner`!
  const pausedSnap = router.localAgents.tracker.get(delegated.runId, false)!;
  assert.ok(pausedSnap.pendingQuestion);
  assert.equal(pausedSnap.pendingQuestion.question, 'Should login() return a JWT or an HttpOnly cookie session?');
  assert.deepEqual(pausedSnap.pendingQuestion.options, ['JWT (15m)', 'HttpOnly cookie']);

  const turn1Result = await h.tool<Record<string, unknown>>(owner, 'local_agent_result', { run_id: delegated.runId, turn: 1 });
  assert.deepEqual(turn1Result.pendingQuestion, pausedSnap.pendingQuestion);

  // Coordinator was automatically woken up by the `octopus-local-result` question notice!
  assert.ok(h.requests(owner).length > requestsBeforeDelegate, 'Coordinator should be woken up automatically when child asks a question');
  const wakeupMessages = owner.session.deriveMessages();
  const questionNotice = wakeupMessages.find(
    m => m.role === 'user' && (m.source as { kind?: string }).kind === 'octopus-local-result',
  );
  assert.ok(questionNotice, 'Expected octopus-local-result wakeup notice in coordinator session');
  const noticeJson = JSON.parse((questionNotice.content[0] as { text: string }).text) as Record<string, unknown>;
  assert.equal(noticeJson.type, 'question');
  assert.equal(noticeJson.needsCoordinatorReply, true);
  assert.deepEqual(noticeJson.replyWith, {
    tool: 'local_agent_delegate',
    resume_run_id: delegated.runId,
    prompt: '<answer>',
  });

  // 4) Coordinator replies via `resume_run_id` -> `pendingQuestion` clears and exact native thread resumes!
  const resumed = await h.tool<Record<string, unknown>>(owner, 'local_agent_delegate', {
    resume_run_id: delegated.runId,
    prompt: 'Use HttpOnly cookie session to preserve legacy browser compatibility.',
    run_in_background: false,
  });
  assert.equal(resumed.status, 'completed');
  assert.equal(resumed.turn, 2);
  const turn2Req = captured[2]!;
  assert.equal(turn2Req.resumeThreadId, 'th-ask-1');
  const finalSnap = router.localAgents.tracker.get(delegated.runId, false)!;
  assert.equal(finalSnap.pendingQuestion, undefined, 'pendingQuestion must be cleared once coordinator resumes the run');
});

test('checkpoints retain provenance and cannot displace the original user request', () => {
  const msg = (role: string, kind: string, text: string) => ({ role, source: { kind }, content: [{ type: 'text', text }] });
  const messages = extractParentSessionMessages({ session: { deriveMessages: () => [
    msg('system', '', 'PRIVATE'), msg('user', 'tool', 'PRIVATE'), msg('user', 'compact-checkpoint', 'old checkpoint'),
    msg('user', 'user', 'original'), ...Array.from({ length: 12 }, () => msg('assistant', '', 'answer')),
    msg('user', 'compact-checkpoint', 'summary'), msg('user', 'user', 'follow-up'),
  ] } });
  assert.equal(messages.length, 12);
  assert.deepEqual(messages[0], { role: 'user', sourceKind: 'user', text: 'original' });
  assert.deepEqual(messages.at(-2), { role: 'user', sourceKind: 'compact-checkpoint', text: 'summary' });
  assert.deepEqual(messages.at(-3), { role: 'assistant', text: 'answer' });
});

test('delegation discovers only working set runs and attaches historical results on explicit request', async t => {
  const { h, router, owner, other, captured, waitTurn } = await createContextFixture(t);
  const { tracker, sessionContext } = router.localAgents;
  const start = (description: string, sessionId = owner.id) => tracker.start({
    sessionId, category: 'scout', description, background: false, readOnly: true,
  });
  const historical = start('old discovery');
  tracker.finish(historical, { phase: 'completed', response: 'OLD_EVIDENCE' });
  const archived = start('archived discovery');
  tracker.finish(archived, { phase: 'completed', response: 'ARCHIVED_EVIDENCE' });
  await tracker.editSession(archived, 1, async () => ({ archived: true, result: undefined }));
  const history = t.mock.method(tracker, 'listSessionRuns');
  const read = t.mock.method(tracker, 'turnResult');
  assert.equal(sessionContext.buildDirectory(owner.id, tracker), undefined);
  assert.equal(read.mock.callCount(), 0);
  const pending = start('unanswered question');
  tracker.finish(pending, { phase: 'completed', response: 'PENDING_BODY',
    pendingQuestion: { question: 'Which API?', source: 'ask_coordinator', askedAt: Date.now() } });
  const sibling = start('parallel work');
  const foreign = start('foreign work', other.id);
  sessionContext.writeBrief(owner.id, 'api.md', '# API spec\nBRIEF_BODY');
  const listed = await h.tool<{ completedRuns: { runId: string }[] }>(owner, 'local_agent_brief', { action: 'list' });
  assert.deepEqual(listed.completedRuns.map(row => row.runId), [pending]);
  const supplied = sessionContext.buildDirectory(owner.id, tracker, { sessionRuns: tracker.list() });
  assert.deepEqual(supplied?.runs.map(row => row.runId), [pending]);
  const task = { prompt: 'review API', worktree: false };
  const first = await h.tool<{ runId: string }>(owner, 'local_agent_delegate', task);
  await waitTurn(first.runId, 1);
  const prompt = captured[0]!.prompt;
  assert.ok(prompt.includes('Prior run `' + pending + '`'));
  assert.ok(prompt.includes('Active sibling run `' + sibling + '`'));
  assert.match(prompt, /api\.md/);
  assert.doesNotMatch(prompt, /old discovery|archived discovery|foreign work|OLD_EVIDENCE|ARCHIVED_EVIDENCE|PENDING_BODY|BRIEF_BODY/);
  for (const id of [historical, archived, foreign]) assert.ok(!prompt.includes(id));
  assert.ok(read.mock.calls.every(call => ![historical, archived].includes(call.arguments[0])));
  tracker.finish(sibling, { phase: 'killed' });
  tracker.finish(foreign, { phase: 'killed' });
  const second = await h.tool<{ runId: string }>(owner, 'local_agent_delegate', {
    ...task, context_from_runs: [historical, archived + ':1', pending], briefs: ['api.md'],
  });
  await waitTurn(second.runId, 1);
  const attached = captured[1]!.prompt;
  for (const evidence of ['OLD_EVIDENCE', 'ARCHIVED_EVIDENCE', 'PENDING_BODY', 'BRIEF_BODY']) {
    assert.ok(attached.includes(evidence), evidence);
  }
  assert.ok(!attached.includes('Prior run `' + pending + '`'));
  assert.equal(history.mock.callCount(), 0);
  await assert.rejects(h.tool(other, 'local_agent_delegate', {
    ...task, context_from_runs: [archived],
  }), /not found in this session/);
});

test('list and preflight leave projections intact and never substitute later evidence for a completed turn', async t => {
  const { h, router, owner, waitTurn } = await createContextFixture(t);
  const { tracker, sessionContext } = router.localAgents;
  const session = String(owner.id);
  const { runId } = await h.tool<{ runId: string }>(owner, 'local_agent_delegate', { prompt: 'first', worktree: false });
  await waitTurn(runId, 1);
  const snap = tracker.get(runId)!;
  const evidence = { approvalPolicy: 'auto', writeBoundary: 'read-only' } as const;
  const later = { ...snap, evidence: { ...evidence, changedFiles: ['LATER.ts'] } };
  for (const changedFiles of [undefined, []]) {
    const result = { ...tracker.turnResult(runId, 1)!, evidence: { ...evidence, ...(changedFiles && { changedFiles }) } };
    const file = join(sessionContext.sessionRootPath(session)!, 'runs', runId + '-t1.md');
    assert.equal(existsSync(file), false);
    await h.tool(owner, 'local_agent_brief', { action: 'list' });
    assert.equal(existsSync(file), false);
    const source = { listWorkingSet: () => [{ ...later, resultPendingTurn: 1 }], sessionResults: () => ({ snapshot: later, archived: false, read: () => result }),
      latestCompleted: () => result };
    const bound = bindTurnDelegatedContext(session, source as never, sessionContext, { contextFromRuns: [{ runId }] });
    assert.deepEqual(bound.runs![0]!.changedFiles, changedFiles);
    const resolved = openTurnContext(sessionContext, bound, false, h.directory, [], [], {});
    assert.doesNotMatch(resolved.built!.text, /LATER.ts/);
    assert.equal(existsSync(file), false);
  }
});

test('DSH Codex with confinement mounts both user read_paths and the internal view', { skip: process.platform !== 'linux' }, async t => {
  const content = '# Requested\n' + '细节'.repeat(4000);
  let view: string | undefined;
  let seenExplicit = false;
  const { h, router, owner, stateDir } = await createContextFixture(t, {
    mountable: 'dsh', inspect(req) {
      seenExplicit = Boolean(req.additionalReadRoots?.includes(explicit));
      view = req.additionalReadRoots?.find(path => isSessionContextPath(path, stateDir));
      assert.ok(view);
      const file = join(view, 'briefs', 'requested.md');
      assert.ok(req.prompt.includes(file));
      assert.equal(readFileSync(file, 'utf8'), content);
    },
  });
  assert.equal(router.localAgents.adapterRegistry.get('codex').manifest.supportsAdditionalReadRoots, true);
  const task = { agent: 'codex', prompt: 'consume', worktree: false, run_in_background: false };
  const explicit = join(stateDir, 'explicit');
  mkdirSync(explicit);
  router.localAgents.sessionContext.writeBrief(String(owner.id), 'requested.md', content);
  await h.tool(owner, 'local_agent_delegate', { ...task, read_paths: [explicit], briefs: ['requested.md'] });
  assert.equal(seenExplicit, true);
  assert.ok(view && !existsSync(view));
});

for (const mountable of [true, false]) {
  test(`first dispatch and explicit resume use one binding and final grants (mountable=${mountable})`, async t => {
    const seen: string[] = [];
    const content = '# Requested\nBOUND' + (mountable ? '细节'.repeat(4000) : '');
    const { h, router, owner, other, stateDir, captured, waitTurn } = await createContextFixture(t, {
      mountable, inspect(req) {
        if (!req.prompt.includes('consumer')) return;
        if (!mountable) return;
        const roots = req.additionalReadRoots!;
        assert.equal(roots.length, 80);
        assert.deepEqual(roots.slice(0, 16), explicit);
        const view = roots[16]!;
        assert.ok(isSessionContextPath(view, stateDir));
        assert.deepEqual(roots.slice(17), skills.slice(0, 63));
        const canRead = (file: string) => isWithinAdditionalReadRoots(file, req.cwd, roots, stateDir);
        assert.ok(canRead(join(view, 'briefs', 'requested.md')));
        assert.ok(canRead(join(view, 'runs', runId + '-t1.md')));
        assert.equal(readFileSync(join(view, 'briefs', 'requested.md'), 'utf8'), content);
        assert.deepEqual(readdirSync(join(view, 'briefs')), ['requested.md']);
        for (const id of [owner.id, other.id]) {
          assert.equal(canRead(store.briefFilePath(String(id), 'other.md')!), false);
        }
        assert.ok(req.prompt.includes(view));
        assert.equal(req.prompt.includes(store.sessionRootPath(String(owner.id))!), false);
        seen.push(view);
      },
    });
    const { tracker, sessionContext: store } = router.localAgents;
    const { runId } = await h.tool<{ runId: string }>(owner, 'local_agent_delegate', { prompt: 'produce', worktree: false });
    await waitTurn(runId, 1);
    const read = t.mock.method(tracker, 'sessionResults');
    const makeDirs = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => {
      const path = join(stateDir, prefix + i);
      mkdirSync(path);
      return path;
    });
    const explicit = mountable ? makeDirs('explicit', 16) : [];
    const skills = mountable ? makeDirs('skill', 64) : [];
    if (mountable) {
      const adapter = router.localAgents.adapterRegistry.get('codex');
      Object.defineProperty(adapter, 'manifest', { value: { ...adapter.manifest, supportsAdditionalReadRoots: true } });
      const { SkillRegistry } = await import('@deepseek-ai/dsh-skill');
      h.fibers.push(await h.ctx.plugin(SkillRegistry));
      h.fibers.push(await h.ctx.plugin(await import('@deepseek-ai/dsh-tool-skill'), {}));
      for (const [i, path] of skills.entries()) h.ctx.skills.register({
        name: 'skill' + String(i).padStart(2, '0'), description: 'test', content: 'body', source: 'runtime',
        resourceBase: { kind: 'directory', path },
      });
    }
    for (const id of [owner.id, other.id]) store.writeBrief(String(id), 'other.md', '# Discovery\nUNRELATED');
    store.writeBrief(String(owner.id), 'requested.md', content);
    let consumer: string | undefined;
    for (const turn of [1, 2]) {
      const task = await h.tool<{ runId: string }>(owner, 'local_agent_delegate', {
        ...(consumer ? { resume_run_id: consumer } : { worktree: false }), prompt: 'consumer ' + turn,
        ...(mountable && { read_paths: explicit }), briefs: ['requested.md'], context_from_runs: [runId],
      });
      consumer = task.runId;
      await waitTurn(consumer, turn);
      const req = captured[turn]!;
      assert.equal(read.mock.calls.filter(call => call.arguments[1] === runId).length, turn);
      if (mountable) assert.ok(req.prompt.includes(join(req.additionalReadRoots![16]!, 'briefs', 'requested.md')));
      else assert.ok(req.prompt.includes(content));
      assert.match(req.prompt, /other.md/);
      assert.doesNotMatch(req.prompt, /UNRELATED/);
      const result = tracker.turnResult(consumer, turn);
      assert.equal(result?.status, 'completed', result?.error);
      assert.deepEqual(tracker.get(consumer)?.delegatedContext?.fromRuns, [runId + ':1']);
      if (mountable) {
        assert.equal(seen.length, turn);
        assert.ok(seen.every(path => !existsSync(path)));
      } else {
        assert.ok(!req.prompt.includes(join(stateDir, 'session-context')));
        assert.equal(tracker.get(consumer)?.delegatedContext?.directoryMounted, undefined);
      }
    }
  });
}

test('bound turn survives later edits and completion, excludes private files and releases each view independently', async t => {
  const { h, router, owner, stateDir, waitTurn } = await createContextFixture(t);
  const { tracker, sessionContext: store } = router.localAgents;
  const session = String(owner.id);
  const { runId } = await h.tool<{ runId: string }>(owner, 'local_agent_delegate', { prompt: 'first', worktree: false });
  await waitTurn(runId, 1);
  const snap = tracker.get(runId)!;
  const result = { ...tracker.turnResult(runId, 1)!, response: 'ORIGINAL_TURN',
    evidence: { approvalPolicy: 'auto', writeBoundary: 'read-only', changedFiles: ['first.ts'], changedFilesTruncated: true } };
  const source = {
    sessionResults: t.mock.fn(() => ({ snapshot: { ...snap, turns: 2 }, archived: false,
      read: (turn: number | 'completed') => turn === 'completed' || turn === 1 ? result : undefined })),
    listWorkingSet: () => [{ ...snap, resultPendingTurn: 1 }],
    latestCompleted: () => assert.fail('directory re-read the attached run'),
  };
  store.writeBrief(session, 'spec.md', 'ORIGINAL_BRIEF');
  const bound = bindTurnDelegatedContext(session, source as never, store, {
    briefs: ['spec.md'], contextFromRuns: [{ runId }, { runId, turn: 1 }],
    owner: { session: { deriveMessages: () => [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'ORIGINAL_MESSAGE sk-live-secret-token-9999999999' }] },
      { role: 'system', content: [{ type: 'text', text: 'SYSTEM_PRIVATE' }] },
    ] } },
  });
  assert.equal(source.sessionResults.mock.callCount(), 1);
  assert.equal(bound.runs!.length, 1);
  assert.equal(bound.runs[0]!.changedFilesTruncated, true);
  result.evidence.changedFiles[0] = 'later.ts';
  result.response = 'LATER_RESULT';
  store.writeBrief(session, 'spec.md', 'LATER_BRIEF');
  const open = () => openTurnContext(store, bound, true, h.directory, [],
    [store.sessionRootPath(session)!, join(stateDir, 'session-context')], { stateDir });
  const a = open();
  const b = open();
  try {
    const root = a.sessionReadRoot!;
    assert.deepEqual(a.additionalReadRoots, [root]);
    assert.ok(b.sessionReadRoot && root !== b.sessionReadRoot);
    assert.equal(isWithinAdditionalReadRoots(join(b.sessionReadRoot, 'briefs', 'spec.md'), h.directory, a.additionalReadRoots, stateDir), false);
    const overview = join(root, 'session-overview.md');
    assert.ok(a.built!.text.includes(overview));
    assert.equal(a.built!.summary.parentSessionMounted, true);
    assert.match(readFileSync(overview, 'utf8'), /ORIGINAL_MESSAGE/);
    assert.doesNotMatch(readFileSync(overview, 'utf8'), /SYSTEM_PRIVATE|sk-live-secret-token/);
    assert.equal(readFileSync(join(root, 'briefs', 'spec.md'), 'utf8'), 'ORIGINAL_BRIEF');
    const report = readFileSync(join(root, 'runs', runId + '-t1.md'), 'utf8');
    assert.match(report, /ORIGINAL_TURN/);
    assert.match(report, /first.ts/);
    assert.doesNotMatch(report + a.built!.text, /LATER_|later.ts/);
    a.release!();
    assert.ok(!existsSync(root) && existsSync(b.sessionReadRoot));
  } finally {
    a.release?.();
    b.release?.();
  }
});

test('unreadable projections fall back to inline without paths, grants or mounted flags', async t => {
  const { h, router, owner, stateDir } = await createContextFixture(t);
  const { tracker } = router.localAgents;
  const store = new SessionContextStore(join(stateDir, '.ssh'));
  const session = String(owner.id);
  store.writeBrief(session, 'small.md', 'SMALL_BODY');
  const resolved = resolveTurnDelegatedContext(session, tracker, store, {
    briefs: ['small.md'],
    owner: { session: { deriveMessages: () => [
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'message' }] },
    ] } },
  }, true);
  assert.match(resolved.built!.text, /SMALL_BODY/);
  assert.ok(!resolved.built!.text.includes(stateDir));
  assert.equal(resolved.sessionReadRoot, undefined);
  assert.equal(resolved.built!.summary.parentSessionMounted, undefined);
  assert.equal(resolved.built!.summary.directoryMounted, undefined);
  assert.equal(readdirSync(join(stateDir, '.ssh', 'session-context')).length, 1);
  assert.ok(!existsSync(join(h.directory, 'session-context')));
});

test('a failed runner releases its view and a refused preflight creates none', async t => {
  let root: string | undefined;
  const { h, owner, router, stateDir } = await createContextFixture(t, {
    mountable: true, inspect(req) {
      root = req.additionalReadRoots?.[0];
      throw new Error('fixture failure');
    },
  });
  const container = join(stateDir, 'session-context');
  await assert.rejects(h.tool(owner, 'local_agent_delegate', { prompt: 'missing', worktree: false, briefs: ['no.md'] }), /not found/);
  assert.equal(existsSync(container), false);
  router.localAgents.sessionContext.writeBrief(String(owner.id), 'brief.md', 'body');
  await assert.rejects(h.tool(owner, 'local_agent_delegate', {
    prompt: 'fail', worktree: false, briefs: ['brief.md'], run_in_background: false,
  }), /fixture failure/);
  assert.ok(root && !existsSync(root));
});

test('omitting category on fresh local_agent_delegate defaults to unspecified and schema avoids misleading auto-select copy', async t => {
  const { h, owner } = await createContextFixture(t);
  const delegateDef = h.ctx.tools.get('local_agent_delegate', owner);
  const categoryDesc = String((delegateDef?.parameters as { properties?: { category?: { description?: string } } })?.properties?.category?.description ?? '');
  assert.doesNotMatch(categoryDesc, /auto-selected when omitted/i);
  assert.match(categoryDesc, /unspecified/i);

  const result = await h.tool<{ category: string; runId: string }>(owner, 'local_agent_delegate', {
    prompt: 'check default category',
    worktree: false,
    run_in_background: false,
  });
  assert.equal(result.category, 'unspecified');
});

test('parent selection never joins unused history while retaining real requests and refilling empty entries', () => {
  const user = (text: string) => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] });
  const rows = [user('first'), { role: 'assistant', get content() { assert.fail('unused history was read'); } },
    ...Array.from({ length: 60 }, (_, i) => ({ role: 'assistant', content: [{ type: 'text', text: 'message ' + i }] })),
    user('last'), user('  '), { ...user('checkpoint'), source: { kind: 'compact-checkpoint' } }];
  const messages = extractParentSessionMessages({ session: { deriveMessages: () => rows } });
  assert.equal(messages.length, 12);
  assert.equal(messages[0]!.text, 'first');
  assert.equal(messages.at(-2)!.text, 'last');
  assert.equal(messages.at(-1)!.sourceKind, 'compact-checkpoint');
});

test('four long mounted reports preserve parent constraints and all authorized references', () => {
  const runs = Array.from({ length: 4 }, (_, i) => ({
    runId: 'lar-' + String(i).padStart(12, '0'), turn: 1, category: 'scout', description: 'analysis',
    response: 'evidence '.repeat(1600), mountedPath: '/fixture/' + i + '.md',
  }));
  const parentSession = { excerpt: '最新要求'.repeat(180), turnCount: 12, mountedPath: '/fixture/parent.md' };
  const result = buildDelegatedContextBlock({ runs, parentSession })!;
  assert.ok(result.inlineBytes < 10_000);
  assert.ok(result.text.includes(parentSession.excerpt));
  for (const run of runs) assert.ok(result.text.includes(run.mountedPath));
  const unmounted = runs.map(({ mountedPath: _path, ...run }) => run);
  assert.throws(() => buildDelegatedContextBlock({ runs: unmounted }), /budget/);
  assert.ok(buildDelegatedContextBlock({ runs: unmounted.slice(0, 1) })!.text.includes(runs[0]!.response.trim()));
});
