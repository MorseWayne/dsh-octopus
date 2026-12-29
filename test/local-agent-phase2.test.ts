import { buildDelegatedContextBlock } from '../src/core/delegation-context.ts';
import { recoveryPrompts } from '../src/adapter/dsh/local-agent-recovery.ts';
import { fixtureAgyAdapter } from './helpers.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { createLocalAgentWorktree } from '../src/adapter/dsh/local-agent-worktree.ts';
import { buildHandoffPrompt } from '../src/core/diff-annotations.ts';
import {
  createDefaultLocalAgentsConfig,
  parseAgyUsageOutput,
  parseCodexRateLimits,
  selectLocalAgentTarget,
  type LocalAgentStatus,
} from '../src/core/local-agents.ts';
import { LocalAgentDiscovery } from '../src/adapter/dsh/local-agent-discovery.ts';
import type { LocalAgentExecutionRequest, LocalAgentExecutionResult } from '../src/adapter/dsh/local-agent-executor.ts';
import { LocalAgentRunTracker } from '../src/adapter/dsh/local-agent-tracker.ts';
import { localAgentHandoffRoute, localAgentQueueRoute } from '../src/adapter/dsh/local-agent-run-routes.ts';
import { LocalAgentTools } from '../src/adapter/dsh/local-agent-tools.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';

function makeAgentStatus(
  id: 'codex' | 'agy',
  overrides: Partial<LocalAgentStatus> = {},
): LocalAgentStatus {
  const models = id === 'codex'
    ? [
      { id: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', efforts: ['low', 'medium', 'high'], defaultEffort: 'high', cliModel: 'gpt-6.2-sol' },
      { id: 'gpt-6.2-astra', label: 'GPT-6.2 Astra', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', cliModel: 'gpt-6.2-astra' },
    ]
    : [
      {
        id: 'gemini-4-neon',
        label: 'Gemini 4 Neon',
        efforts: ['low', 'medium', 'high'],
        defaultEffort: 'high',
        cliModelByEffort: { low: 'gemini-4-neon-low', medium: 'gemini-4-neon-medium', high: 'gemini-4-neon-high' },
      },
      { id: 'gemini-3-flash', label: 'Gemini 3 Flash', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', cliModel: 'gemini-3-flash' },
    ];
  return {
    id,
    label: id === 'codex' ? 'Codex CLI' : 'Antigravity (AGY)',
    enabled: true,
    available: true,
    command: `/usr/local/bin/${id}`,
    signedIn: true,
    models,
    probedAt: Date.now(),
    ...overrides,
  };
}

function makeFakeContext(rootAgent: { id: string; status: string }) {
  const agentsMap = new Map<string, unknown>([[rootAgent.id, rootAgent]]);
  return {
    agents: {
      get: (id: unknown) => agentsMap.get(String(id)),
    },
    logger: { warn: () => {}, info: () => {} },
    tools: { include: () => {} },
    effect: () => {},
    get: () => undefined,
  } as never;
}

describe('phase 2: quota parsing & quota-aware automatic routing', () => {
  test('parseAgyUsageOutput parses real TSV format, ignores epoch-0 resets, and flags warning/exhausted', () => {
    const okOut = [
      'Gemini Models\tWeekly Limit Remaining\t91%\t2026-12-13T15:58:18Z',
      'Gemini Models\tFive Hour Limit Remaining\t94%\t2026-12-08T07:50:18Z',
      'Claude and GPT models\tWeekly Limit Remaining\t100%\t1970-01-01T00:00:00Z',
    ].join('\n');
    const okQuota = parseAgyUsageOutput(okOut, 1_700_000_000_000);
    assert.ok(okQuota);
    assert.equal(okQuota.status, 'ok');
    assert.equal(okQuota.tightestUsedPercent, 9);
    assert.equal(okQuota.windows.length, 3);
    assert.equal(okQuota.windows[2]!.resetsAt, undefined);

    const tightOut = 'Gemini Models\tFive Hour Limit Remaining\t12%\t2026-12-08T09:00:00Z\n';
    const warnQuota = parseAgyUsageOutput(tightOut);
    assert.equal(warnQuota?.status, 'warning');
    assert.equal(warnQuota?.tightestUsedPercent, 88);

    const zeroOut = 'Gemini Models\tFive Hour Limit Remaining\t0%\t2026-12-08T09:00:00Z\n';
    const exhaustedQuota = parseAgyUsageOutput(zeroOut);
    assert.equal(exhaustedQuota?.status, 'exhausted');
    assert.equal(exhaustedQuota?.tightestUsedPercent, 100);
  });

  test('parseCodexRateLimits keeps a lone reached marker without exposing its value or inventing a window', () => {
    const marker = { rateLimitReachedType: 'SECRET-limit' };
    for (const input of [marker, { rateLimits: marker }])
      assert.deepEqual(parseCodexRateLimits(input, 42), { status: 'exhausted', windows: [], probedAt: 42 });
    assert.deepEqual(parseCodexRateLimits({ rateLimits: { ...marker, credits: { hasCredits: true, unlimited: true } } }, 42),
      { status: 'warning', windows: [], probedAt: 42 });
    for (const rateLimitReachedType of [null, '', '  ', true, {}, []])
      assert.equal(parseCodexRateLimits({ rateLimits: { rateLimitReachedType } }), undefined);
  });

  test('parseCodexRateLimits distinguishes exhausted cap vs cap with spendable credits', () => {
    const withCredits = parseCodexRateLimits({
      ordinaryUsageAllowed: false,
      rateLimits: {
        primary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: 1796887642 },
        secondary: null,
        credits: { hasCredits: true, unlimited: false, balance: '52340.5291925000' },
        planType: 'pro',
        rateLimitReachedType: 'rate_limit_reached',
      },
    });
    assert.ok(withCredits);
    assert.equal(withCredits.status, 'warning');
    assert.equal(withCredits.tightestUsedPercent, 100);
    assert.equal(withCredits.creditsBalance, '52340.53');
    assert.equal(withCredits.ordinaryUsageAllowed, false);
    assert.equal(withCredits.windows[0]!.label, 'Weekly limit');

    const exhausted = parseCodexRateLimits({
      ordinaryUsageAllowed: false,
      rateLimits: {
        primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: 1796887642 },
        credits: { hasCredits: false, unlimited: false, balance: '0' },
        planType: 'plus',
        rateLimitReachedType: 'rate_limit_reached',
      },
    });
    assert.equal(exhausted?.status, 'exhausted');
    assert.equal(exhausted?.windows[0]!.label, '5-hour limit');
  });

  test('selectLocalAgentTarget avoids tight/exhausted agent in auto mode but honors explicit agent', () => {
    const cfg = createDefaultLocalAgentsConfig();
    const codexExhausted = makeAgentStatus('codex', {
      quota: { status: 'exhausted', tightestUsedPercent: 100, windows: [], probedAt: Date.now() },
    });
    const agyHealthy = makeAgentStatus('agy', {
      quota: { status: 'ok', tightestUsedPercent: 9, windows: [], probedAt: Date.now() },
    });
    const scenario = { workload: 'repository-code' as const, depth: 'complex' as const, focus: 'none' as const, image: false, minContextTokens: 0 };

    const auto = selectLocalAgentTarget(cfg, [codexExhausted, agyHealthy], {
      category: 'deep',
      scenario,
      priority: 'balanced',
    });
    assert.equal(auto.agent, 'agy');
    assert.ok(auto.explanation.excluded.some(e => e.agent === 'codex' && e.reason === 'account-exhausted'));

    assert.throws(() => selectLocalAgentTarget(cfg, [codexExhausted, agyHealthy], {
      agent: 'codex',
      category: 'deep',
      scenario,
      priority: 'balanced',
    }), /exhausted/);
  });
});

describe('phase 2: queue auto-drain, failure pause, steer, model switch, and handoff', () => {
  test('enqueued follow-up auto-drains after turn completes and carries model/effort override', async () => {
    const rootAgent = { id: 'sess-1', status: 'idle', followup: () => {}, inject: () => {} };
    const tracker = new LocalAgentRunTracker();
    const statuses = [makeAgentStatus('codex'), makeAgentStatus('agy')];
    const discovery = new LocalAgentDiscovery({ adapters: [fixtureAgyAdapter],
      probeFn: async (id) => statuses.find(s => s.id === id)!,
    });

    const calls: LocalAgentExecutionRequest[] = [];
    let releaseFirst!: () => void;
    let resolveSecond!: () => void;
    const secondDone = new Promise<void>(r => { resolveSecond = r; });

    const runner = async (req: LocalAgentExecutionRequest): Promise<LocalAgentExecutionResult> => {
      calls.push(req);
      if (calls.length === 1) {
        req.onEvent?.({ kind: 'phase', summary: 'init', threadId: 'thread-1' });
        await new Promise<void>(r => { releaseFirst = r; });
        return { response: 'turn 1 done', durationMs: 20, threadId: 'thread-1' };
      }
      resolveSecond();
      return { response: 'turn 2 done', durationMs: 15, threadId: 'thread-1' };
    };

    const routing = createDefaultRoutingConfig();
    const tools = new LocalAgentTools(
      makeFakeContext(rootAgent),
      { config: () => routing, root: () => true },
      { discovery, tracker, runner },
    );

    const runId = tracker.start({
      sessionId: 'sess-1',
      background: true,
      category: 'debugging',
      description: 'Investigate bug',
      prompt: 'Check logs',
      readOnly: true,
      agent: 'codex',
      agentLabel: 'Codex CLI',
      model: 'gpt-6.2-sol',
      effort: 'high',
      cliModel: 'gpt-6.2-sol',
      cliEffort: 'high',
    });
    tracker.finish(runId, { phase: 'completed', response: 'seed', threadId: 'thread-1' }, 1);

    // Start turn 2 via UI resume, then enqueue turn 3 with a model override while turn 2 is active.
    const started = await tools.resumeRunFromUi(runId, 'First follow-up');
    assert.equal(started.ok, true);
    await new Promise(r => setTimeout(r, 15));

    const queued = await tools.queueActionFromUi(runId, {
      action: 'enqueue',
      prompt: 'Second follow-up with Astra',
      model: 'gpt-6.2-astra',
      effort: 'xhigh',
    });
    assert.equal(queued.ok, true);
    assert.equal(queued.queued, 1);

    releaseFirst();
    await secondDone;
    await new Promise(r => setTimeout(r, 25));

    assert.equal(calls.length, 2);
    assert.equal(calls[1]!.cliModel, 'gpt-6.2-astra');
    assert.equal(calls[1]!.cliEffort, 'xhigh');
    assert.match(calls[1]!.prompt, /Second follow-up with Astra/);
    const snap = tracker.get(runId, false);
    assert.equal(snap?.queuedPrompts, undefined);
    assert.equal(snap?.model, 'gpt-6.2-astra');
  });

  test('failure pauses queued prompts and steer cancels active turn to run redirect immediately', async () => {
    const rootAgent = { id: 'sess-2', status: 'idle', followup: () => {}, inject: () => {} };
    const tracker = new LocalAgentRunTracker();
    const statuses = [makeAgentStatus('codex'), makeAgentStatus('agy')];
    const discovery = new LocalAgentDiscovery({ adapters: [fixtureAgyAdapter],
      probeFn: async (id) => statuses.find(s => s.id === id)!,
    });

    const promptsSeen: string[] = [];
    let releaseFail!: () => void;
    let staleSteers = 0;
    let resolveSteered!: () => void;
    const steeredDone = new Promise<void>(r => { resolveSteered = r; });

    const runner = async (req: LocalAgentExecutionRequest): Promise<LocalAgentExecutionResult> => {
      promptsSeen.push(req.prompt);
      if (req.prompt.includes('will-fail')) {
        // A failed runner may exit without detaching its handle.
        req.onLiveControl?.({ steer: async () => { staleSteers++; return false; }, interrupt: async () => {} });
        await new Promise<void>(r => { releaseFail = r; });
        throw new Error('simulated failure');
      }
      if (req.prompt.includes('long-running')) {
        await new Promise<void>((resolve, reject) => {
          req.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          setTimeout(resolve, 10_000);
        });
      }
      if (req.prompt.includes('steered-redirect')) {
        resolveSteered();
      }
      return { response: 'ok', durationMs: 10, threadId: 'thread-2' };
    };

    const routing = createDefaultRoutingConfig();
    const tools = new LocalAgentTools(
      makeFakeContext(rootAgent),
      { config: () => routing, root: () => true },
      { discovery, tracker, runner },
    );

    const runId = tracker.start({
      sessionId: 'sess-2',
      background: true,
      category: 'debugging',
      description: 'Test pause and steer',
      readOnly: true,
      agent: 'codex',
      agentLabel: 'Codex CLI',
      model: 'gpt-6.2-sol',
      cliModel: 'gpt-6.2-sol',
    });
    tracker.finish(runId, { phase: 'completed', response: 'init', threadId: 'thread-2' }, 1);

    // 1) Failure pauses queue instead of draining.
    await tools.resumeRunFromUi(runId, 'will-fail');
    await new Promise(r => setTimeout(r, 15));
    await tools.queueActionFromUi(runId, { action: 'enqueue', prompt: 'queued-after-fail' });
    releaseFail();
    await new Promise(r => setTimeout(r, 30));

    const pausedSnap = tracker.get(runId, false);
    assert.equal(pausedSnap?.queuePaused, true);
    assert.equal(pausedSnap?.queuedPrompts?.length, 1);

    // Clear queue and test steer.
    await tools.queueActionFromUi(runId, { action: 'clear' });
    await tools.resumeRunFromUi(runId, 'long-running');
    await new Promise(r => setTimeout(r, 15));

    const steerRes = await tools.queueActionFromUi(runId, { action: 'steer', prompt: 'steered-redirect' });
    assert.equal(staleSteers, 0);
    assert.equal(steerRes.ok, true);
    assert.equal(steerRes.steered, undefined, 'cancellation requested, no live acknowledgement');
    assert.equal(steerRes.queued, 1);
    await steeredDone;
    await new Promise(r => setTimeout(r, 20));

    assert.equal(promptsSeen.filter(p => p.includes('steered-redirect')).length, 1);
  });

  test('handoff transfers active worktree ownership to target agent and formats handoff prompt', async (t) => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'phase2-handoff-'));
    t.after(() => rmSync(tmpRoot, { recursive: true, force: true }));
    const repo = join(tmpRoot, 'repo');
    const wtBase = join(tmpRoot, 'worktrees');
    execFileSync('git', ['init', '-q', '-b', 'main', repo], { stdio: 'inherit' });
    execFileSync('git', ['-C', repo, 'config', 'user.name', 'Test User'], { stdio: 'inherit' });
    execFileSync('git', ['-C', repo, 'config', 'user.email', 'test@example.com'], { stdio: 'inherit' });
    writeFileSync(join(repo, 'auth.ts'), 'export const token = 1;\n', 'utf8');
    execFileSync('git', ['-C', repo, 'add', '.'], { stdio: 'inherit' });
    execFileSync('git', ['-C', repo, 'commit', '-qm', 'init'], { stdio: 'inherit' });
    const realWorktree = await createLocalAgentWorktree(repo, 'src-1', wtBase);
    writeFileSync(join(realWorktree.path, 'auth.ts'), 'export const token = 2;\n', 'utf8');

    const prompt = buildHandoffPrompt({
      sourceAgentLabel: 'Antigravity (AGY)',
      sourceModel: 'gemini-4-neon',
      category: 'debugging',
      description: 'Fix auth token refresh',
      sourceResponse: 'Root cause found in src/auth.ts line 42.',
      worktreeBranch: 'octopus/lar-1',
      extraInstructions: 'Implement the fix and add tests.',
    });
    assert.match(prompt, /Antigravity \(AGY\)/);
    assert.match(prompt, /Root cause found in src\/auth\.ts/);
    assert.match(prompt, /octopus\/lar-1/);
    assert.match(prompt, /Implement the fix and add tests/);

    const rootAgent = { id: 'sess-3', status: 'idle', followup: () => {}, inject: () => {} };
    const tracker = new LocalAgentRunTracker();
    const statuses = [makeAgentStatus('codex'), makeAgentStatus('agy')];
    const discovery = new LocalAgentDiscovery({ adapters: [fixtureAgyAdapter],
      probeFn: async (id) => statuses.find(s => s.id === id)!,
    });

    let launches = 0;
    let handoffReq: LocalAgentExecutionRequest | undefined;
    let resolveDone!: () => void;
    const donePromise = new Promise<void>(r => { resolveDone = r; });
    const runner = async (req: LocalAgentExecutionRequest): Promise<LocalAgentExecutionResult> => {
      launches++;
      handoffReq = req;
      resolveDone();
      return { response: 'Implemented fix', durationMs: 12, threadId: 'codex-thread-9' };
    };

    const routing = createDefaultRoutingConfig();
    const tools = new LocalAgentTools(
      makeFakeContext(rootAgent),
      { config: () => routing, root: () => true },
      { discovery, tracker, runner },
    );

    const sourceRunId = tracker.start({
      sessionId: 'sess-3',
      background: true,
      category: 'debugging',
      description: 'Investigate auth bug',
      prompt: 'Original instructions: preserve refresh compatibility.',
      readOnly: false,
      cwd: realWorktree.path,
      worktree: realWorktree,
      agent: 'agy',
      agentLabel: 'Antigravity (AGY)',
      model: 'gemini-4-neon',
      cliModel: 'gemini-4-neon-high',
    });
    tracker.finish(sourceRunId, { phase: 'completed', response: 'Found bug in auth.ts', threadId: 'agy-1' }, 1);

    tracker.prepareResume(sourceRunId, 'Ship only the documented changes.');
    tracker.finish(sourceRunId, { phase: 'completed', response: 'Found bug in auth.ts' }, 2);
    tracker.enqueuePrompt(sourceRunId, { prompt: 'QUEUED-NOT-SENT' });
    const request = {
      targetAgent: 'codex',
      model: 'gpt-6.2-astra',
      effort: 'high',
      prompt: 'Please write the patch now',
      shareWorktree: true,
    } as const;
    const results = await Promise.all([
      tools.handoffRunFromUi(sourceRunId, request), tools.handoffRunFromUi(sourceRunId, { ...request, prompt: 'Use the second brief instead' }),
    ]);
    const winner = results.findIndex(result => result.ok);
    const handoffRes = results[winner];
    assert.ok(handoffRes?.ok, JSON.stringify(results));
    const conflict = results[1 - winner];
    assert.ok(conflict && !conflict.ok && conflict.status === 409, JSON.stringify(results));
    assert.equal(launches, 1);
    await donePromise;
    await new Promise(r => setTimeout(r, 20));

    assert.ok(handoffReq);
    assert.equal(handoffReq.agent, 'codex');
    assert.equal(handoffReq.cliModel, 'gpt-6.2-astra');
    assert.equal(handoffReq.cwd, realWorktree.path);
    assert.equal(handoffReq.allowWrite, true);
    assert.match(handoffReq.prompt, /Original instructions: preserve refresh compatibility/);
    assert.match(handoffReq.prompt, /Ship only the documented changes/);
    assert.doesNotMatch(handoffReq.prompt, /QUEUED-NOT-SENT/);
    assert.match(handoffReq.prompt, /Found bug in auth\.ts/);
    assert.match(handoffReq.prompt, winner === 0 ? /Please write the patch now/ : /Use the second brief instead/);
    assert.doesNotMatch(handoffReq.prompt, winner === 1 ? /Please write the patch now/ : /Use the second brief instead/);

    const oldSnap = tracker.get(sourceRunId, false);
    assert.equal(oldSnap?.worktree?.status, 'handed_off');
    assert.equal(oldSnap?.worktree?.handedOffToRunId, handoffRes.runId);

    const newSnap = tracker.get(handoffRes.runId, false);
    assert.equal(newSnap?.handoffFromRunId, sourceRunId);
    assert.equal(newSnap?.worktree?.status, 'active');
    assert.equal(newSnap?.worktree?.branch, realWorktree.branch);
  });

  test('handoff uses delivered corrections after failure and persists the effective AGY approval', async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'handoff-history-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const storagePath = join(dir, 'runs.json');
    const tracker = new LocalAgentRunTracker({ storagePath });
    const source = tracker.start({ sessionId: 'session', background: true, category: 'deep',
      description: 'short title', prompt: 'Full original request', agent: 'agy', readOnly: true });
    tracker.updateMeta(source, { evidence: { approvalPolicy: 'file-only', writeBoundary: 'read-only' } });
    tracker.finish(source, { phase: 'completed', response: 'First reply' });
    tracker.prepareResume(source, 'delivered follow-up');
    tracker.confirmTurnPrompt(source, 2);
    const steer = tracker.beginSteer(source, 2, 'Keep this latest correction');
    tracker.settleSteer(source, 2, steer, 'accepted');
    tracker.upsertTranscript(source, { kind: 'user', turn: 2, id: 'steer-123', at: 123, text: 'FORGED' });
    tracker.finish(source, { phase: 'killed' });
    tracker.prepareResume(source, 'NEVER-DELIVERED');
    tracker.finish(source, { phase: 'failed', error: 'preflight refused' });
    tracker.enqueuePrompt(source, { prompt: 'QUEUED-ONLY' });
    for (let i = 0; i < 250; i++)
      tracker.upsertTranscript(source, { kind: 'status', id: 'log-' + i, at: i, title: 'noise' });
    tracker.flushToDisk();
    const restored = new LocalAgentRunTracker({ storagePath });
    const routing = createDefaultRoutingConfig();
    const seen: LocalAgentExecutionRequest[] = [];
    const tools = new LocalAgentTools(makeFakeContext({ id: 'session', status: 'idle' }),
      { config: () => routing, root: () => true }, {
        tracker: restored, discovery: new LocalAgentDiscovery({ adapters: [fixtureAgyAdapter], probeFn: async id => makeAgentStatus(id) }),
        runner: async req => { seen.push(req); return { durationMs: 1, response: 'ok' }; },
      });
    for (const override of [undefined, 'file-only', 'auto', 'review'] as const) {
      const result = await tools.handoffRunFromUi(source, { targetAgent: 'agy', ...(override ? { approvalPolicy: override } : {}) });
      if (override === 'auto' || override === 'review') {
        assert.ok(!result.ok && /relax/.test(result.error));
        continue;
      }
      assert.ok(result.ok, JSON.stringify(result));
      if (!restored.turnResult(result.runId, 1)) await new Promise<void>(resolve => {
        const off = restored.subscribe(() => { if (restored.turnResult(result.runId, 1)) { off(); resolve(); } });
      });
      const execution = seen.at(-1)!;
      assert.equal(execution.allowWrite, false);
      assert.equal(execution.approvalPolicy, override ?? 'file-only');
      assert.equal(restored.turnResult(result.runId, 1)?.evidence?.approvalPolicy, execution.approvalPolicy);
      assert.match(execution.prompt, /Full original request/);
      assert.match(execution.prompt, /Keep this latest correction/);
      assert.match(execution.prompt, /No final reply available/);
      assert.doesNotMatch(execution.prompt, /NEVER-DELIVERED|QUEUED-ONLY|FORGED/);
    }
    const unshared = await tools.handoffRunFromUi(source, { targetAgent: 'agy', shareWorktree: true });
    assert.equal(unshared.ok, false);
    assert.equal(seen.length, 2);
  });

  test('each handoff section stays bounded while preserving the end of long instructions', () => {
    const long = 'x'.repeat(100_000);
    const prompt = buildHandoffPrompt({ sourceAgentLabel: 'AGY', category: 'deep', description: 'short',
      originalPrompt: long + 'original-end', latestCorrection: long + 'correction-end',
      sourceResponse: long + 'reply-end', extraInstructions: long + 'note-end' });
    assert.ok(prompt.length < 22_000);
    for (const end of ['original-end', 'correction-end', 'reply-end', 'note-end']) assert.ok(prompt.includes(end));
  });

  test('queue and handoff HTTP routes validate inputs and forward cleanly', async () => {
    let seenQueue: unknown;
    const qRoute = localAgentQueueRoute({
      queue: async (runId, req) => {
        seenQueue = { runId, req };
        return { ok: true, runId, queued: 1 };
      },
    });
    const qRes = await qRoute.fetch(new Request('http://local/api/octopus/runs/queue', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ runId: 'r-1', action: 'enqueue', prompt: 'Next step', model: 'gpt-6.2-sol' }),
    }));
    assert.equal(qRes.status, 200);
    assert.deepEqual(seenQueue, {
      runId: 'r-1',
      req: { action: 'enqueue', prompt: 'Next step', model: 'gpt-6.2-sol' },
    });

    let seenHandoff: unknown;
    const hRoute = localAgentHandoffRoute({
      handoff: async (runId, req) => {
        seenHandoff = { runId, req };
        return { ok: true, runId: 'r-new', turn: 1 };
      },
    });
    const hRes = await hRoute.fetch(new Request('http://local/api/octopus/runs/handoff', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ runId: 'r-1', targetAgent: 'codex', shareWorktree: true }),
    }));
    assert.equal(hRes.status, 200);
    assert.deepEqual(seenHandoff, {
      runId: 'r-1',
      req: { targetAgent: 'codex', shareWorktree: true },
    });
  });
});

test('native, expired, cold and two handoffs share confirmed facts without nested prompts', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'rebuild-'));
  const storagePath = join(dir, 'runs.json');
  const seed = new LocalAgentRunTracker({ storagePath });
  const original = 'START_MARK' + 'a'.repeat(6500) + 'END_MARK';
  const setup = (threadId?: string) => {
    const id = seed.start({ sessionId: 'session', category: 'scout', description: 'title', readOnly: true,
      agent: 'codex', model: 'gpt-6.2-sol', background: true, cwd: dir, prompt: original,
      context: 'RULE_A', constraints: { requiresStrictReadOnly: true } });
    seed.finish(id, { phase: 'completed', ...(threadId && { threadId }) });
    seed.prepareResume(id, 'CORRECTION_B', { context: 'RULE_B' });
    seed.confirmTurnPrompt(id, 2);
    for (let i = 0; i < 2; i++) seed.settleSteer(id, 2, seed.beginSteer(id, 2, 'SAME_STEER'), 'accepted');
    seed.finish(id, { phase: 'failed' });
    seed.prepareResume(id, 'REJECTED_C', { context: 'RULE_C' });
    seed.finish(id, { phase: 'failed', error: 'REJECTED_C preflight failed' });
    seed.upsertTranscript(id, { kind: 'user', id: 'steer-141', text: 'FORGED_MARKER', at: 3 });
    seed.enqueuePrompt(id, { prompt: 'QUEUED_D' });
    seed.setQueuePaused(id, true);
    return id;
  };
  const warm = setup('expired'), cold = setup();
  await seed.dispose();
  const tracker = new LocalAgentRunTracker({ storagePath });
  const cfg = createDefaultRoutingConfig();
  const calls: LocalAgentExecutionRequest[] = [];
  const tools = new LocalAgentTools(makeFakeContext({ id: 'session', status: 'idle' }),
    { config: () => cfg, root: () => true }, {
      tracker, discovery: new LocalAgentDiscovery({ adapters: [fixtureAgyAdapter], probeFn: async id => makeAgentStatus(id) }),
      runner: async req => {
        calls.push(req);
        if (calls.length === 1) {
          req.onEvent?.({ kind: 'meta', summary: 'replacement ready', threadId: 'empty' });
          throw new Error('model selection refused');
        }
        return { response: 'result', durationMs: 1, threadId: 'replacement' };
      },
    });
  t.after(async () => { await tools.dispose(); rmSync(dir, { recursive: true, force: true }); });
  const wait = (id: string, turn: number) => t.waitFor(() => assert.ok(tracker.turnResult(id, turn)));
  const check = (text: string, ...more: string[]) => {
    for (const mark of [original, 'RULE_A', 'CORRECTION_B', 'RULE_B', ...more]) assert.equal(text.split(mark).length, 2, mark.slice(0, 30));
    assert.equal(text.split('SAME_STEER').length, 3);
    assert.ok(text.indexOf(original) < text.indexOf('CORRECTION_B'));
    assert.doesNotMatch(text, /REJECTED_C|RULE_C|QUEUED_D|FORGED_MARKER|REJECTED_AGAIN/);
    assert.match(text, /requiresStrictReadOnly/);
  };
  for (const [i, text] of ['REJECTED_AGAIN', 'NEXT_STEP'].entries()) {
    assert.ok((await tools.resumeRunFromUi(warm, text, { expectedTurn: 3 + i })).ok);
    await wait(warm, 4 + i);
    const req = calls[i]!;
    assert.equal(req.resumeThreadId, 'expired');
    assert.doesNotMatch(req.prompt, /START_MARK|CORRECTION_B|RULE_A/);
    assert.ok(req.prompt.endsWith(text));
    assert.ok(!req.fallbackHistoryContext!.includes(text));
    check(req.fallbackHistoryContext!);
  }
  assert.ok((await tools.resumeRunFromUi(cold, 'NEXT_STEP')).ok);
  await wait(cold, 4);
  assert.equal(calls[2]!.fallbackHistoryContext, undefined);
  check(calls[2]!.prompt, 'NEXT_STEP');
  let id = cold;
  for (const [i, targetAgent] of ['agy', 'codex'].entries()) {
    const result = await tools.handoffRunFromUi(id, { targetAgent, prompt: 'TRANSFER_' + i });
    assert.ok(result.ok, JSON.stringify(result));
    id = result.runId;
    await wait(id, 1);
    const req = calls[3 + i]!;
    check(req.prompt, 'NEXT_STEP', 'TRANSFER_0', ...(i ? ['TRANSFER_1'] : []));
    assert.equal(req.prompt.split('You are taking over').length, 2);
    const restored = new LocalAgentRunTracker({ storagePath });
    assert.doesNotMatch(JSON.stringify(restored.deliveryState(id)), /taking over|Execution policy|REJECTED_C|QUEUED_D/);
    assert.equal(restored.deliveryState(id)?.inputs[0]?.sourceRunId, cold);
    assert.equal(restored.deliveryState(id)?.inputs[0]?.constraints?.requiresStrictReadOnly, true);
    await restored.dispose();
  }
});

test('UTF-8 recovery overflow refuses a shared handoff before changing ownership', async t => {
  const root = mkdtempSync(join(tmpdir(), 'handoff-limit-'));
  const repo = join(root, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-qm', 'base']);
  const worktree = await createLocalAgentWorktree(repo, 'budget', join(root, 'worktrees'));
  const tracker = new LocalAgentRunTracker({ storagePath: join(root, 'runs.json') });
  const cfg = createDefaultRoutingConfig();
  const calls: LocalAgentExecutionRequest[] = [];
  const tools = new LocalAgentTools(makeFakeContext({ id: 'owner', status: 'idle' }),
    { config: () => cfg, root: () => true }, { tracker,
      discovery: new LocalAgentDiscovery({ adapters: [fixtureAgyAdapter], probeFn: async id => makeAgentStatus(id) }),
      runner: async req => { calls.push(req); return { durationMs: 1, response: 'ok', threadId: 'native' }; },
    });
  t.after(async () => { await tools.dispose(); rmSync(root, { recursive: true, force: true }); });
  const id = tracker.start({ sessionId: 'owner', background: true, category: 'deep', description: 'long instructions',
    prompt: '必'.repeat(6800), agent: 'codex', model: 'gpt-6.2-sol', cwd: worktree.path, worktree, readOnly: false });
  tracker.finish(id, { phase: 'completed', threadId: 'native' });
  const result = await tools.handoffRunFromUi(id, { targetAgent: 'agy', shareWorktree: true });
  assert.ok(!result.ok && /20480/.test(result.error), JSON.stringify(result));
  assert.equal(tracker.get(id)?.worktree?.status, 'active');
  assert.equal(tracker.list().length, 1);
  assert.equal(calls.length, 0);
  const resumed = await tools.resumeRunFromUi(id, 'new');
  assert.ok(resumed.ok, JSON.stringify(resumed));
  await t.waitFor(() => assert.ok(tracker.turnResult(id, 2)));
  assert.equal(calls[0]?.requireOriginalThread, true);
  assert.equal(calls[0]?.fallbackHistoryContext, undefined);
});

test('recovery separates current attachments from confirmed history on both cold and native paths', async () => {
  const tracker = new LocalAgentRunTracker();
  const id = tracker.start({ category: 'scout', description: 'short', background: true, readOnly: true, prompt: 'TASK_A' });
  tracker.finish(id, { phase: 'completed' });
  const run = tracker.get(id)!;
  const delivery = tracker.deliveryState(id)!;
  const current = { messages: [], activeSiblingRuns: [], briefs: [], runs: [], inlineContext: 'CURRENT_RULE' };
  const bound = { ...current, briefs: [{ name: 'pin.md', version: 1, title: 'pin', content: 'HISTORY_ONLY' }] };
  const evidence = { workspace: 'FILE_LIST', progress: 'WORK_DONE', reply: 'RESULT' };
  const opened = { built: buildDelegatedContextBlock(bound) };
  const cold = recoveryPrompts(run, delivery, 'NEXT_STEP', evidence, opened, bound, current);
  for (const marker of ['TASK_A', 'HISTORY_ONLY', 'CURRENT_RULE', 'NEXT_STEP'])
    assert.equal(cold.prompt.split(marker).length, 2);
  const warm = { ...run, threadId: 'established' };
  const mounted = { ...delivery, mounted: true };
  assert.throws(() => recoveryPrompts(warm, mounted, 'NEXT_STEP', evidence, opened, bound, current), /renew/);
  const native = recoveryPrompts(warm, mounted, 'NEXT_STEP', evidence,
    { ...opened, sessionReadRoot: '/new-view' }, bound, current);
  assert.match(native.prompt, /new-view.*pin.md[\s\S]*CURRENT_RULE[\s\S]*NEXT_STEP/);
  assert.doesNotMatch(native.prompt, /TASK_A|HISTORY_ONLY/);
  assert.match(native.fallbackHistoryContext!, /TASK_A[\s\S]*HISTORY_ONLY/);
  assert.doesNotMatch(native.fallbackHistoryContext!, /NEXT_STEP|CURRENT_RULE/);
});

for (const count of [1, 5])
test('mounted previews cannot crowd out native instructions or cause a partial fallback with ' + count + ' prior files', () => {
  const tracker = new LocalAgentRunTracker();
  const id = tracker.start({ category: 'scout', description: 'short', background: true, readOnly: true,
    prompt: 'history-only'.repeat(1600) });
  tracker.finish(id, { phase: 'completed', threadId: 'thread' });
  const delivery = { ...tracker.deliveryState(id)!, mounted: true };
  const brief = (name: string) => ({ name, title: 'title', content: 'preview-body'.repeat(2000), version: 1 });
  const current = { messages: [], activeSiblingRuns: [], briefs: [brief('a.md'), brief('b.md')], runs: [],
    inlineContext: 'current rule'.repeat(1000), focusFiles: ['app.ts'] };
  const previous = Array.from({ length: count }, (_, i) => brief('prior-' + i + '.md'));
  const bound = { ...current, briefs: [...previous, ...current.briefs] };
  const root = '/authorized/' + 'x'.repeat(160);
  const native = recoveryPrompts(tracker.get(id)!, delivery, 'CURRENT_INPUT', { workspace: '', progress: '', reply: '' },
    { sessionReadRoot: root }, bound, current);
  assert.equal(native.requireOriginalThread, true);
  assert.equal(native.fallbackHistoryContext, undefined);
  assert.ok(Buffer.byteLength(native.prompt) <= 20480);
  for (const text of ['CURRENT_INPUT', current.inlineContext, 'app.ts', ...bound.briefs.map(b => join(root, 'briefs', b.name))])
    assert.equal(native.prompt.split(text).length, 2);
  assert.doesNotMatch(native.prompt, /preview-body|history-only/);
});
