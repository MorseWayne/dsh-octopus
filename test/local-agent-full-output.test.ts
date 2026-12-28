import { WorkspaceSessionWork } from '../src/adapter/dsh/workspace-session-work.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate as tick } from 'node:timers/promises';
import { Context } from '@deepseek-ai/cordis';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import { createDefaultLocalAgentsConfig } from '../src/core/local-agents.ts';
import { AgentAdapterRegistry } from '../src/adapter/agents/registry.ts';
import { LocalAgentDiscovery } from '../src/adapter/dsh/local-agent-discovery.ts';
import { LocalAgentRunTracker } from '../src/adapter/dsh/local-agent-tracker.ts';
import { localAgentRunsRoute, localAgentStreamRoute } from '../src/adapter/dsh/local-agent-run-routes.ts';
import { SessionContextStore } from '../src/adapter/dsh/session-context-store.ts';
import { LocalAgentTools } from '../src/adapter/dsh/local-agent-tools.ts';
import { presentLocalAgentDelegateResult } from '../src/adapter/dsh/local-agent-presenters.ts';
import { runHandoffFromUi, type HandoffQueueHost } from '../src/adapter/dsh/dispatch/handoff-queue.ts';
import {
  HUGE_OUTPUT_INITIAL_CHARS,
  HUGE_OUTPUT_THRESHOLD,
  LEGACY_TRUNCATED_SUFFIX,
  findHydratableMessageTurns,
  inferTranscriptMessageTurns,
  previewHugeOutput,
} from '../src/ui/features/runs/full-output.ts';
import { runDetailPath } from './run-store-fixture.ts';
import { loadStatefulUiBundle } from './fixtures/stateful-ui.ts';
import { makeRun } from './fixtures/opencode-ui.ts';
import { makeT } from './native-ui-helpers.ts';

const task = {
  background: true,
  category: 'deep',
  description: 'full output verification',
  readOnly: true,
  agent: 'codex' as const,
  sessionId: 'owner-session',
};

const codexUsage = {
  input_tokens: 120,
  cached_input_tokens: 40,
  output_tokens: 30,
  reasoning_output_tokens: 5,
};

function makeFixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-full-output-'));
  const storagePath = join(dir, 'runs.json');
  const tracker = new LocalAgentRunTracker({ storagePath });
  t.after(() => {
    tracker.flushToDisk();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, storagePath, tracker };
}

test('tracker populates structured truncation metadata, multi-turn tags, and cold recovery metadata', t => {
  const { storagePath, tracker } = makeFixture(t);
  const runId = tracker.start(task);

  // Turn 1: streamed response exceeding 16 KiB with CRLF
  const tail1 = 'TURN1_TAIL_MARKER';
  const fullTurn1 = 'A'.repeat(18_000) + '\r\n' + tail1;
  tracker.upsertTranscript(runId, {
    id: 'msg-t1',
    kind: 'message',
    startedAt: 10,
    updatedAt: 20,
    text: fullTurn1,
    streaming: true,
  });
  const liveSnap = tracker.get(runId, true)!;
  const liveMsg = liveSnap.transcript?.find(item => item.id === 'msg-t1');
  assert.equal(liveMsg?.kind, 'message');
  if (liveMsg?.kind === 'message') {
    assert.equal(liveMsg.turn, 1);
    assert.equal(liveMsg.truncated, true);
    assert.equal(liveMsg.totalChars, fullTurn1.replace(/\r\n/g, '\n').length);
    assert.ok(liveMsg.text.endsWith(LEGACY_TRUNCATED_SUFFIX));
    assert.ok(!liveMsg.text.includes(tail1));
  }

  tracker.finish(runId, { phase: 'completed', response: fullTurn1, usage: codexUsage }, 1);
  const snap1 = tracker.get(runId, true)!;
  assert.equal(snap1.responseTruncated, true);
  assert.equal(snap1.responseTotalChars, fullTurn1.length);
  assert.ok(!snap1.response!.includes(tail1));
  const settledMsg1 = snap1.transcript?.find(item => item.id === 'msg-t1');
  assert.equal(settledMsg1?.kind, 'message');
  if (settledMsg1?.kind === 'message') {
    assert.equal(settledMsg1.turn, 1);
    assert.equal(settledMsg1.truncated, true);
    assert.equal(settledMsg1.totalChars, fullTurn1.length);
  }

  // Turn 2: non-truncated final response inserted via finish()
  assert.equal(tracker.prepareResume(runId, 'follow up 2')?.turn, 2);
  const resumedSnap = tracker.get(runId, true)!;
  assert.equal(resumedSnap.responseTruncated, undefined);
  assert.equal(resumedSnap.responseTotalChars, undefined);
  const shortTurn2 = 'Short turn 2 answer';
  tracker.finish(runId, { phase: 'completed', response: shortTurn2 }, 2);
  const snap2 = tracker.get(runId, true)!;
  assert.equal(snap2.responseTruncated, undefined);
  assert.equal(snap2.responseTotalChars, shortTurn2.length);
  const msg2 = snap2.transcript?.find(item => item.id === 'final-response-t2');
  assert.equal(msg2?.kind, 'message');
  if (msg2?.kind === 'message') {
    assert.equal(msg2.turn, 2);
    assert.equal(msg2.truncated, undefined);
    assert.equal(msg2.totalChars, undefined);
  }

  // Turn 3: crash recovery with committed >16 KiB response
  assert.equal(tracker.prepareResume(runId, 'follow up 3')?.turn, 3);
  const inFlightShard = readFileSync(runDetailPath(storagePath, runId));
  const tail3 = 'TURN3_RECOVERED_TAIL';
  const fullTurn3 = 'C'.repeat(17_500) + tail3;
  tracker.finish(runId, { phase: 'completed', response: fullTurn3 }, 3);
  writeFileSync(runDetailPath(storagePath, runId), inFlightShard);

  const recovered = new LocalAgentRunTracker({ storagePath });
  const recSnap = recovered.get(runId, true)!;
  assert.equal(recSnap.phase, 'completed');
  assert.equal(recSnap.responseTruncated, true);
  assert.equal(recSnap.responseTotalChars, fullTurn3.length);
  assert.ok(!recSnap.response!.includes(tail3));
  assert.equal(recovered.turnResult(runId, 3)?.response, fullTurn3);
});

test('GET /runs?runId=...&turn=N&include=result serves hot and cold-archived full results while keeping list, SSE, and telemetry mode intact', async t => {
  const { storagePath, tracker } = makeFixture(t);
  const route = localAgentRunsRoute(tracker);
  const streamRoute = localAgentStreamRoute(tracker);

  const tail = 'AUTHORITATIVE_END_你好_🚀';
  const fullResponse = 'X'.repeat(20_000) + '\n' + tail;
  const runId = tracker.start({ ...task, agent: 'codex' });
  tracker.updateMeta(runId, { threadId: 'thread-cold-1' });
  tracker.finish(runId, { phase: 'completed', response: fullResponse, usage: codexUsage }, 1);
  tracker.flushToDisk();

  // 1. Hot authoritative turn result
  const hotRes = await route.fetch(new Request(`http://fixture/api/octopus/runs?runId=${runId}&turn=1&include=result`));
  assert.equal(hotRes.status, 200);
  const hotBody = await hotRes.json() as Record<string, unknown>;
  assert.equal(hotBody.runId, runId);
  assert.equal(hotBody.turn, 1);
  assert.equal(hotBody.status, 'completed');
  assert.equal(hotBody.response, fullResponse);
  assert.equal(hotBody.totalChars, fullResponse.length);
  assert.equal(hotBody.totalBytes, Buffer.byteLength(fullResponse, 'utf8'));
  assert.equal(hotBody.archived, false);
  assert.equal((hotBody.telemetry as { total?: number })?.total, 150);

  // 2. Backward-compatible telemetry-only mode (no include=result)
  const telRes = await route.fetch(new Request(`http://fixture/api/octopus/runs?runId=${runId}&turn=1`));
  assert.equal(telRes.status, 200);
  const telBody = await telRes.json() as Record<string, unknown>;
  assert.deepEqual(Object.keys(telBody).sort(), ['runId', 'telemetry', 'turn']);
  assert.equal((telBody.telemetry as { total?: number })?.total, 150);

  // 3. Invalid turn & 404 handling
  assert.equal((await route.fetch(new Request(`http://fixture/api/octopus/runs?runId=${runId}&turn=0&include=result`))).status, 400);
  assert.equal((await route.fetch(new Request(`http://fixture/api/octopus/runs?runId=${runId}&include=result`))).status, 400);
  assert.equal((await route.fetch(new Request(`http://fixture/api/octopus/runs?runId=${runId}&turn=9&include=result`))).status, 404);
  assert.equal((await route.fetch(new Request(`http://fixture/api/octopus/runs?runId=missing&turn=1&include=result`))).status, 404);

  // 4. List and SSE stay lightweight (do not contain the tail beyond 16 KiB)
  const listRes = await route.fetch(new Request('http://fixture/api/octopus/runs'));
  assert.ok(!(await listRes.text()).includes(tail));

  const stop = new AbortController();
  const sseRes = await streamRoute.fetch(new Request(`http://fixture/api/octopus/runs/stream?runId=${runId}`, { signal: stop.signal }));
  const reader = sseRes.body!.getReader();
  try {
    const firstChunk = new TextDecoder().decode((await reader.read()).value);
    assert.ok(!firstChunk.includes(tail));
  } finally {
    stop.abort();
    await reader.cancel();
  }

  // 5. Evict runId into cold storage (41 settled runs with threadId so runId is archived cold on disk)
  for (let i = 0; i < 41; i++) {
    const other = tracker.start({ ...task, description: `fill-${i}` });
    tracker.finish(other, { phase: 'completed', response: `ok-${i}` }, 1);
  }
  tracker.flushToDisk();
  assert.equal(tracker.get(runId, false), undefined, 'source run should be evicted from hot cache');
  assert.equal(tracker.turnResult(runId, 1, false), undefined);
  assert.equal(tracker.turnResult(runId, 1, true)?.response, fullResponse);

  const coldRes = await route.fetch(new Request(`http://fixture/api/octopus/runs?runId=${runId}&turn=1&include=result`));
  assert.equal(coldRes.status, 200);
  const coldBody = await coldRes.json() as Record<string, unknown>;
  assert.equal(coldBody.runId, runId);
  assert.equal(coldBody.turn, 1);
  assert.equal(coldBody.status, 'completed');
  assert.equal(coldBody.response, fullResponse);
  assert.equal(coldBody.totalChars, fullResponse.length);
  assert.equal(coldBody.totalBytes, Buffer.byteLength(fullResponse, 'utf8'));
  assert.equal(coldBody.archived, true);
  assert.equal((coldBody.telemetry as { total?: number })?.total, 150);

  // Cold lookup survives a fresh tracker reload too
  const reloaded = new LocalAgentRunTracker({ storagePath });
  const reloadedRoute = localAgentRunsRoute(reloaded);
  const reloadedCold = await reloadedRoute.fetch(new Request(`http://fixture/api/octopus/runs?runId=${runId}&turn=1&include=result`));
  assert.equal(reloadedCold.status, 200);
  assert.equal((await reloadedCold.json() as { response?: string }).response, fullResponse);
});

test('commitHandoff and runCleanupReviewTurn read full untruncated turn-history instead of 16 KiB clipped snapshot', async t => {
  const { dir, tracker } = makeFixture(t);
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());

  // 1. commitHandoff reads authoritative turn-history response (tail beyond 16 KiB survives into handoff prompt)
  const handoffTail = 'HANDOFF_FULL_TAIL_MARKER_98765';
  // Place a surrogate pair across each preview boundary.
  const longSourceResponse = 'HEAD_PART\n'.padEnd(2967, 'B') + '🚀' + 'B'.repeat(22_000) +
    '🚀' + ('\n' + handoffTail).padStart(2967, 'B');
  const sourceRunId = tracker.start({
    background: true,
    category: 'deep',
    description: 'long source task',
    readOnly: true,
    cwd: dir,
    agent: 'codex',
    model: 'gpt-5.4',
  });
  tracker.finish(sourceRunId, { phase: 'completed', response: longSourceResponse }, 1);
  assert.ok(!tracker.get(sourceRunId, true)!.response!.includes(handoffTail));

  const registry = new AgentAdapterRegistry();
  const routing = createDefaultRoutingConfig();
  let capturedHandoffPrompt = '';
  const fakeStatus = {
    id: 'codex' as const,
    label: 'Codex CLI',
    enabled: true,
    available: true,
    command: process.execPath,
    probedAt: Date.now(),
    models: [{ id: 'gpt-5.4', label: 'gpt-5.4', efforts: ['high'] }],
  };
  const host: HandoffQueueHost = {
    ctx,
    tracker,
    sessionContext: new SessionContextStore(dir),
    adapterRegistry: registry,
    discovery: {
      probeAll: async () => [fakeStatus],
    } as unknown as LocalAgentDiscovery,
    driver: {
      checkAdmission() {},
    } as unknown as HandoffQueueHost['driver'],
    maintenance: {
      hasManualLock: () => false,
    } as unknown as HandoffQueueHost['maintenance'],
    sessionWork: new WorkspaceSessionWork(ctx, new AbortController().signal),
    stateDir: dir,
    liveControls: new Map(),
    steeringRuns: new Set(),
    pendingSteers: new Map(),
    config: () => routing,
    root: () => true,
    withWorktreeWrite: async (_id, fn) => fn(),
    resumeRunFromUi: async () => ({ ok: false, status: 500, error: 'unused' }),
    prepareContinuation: async () => ({ recheck() {} }),
    checkParent() {},
    checkExecutor() {},
    resolveCodexFastOptions: () => ({}),
    agyTerminalOptions: () => ({}),
    delegatedAccess: () => ({}),
    launchManagedTurn: async (_owner, _runId, _turn, _notify, execute, dispose) => {
      try { return await execute(new AbortController().signal); }
      finally { await dispose(); }
    },
    openTurnBridge: async () => ({
      bridge: undefined, supplement: undefined, additionalReadRoots: [], context: {}, async dispose() {},
    }),
    recordTurnContext() {},
    runFreshTurn: async (_runId, _wt, _st, _sel, _guard, _route, req) => {
      capturedHandoffPrompt = req.prompt;
      return {
        response: 'handed off ok',
        durationMs: 5,
        evidence: { approvalPolicy: 'auto', writeBoundary: 'read-only' },
      };
    },
  };

  const handoffRes = await runHandoffFromUi(host, sourceRunId, {
    targetAgent: 'codex',
    model: 'gpt-5.4',
    shareWorktree: false,
  });
  assert.equal(handoffRes.ok, true);
  await tick();
  assert.ok(capturedHandoffPrompt.isWellFormed());
  assert.match(capturedHandoffPrompt, /HEAD_PART[\s\S]*chars omitted/);
  assert.ok(capturedHandoffPrompt.includes(handoffTail), 'handoff prompt should contain tail from authoritative turn-history');

  // 2. runCleanupReviewTurn reads full untruncated turn-history (> 16 KiB JSON payload)
  const cleanupTail = 'CLEANUP_REVIEW_END_MARKER_43210';
  const hugeCleanupPayload = JSON.stringify({
    padding: 'P'.repeat(20_000),
    marker: cleanupTail,
  });
  const discovery = new LocalAgentDiscovery({
    adapterRegistry: registry,
    probeFn: async id => ({
      id,
      label: id,
      enabled: id === 'codex',
      available: id === 'codex',
      command: process.execPath,
      probedAt: Date.now(),
      models: id === 'codex' ? [{ id: 'gpt-5.4', label: 'gpt-5.4', efforts: [] }] : [],
    }),
  });
  const toolsCfg = createDefaultRoutingConfig();
  toolsCfg.localAgents = createDefaultLocalAgentsConfig();
  const tools = new LocalAgentTools(ctx, { config: () => toolsCfg, root: () => true }, {
    stateDir: dir,
    tracker: new LocalAgentRunTracker(),
    discovery,
    adapterRegistry: registry,
    runner: async () => ({
      response: hugeCleanupPayload,
      durationMs: 12,
      continuationMode: 'new_thread',
    }),
  });

  const worktreesDir = join(dir, 'worktrees');
  mkdirSync(worktreesDir, { recursive: true });
  const reviewOutput = await (tools as unknown as {
    runCleanupReviewTurn(prompt: string, baseDir: string, signal: AbortSignal): Promise<string>;
  }).runCleanupReviewTurn('review worktrees', worktreesDir, new AbortController().signal);
  assert.equal(reviewOutput, hugeCleanupPayload);
  assert.ok(reviewOutput.includes(cleanupTail));
});

test('presentLocalAgentDelegateResult and tool views render pagination indicators and LocalAgentResultToolView body', async t => {
  // 1. Presenter pagination indicator
  const pagedPayload = {
    status: 'completed',
    agent: 'codex',
    agentLabel: 'Codex CLI',
    model: 'gpt-5.4',
    category: 'deep',
    readOnly: true,
    durationMs: 1200,
    response: 'Partial foreground reply body',
    hasMore: true,
    returnedChars: 8000,
    totalChars: 24000,
    nextOffset: 8000,
  };
  const presented = presentLocalAgentDelegateResult({ category: 'deep' }, {
    content: [{ type: 'text', text: JSON.stringify(pagedPayload) }],
  });
  assert.ok(presented);
  const text = presented.content.map(c => (c.type === 'text' ? c.text : '')).join('\n');
  assert.match(text, /8000\/24000/);
  assert.match(text, /nextOffset: 8000/);
  assert.match(text, /Partial output/);

  // 2. LocalAgentDelegateToolView & LocalAgentResultToolView rendering
  const h = await loadStatefulUiBundle(
    "export { LocalAgentDelegateToolView, LocalAgentResultToolView } from './src/ui/LocalAgentToolViews.tsx';",
  );
  t.after(h.resetHooks);
  const tEn = makeT('en');
  const openDisclosure = () => ({ expanded: true, toggle: () => {} });

  const delegateHtml = h.render(h.exports.LocalAgentDelegateToolView, {
    t: tEn,
    sessionId: 'sess-1',
    phase: 'result',
    block: {
      call: { argsRaw: JSON.stringify({ category: 'deep', description: 'paged task' }) },
      content: [{ type: 'text', text: JSON.stringify(pagedPayload) }],
    },
    useDisclosure: openDisclosure,
  }).html;
  assert.match(delegateHtml, /Partial foreground reply body/);
  assert.match(delegateHtml, /8000\/24000 chars · partial/);
  assert.match(delegateHtml, /next offset: 8000/);

  // LocalAgentResultToolView renders data.response inside .dtr-tv-body
  const resultWithResponseHtml = h.render(h.exports.LocalAgentResultToolView, {
    t: tEn,
    phase: 'result',
    block: {
      call: { argsRaw: JSON.stringify({ run_id: 'lar-1', turn: 1 }) },
      content: [{
        type: 'text',
        text: JSON.stringify({
          runId: 'lar-1',
          turn: 1,
          status: 'completed',
          response: 'AUTHORITATIVE_RESULT_BODY',
          returnedChars: 100,
          totalChars: 500,
          hasMore: true,
          nextOffset: 100,
        }),
      }],
    },
    useDisclosure: openDisclosure,
  }).html;
  assert.match(resultWithResponseHtml, /class="dtr-tv-body"/);
  assert.match(resultWithResponseHtml, /AUTHORITATIVE_RESULT_BODY/);
  assert.match(resultWithResponseHtml, /next offset: 100/);

  // LocalAgentResultToolView falls back to data.preview inside .dtr-tv-body
  const resultWithPreviewHtml = h.render(h.exports.LocalAgentResultToolView, {
    t: tEn,
    phase: 'result',
    block: {
      call: { argsRaw: JSON.stringify({ run_id: 'lar-2', turn: 1 }) },
      content: [{
        type: 'text',
        text: JSON.stringify({
          runId: 'lar-2',
          turn: 1,
          status: 'completed',
          preview: 'PREVIEW_ONLY_BODY',
        }),
      }],
    },
    useDisclosure: openDisclosure,
  }).html;
  assert.match(resultWithPreviewHtml, /class="dtr-tv-body"/);
  assert.match(resultWithPreviewHtml, /PREVIEW_ONLY_BODY/);
});

test('frontend full-output helpers infer legacy/multi-turn turns and cap huge DOM outputs at 64k until expanded', () => {
  const transcript = [
    { id: 'user-turn-1', kind: 'user' as const, at: 1, text: 'q1', turn: 1 },
    { id: 'legacy-m1', kind: 'message' as const, startedAt: 2, updatedAt: 3, text: `clip1${LEGACY_TRUNCATED_SUFFIX}` },
    { id: 'user-turn-2', kind: 'user' as const, at: 4, text: 'q2' },
    { id: 'final-response-t2', kind: 'message' as const, startedAt: 5, updatedAt: 6, text: `clip2${LEGACY_TRUNCATED_SUFFIX}` },
    { id: 'user-turn-3', kind: 'user' as const, at: 7, text: 'q3', turn: 3 },
    { id: 'structured-m3', kind: 'message' as const, startedAt: 8, updatedAt: 9, text: 'short', turn: 3, truncated: true, totalChars: 25_000, streaming: true },
  ];
  const turns = inferTranscriptMessageTurns(transcript, 3);
  assert.equal(turns.get('legacy-m1'), 1);
  assert.equal(turns.get('final-response-t2'), 2);
  assert.equal(turns.get('structured-m3'), 3);

  // While live on turn 3, only settled turns 1 and 2 are fetched
  const livePlan = findHydratableMessageTurns(transcript, { turns: 3 }, true, true, undefined);
  assert.deepEqual(livePlan.turnsToFetch, [1, 2]);
  assert.equal(livePlan.messageTurnById.get('legacy-m1'), 1);
  assert.equal(livePlan.messageTurnById.get('final-response-t2'), 2);
  assert.equal(livePlan.messageTurnById.has('structured-m3'), false);

  // Once settled, turn 3 is included too
  const settledPlan = findHydratableMessageTurns(
    transcript.map(item => (item.kind === 'message' ? { ...item, streaming: false } : item)),
    { turns: 3 },
    false,
    true,
    undefined,
  );
  assert.deepEqual(settledPlan.turnsToFetch, [1, 2, 3]);

  // Huge output preview guard
  const huge = 'Z'.repeat(HUGE_OUTPUT_THRESHOLD + 5_000);
  const preview = previewHugeOutput(huge);
  assert.equal(preview.isHuge, true);
  assert.equal(preview.shownChars, HUGE_OUTPUT_INITIAL_CHARS);
  assert.equal(preview.totalChars, huge.length);
  assert.equal(preview.displayText.length, HUGE_OUTPUT_INITIAL_CHARS);
});

test('LocalAgentSessionInner fetches full output once per run:turn (structured + legacy + expired + huge DOM guard)', async t => {
  const location = new URL('https://fixture.test/');
  const fullTail1 = 'SESSION_VIEW_FULL_TAIL_1';
  const fullTail2 = 'SESSION_VIEW_LEGACY_TAIL_2';
  const hugeTail = 'HUGE_TAIL_ONLY_AFTER_EXPAND';
  const hugeFull = 'H'.repeat(HUGE_OUTPUT_THRESHOLD + 2_000) + hugeTail;

  const runStructured = makeRun({
    runId: 'run-full-1',
    phase: 'completed',
    turns: 2,
    responseTruncated: true,
    responseTotalChars: 25_000,
    transcript: [
      { kind: 'user', id: 'user-turn-1', at: 1, text: 'turn 1', turn: 1 },
      { kind: 'message', id: 'm1', startedAt: 2, updatedAt: 3, text: 'clipped-1', turn: 1, truncated: true, totalChars: 20_000 },
      { kind: 'user', id: 'user-turn-2', at: 4, text: 'turn 2', turn: 2 },
      { kind: 'message', id: 'm2', startedAt: 5, updatedAt: 6, text: `legacy-clipped${LEGACY_TRUNCATED_SUFFIX}` },
    ],
  });
  delete runStructured.worktree;

  const runExpired = makeRun({
    runId: 'run-expired',
    phase: 'completed',
    turns: 1,
    response: `expired-preview${LEGACY_TRUNCATED_SUFFIX}`,
    transcript: [],
  });
  delete runExpired.worktree;

  const runHuge = makeRun({
    runId: 'run-huge',
    phase: 'completed',
    turns: 1,
    transcript: [
      { kind: 'message', id: 'm-huge', startedAt: 1, updatedAt: 2, text: 'huge-clipped', turn: 1, truncated: true, totalChars: hugeFull.length },
    ],
  });
  delete runHuge.worktree;

  const runsById = new Map([
    [runStructured.runId, runStructured],
    [runExpired.runId, runExpired],
    [runHuge.runId, runHuge],
  ]);
  const resultFetchCounts = new Map<string, number>();

  const h = await loadStatefulUiBundle(
    [
      "export { LocalAgentSessionInner } from './src/ui/LocalAgentSessionView.tsx';",
      "export { AssistantMessage } from './src/ui/features/runs/TranscriptRows.tsx';",
      "export { clearTurnFullOutputCache } from './src/ui/features/runs/full-output.ts';",
    ].join('\n'),
    {
      window: { location },
      location,
      document: { baseURI: location.href },
      fetch: async (input: string | URL) => {
        const url = new URL(input);
        if (url.pathname.endsWith('/status')) return Response.json({ agents: [], fresh: true });
        if (url.pathname.endsWith('/stream')) {
          const id = url.searchParams.get('runId')!;
          const target = runsById.get(id)!;
          return new Response(new ReadableStream({
            start(c) {
              c.enqueue(new TextEncoder().encode(`event: snapshot\ndata: ${JSON.stringify({ seq: 0, run: target })}\n\n`));
            },
          }));
        }
        if (url.pathname.endsWith('/runs') && url.searchParams.get('include') === 'result') {
          const id = url.searchParams.get('runId')!;
          const turn = Number(url.searchParams.get('turn'));
          const key = `${id}:${turn}`;
          resultFetchCounts.set(key, (resultFetchCounts.get(key) ?? 0) + 1);
          if (id === 'run-full-1' && turn === 1) {
            return Response.json({ runId: id, turn, status: 'completed', response: `Full turn 1 ${fullTail1}`, totalChars: 20_000, totalBytes: 20_000, archived: false });
          }
          if (id === 'run-full-1' && turn === 2) {
            return Response.json({ runId: id, turn, status: 'completed', response: `Full turn 2 ${fullTail2}`, totalChars: 25_000, totalBytes: 25_000, archived: false });
          }
          if (id === 'run-expired') {
            return Response.json({ error: 'not_found' }, { status: 404 });
          }
          if (id === 'run-huge') {
            return Response.json({ runId: id, turn, status: 'completed', response: hugeFull, totalChars: hugeFull.length, totalBytes: hugeFull.length, archived: false });
          }
        }
        return Response.json({ error: 'not_found' }, { status: 404 });
      },
    },
  );
  t.after(() => {
    h.exports.clearTurnFullOutputCache();
    h.resetHooks();
  });

  const tEn = makeT('en');
  const stripStyles = (html: string) => html.replace(/<style>[\s\S]*?<\/style>/g, '');

  // 1. Structured + legacy multi-turn hydration + caching
  h.render(h.exports.LocalAgentSessionInner, { runId: 'run-full-1', t: tEn });
  await tick(); // SSE snapshot arrives
  const loadingHtml = stripStyles(h.render(h.exports.LocalAgentSessionInner, { runId: 'run-full-1', t: tEn }).html);
  assert.match(loadingHtml, /Loading full output/);
  await tick(); // Turn result fetches complete
  const loadedHtml = stripStyles(h.render(h.exports.LocalAgentSessionInner, { runId: 'run-full-1', t: tEn }).html);
  assert.match(loadedHtml, new RegExp(fullTail1));
  assert.match(loadedHtml, new RegExp(fullTail2));
  assert.doesNotMatch(loadedHtml, /Loading full output/);
  // Re-rendering uses cache without issuing duplicate HTTP fetches
  h.render(h.exports.LocalAgentSessionInner, { runId: 'run-full-1', t: tEn });
  await tick();
  assert.equal(resultFetchCounts.get('run-full-1:1'), 1);
  assert.equal(resultFetchCounts.get('run-full-1:2'), 1);

  // 2. Expired / 404 fallbackResponse shows clipped text + clear expired hint
  h.render(h.exports.LocalAgentSessionInner, { runId: 'run-expired', t: tEn });
  await tick();
  h.render(h.exports.LocalAgentSessionInner, { runId: 'run-expired', t: tEn });
  await tick();
  const expiredHtml = stripStyles(h.render(h.exports.LocalAgentSessionInner, { runId: 'run-expired', t: tEn }).html);
  assert.match(expiredHtml, /expired-preview/);
  assert.match(expiredHtml, /no longer available in turn history/);
  assert.equal(resultFetchCounts.get('run-expired:1'), 1);

  // 3. Huge (> 200,000 chars) response renders initial 64,000 chars + Show full output button
  h.render(h.exports.LocalAgentSessionInner, { runId: 'run-huge', t: tEn });
  await tick();
  h.render(h.exports.LocalAgentSessionInner, { runId: 'run-huge', t: tEn });
  await tick();
  const hugeHtml = stripStyles(h.render(h.exports.LocalAgentSessionInner, { runId: 'run-huge', t: tEn }).html);
  assert.doesNotMatch(hugeHtml, new RegExp(hugeTail));
  assert.match(hugeHtml, /Show full output/);
  assert.match(hugeHtml, /64,000/);

  // Clicking "Show full output" on AssistantMessage reveals the full tail
  const expandedHtml = stripStyles(h.render(h.exports.AssistantMessage, {
    text: 'huge-clipped',
    streaming: false,
    fullOutput: { status: 'loaded', text: hugeFull, totalChars: hugeFull.length, archived: false },
    hugeExpanded: true,
    t: tEn,
  }).html);
  assert.match(expandedHtml, new RegExp(hugeTail));
  assert.doesNotMatch(expandedHtml, /Show full output/);
});

test('regression #1 & #3: hydration targets only the final message of a turn and never misassigns evicted legacy messages', async t => {
  // #1: Truncated pre-tool narration followed by short untruncated final answer
  const narrationTranscript = [
    { id: 'user-turn-1', kind: 'user' as const, at: 1, text: 'investigate', turn: 1 },
    { id: 'narration-1', kind: 'message' as const, startedAt: 2, updatedAt: 3, text: `LONG_NARRATION${LEGACY_TRUNCATED_SUFFIX}`, turn: 1, truncated: true, totalChars: 20_000 },
    { id: 'tool-1', kind: 'tool' as const, startedAt: 4, updatedAt: 5, toolName: 'read', title: 'read', status: 'completed' as const },
    { id: 'final-1', kind: 'message' as const, startedAt: 6, updatedAt: 7, text: 'SHORT_FINAL_ANSWER', turn: 1 },
  ];
  const noOverwritePlan = findHydratableMessageTurns(narrationTranscript, { turns: 1 }, false, true, undefined);
  assert.equal(noOverwritePlan.messageTurnById.size, 0);
  assert.deepEqual(noOverwritePlan.turnsToFetch, []);

  // When BOTH narration and final answer are truncated, ONLY the final answer is hydrated
  const bothTruncated = [
    ...narrationTranscript.slice(0, 3),
    { id: 'final-1', kind: 'message' as const, startedAt: 6, updatedAt: 7, text: `FINAL_CLIPPED${LEGACY_TRUNCATED_SUFFIX}`, turn: 1, truncated: true, totalChars: 19_000 },
  ];
  const finalOnlyPlan = findHydratableMessageTurns(bothTruncated, { turns: 1 }, false, true, undefined);
  assert.equal(finalOnlyPlan.messageTurnById.has('narration-1'), false);
  assert.equal(finalOnlyPlan.messageTurnById.get('final-1'), 1);
  assert.deepEqual(finalOnlyPlan.turnsToFetch, [1]);

  // #3: Multi-turn run whose leading user-turn-1 was evicted leaves ambiguous legacy message unhydrated
  const evictedLegacyTranscript = [
    { id: 'legacy-evicted-m1', kind: 'message' as const, startedAt: 1, updatedAt: 2, text: `OLD_TURN_CLIP${LEGACY_TRUNCATED_SUFFIX}` },
    { id: 't2-message-1', kind: 'message' as const, startedAt: 3, updatedAt: 4, text: `TURN2_ANCHORED${LEGACY_TRUNCATED_SUFFIX}` },
    { id: 'user-turn-3', kind: 'user' as const, at: 5, text: 'turn 3' },
    { id: 'm3', kind: 'message' as const, startedAt: 6, updatedAt: 7, text: 'turn 3 short answer' },
  ];
  const inferred = inferTranscriptMessageTurns(evictedLegacyTranscript, 3);
  assert.equal(inferred.get('legacy-evicted-m1'), undefined);
  assert.equal(inferred.get('t2-message-1'), 2);
  assert.equal(inferred.get('m3'), 3);
  const evictedPlan = findHydratableMessageTurns(evictedLegacyTranscript, { turns: 3 }, false, true, undefined);
  assert.equal(evictedPlan.messageTurnById.has('legacy-evicted-m1'), false);
  assert.equal(evictedPlan.messageTurnById.get('t2-message-1'), 2);
  assert.deepEqual(evictedPlan.turnsToFetch, [2]);

  // Verify end-to-end in LocalAgentSessionInner that pre-tool narration is preserved and not fetched
  const location = new URL('https://fixture.test/');
  let resultFetches = 0;
  const runNarration = makeRun({
    runId: 'run-narration',
    phase: 'completed',
    turns: 1,
    transcript: narrationTranscript,
  });
  delete runNarration.worktree;
  const h = await loadStatefulUiBundle(
    [
      "export { LocalAgentSessionInner } from './src/ui/LocalAgentSessionView.tsx';",
      "export { clearTurnFullOutputCache } from './src/ui/features/runs/full-output.ts';",
    ].join('\n'),
    {
      window: { location },
      location,
      document: { baseURI: location.href },
      fetch: async (input: string | URL) => {
        const url = new URL(input);
        if (url.pathname.endsWith('/status')) return Response.json({ agents: [], fresh: true });
        if (url.pathname.endsWith('/stream')) {
          return new Response(new ReadableStream({
            start(c) {
              c.enqueue(new TextEncoder().encode(`event: snapshot\ndata: ${JSON.stringify({ seq: 0, run: runNarration })}\n\n`));
            },
          }));
        }
        if (url.searchParams.get('include') === 'result') {
          resultFetches++;
          return Response.json({ runId: 'run-narration', turn: 1, status: 'completed', response: 'SHORT_FINAL_ANSWER', totalChars: 18, totalBytes: 18, archived: false });
        }
        return Response.json({ error: 'not_found' }, { status: 404 });
      },
    },
  );
  t.after(() => {
    h.exports.clearTurnFullOutputCache();
    h.resetHooks();
  });
  const tEn = makeT('en');
  h.render(h.exports.LocalAgentSessionInner, { runId: 'run-narration', t: tEn });
  await tick();
  const html = h.render(h.exports.LocalAgentSessionInner, { runId: 'run-narration', t: tEn }).html.replace(/<style>[\s\S]*?<\/style>/g, '');
  await tick();
  assert.equal(resultFetches, 0);
  assert.match(html, /LONG_NARRATION/);
  assert.equal((html.match(/SHORT_FINAL_ANSWER/g) ?? []).length, 1);
});

test('regression #2: multi-turn restart recovery restores missing turn 2 final-response in transcript', t => {
  const { storagePath, tracker } = makeFixture(t);
  const runId = tracker.start(task);
  tracker.finish(runId, { phase: 'completed', response: 'Turn 1 complete answer' }, 1);
  assert.equal(tracker.prepareResume(runId, 'Turn 2 prompt')?.turn, 2);

  // Capture the in-flight turn 2 shard before turn 2's message is written to the shard
  const inFlightTurn2Shard = readFileSync(runDetailPath(storagePath, runId));
  const turn2Tail = 'TURN2_CRASH_RECOVERED_TAIL';
  const fullTurn2 = 'R'.repeat(18_500) + '\n' + turn2Tail;
  tracker.finish(runId, { phase: 'completed', response: fullTurn2 }, 2);
  writeFileSync(runDetailPath(storagePath, runId), inFlightTurn2Shard);

  // Reload tracker: turn 2 committed sidecar exists, shard was still running with only turn 1's message
  const recovered = new LocalAgentRunTracker({ storagePath });
  const snap = recovered.get(runId, true)!;
  assert.equal(snap.phase, 'completed');
  assert.equal(snap.turns, 2);
  assert.equal(snap.responseTruncated, true);
  assert.equal(snap.responseTotalChars, fullTurn2.length);

  const messages = (snap.transcript ?? []).filter(item => item.kind === 'message');
  assert.equal(messages.length, 2, 'both turn 1 and recovered turn 2 messages must be present in transcript');
  const turn1Msg = messages[0]!;
  const turn2Msg = messages[1]!;
  assert.equal(turn1Msg.text, 'Turn 1 complete answer');
  assert.equal(turn2Msg.id, 'final-response-t2');
  assert.equal(turn2Msg.turn, 2);
  assert.equal(turn2Msg.truncated, true);
  assert.equal(turn2Msg.totalChars, fullTurn2.length);
  assert.equal(turn2Msg.streaming, false);
  assert.equal(recovered.turnResult(runId, 2)?.response, fullTurn2);
});

test('regression #4: missing persisted turn file returns HTTP 404 with persistenceWarning while legitimate empty response returns 200', async t => {
  const { storagePath, tracker } = makeFixture(t);
  const runMissing = tracker.start(task);
  tracker.finish(runMissing, { phase: 'completed', response: 'will be deleted from disk' }, 1);
  const runEmpty = tracker.start(task);
  tracker.finish(runEmpty, { phase: 'completed', response: '' }, 1);
  tracker.flushToDisk();

  // Delete the persisted turn 1 file for runMissing so turn-history returns a metadata-only warning record
  const turnFile = join(storagePath + '.turns', createHash('sha256').update(runMissing).digest('hex'), '1.json');
  rmSync(turnFile, { force: true });

  const reloaded = new LocalAgentRunTracker({ storagePath });
  const route = localAgentRunsRoute(reloaded);

  const missingRes = await route.fetch(new Request(`http://fixture/api/octopus/runs?runId=${runMissing}&turn=1&include=result`));
  assert.equal(missingRes.status, 404);
  assert.equal(missingRes.headers.get('cache-control'), 'no-store');
  const missingBody = await missingRes.json() as { error?: string; persistenceWarning?: string };
  assert.equal(missingBody.error, 'not_found');
  assert.match(missingBody.persistenceWarning ?? '', /Could not read the saved turn result/i);

  const emptyRes = await route.fetch(new Request(`http://fixture/api/octopus/runs?runId=${runEmpty}&turn=1&include=result`));
  assert.equal(emptyRes.status, 200);
  const emptyBody = await emptyRes.json() as { response?: string; totalChars?: number; totalBytes?: number };
  assert.equal(emptyBody.response, '');
  assert.equal(emptyBody.totalChars, 0);
  assert.equal(emptyBody.totalBytes, 0);
});

test('regression #5: cache eviction never leaves mounted rows stuck in loading and run switches abort stale requests', async t => {
  const location = new URL('https://fixture.test/');
  const runPinned = makeRun({
    runId: 'run-pinned',
    phase: 'completed',
    turns: 1,
    transcript: [
      { kind: 'message', id: 'm1', startedAt: 1, updatedAt: 2, text: 'pinned-clipped', turn: 1, truncated: true, totalChars: 20_000 },
    ],
  });
  const runSlow = makeRun({
    runId: 'run-slow',
    phase: 'completed',
    turns: 1,
    transcript: [
      { kind: 'message', id: 'ms', startedAt: 1, updatedAt: 2, text: 'slow-clipped', turn: 1, truncated: true, totalChars: 20_000 },
    ],
  });
  const runFast = makeRun({
    runId: 'run-fast',
    phase: 'completed',
    turns: 1,
    transcript: [
      { kind: 'message', id: 'mf', startedAt: 1, updatedAt: 2, text: 'fast-clipped', turn: 1, truncated: true, totalChars: 20_000 },
    ],
  });
  for (const r of [runPinned, runSlow, runFast]) delete r.worktree;
  const runsById = new Map([
    [runPinned.runId, runPinned],
    [runSlow.runId, runSlow],
    [runFast.runId, runFast],
  ]);

  let slowSignal: AbortSignal | undefined;
  const slowGate = Promise.withResolvers<Response>();

  const h = await loadStatefulUiBundle(
    [
      "export { LocalAgentSessionInner } from './src/ui/LocalAgentSessionView.tsx';",
      "export { clearTurnFullOutputCache, ensureTurnFullOutput, getCachedTurnFullOutput } from './src/ui/features/runs/full-output.ts';",
    ].join('\n'),
    {
      window: { location },
      location,
      document: { baseURI: location.href },
      fetch: async (input: string | URL, init?: RequestInit) => {
        const url = new URL(input);
        if (url.pathname.endsWith('/status')) return Response.json({ agents: [], fresh: true });
        if (url.pathname.endsWith('/stream')) {
          const id = url.searchParams.get('runId')!;
          const target = runsById.get(id)!;
          return new Response(new ReadableStream({
            start(c) {
              c.enqueue(new TextEncoder().encode(`event: snapshot\ndata: ${JSON.stringify({ seq: 0, run: target })}\n\n`));
            },
          }));
        }
        if (url.pathname.endsWith('/runs') && url.searchParams.get('include') === 'result') {
          const id = url.searchParams.get('runId')!;
          const turn = Number(url.searchParams.get('turn'));
          if (id === 'run-slow') {
            slowSignal = init?.signal ?? undefined;
            return slowGate.promise;
          }
          return Response.json({
            runId: id,
            turn,
            status: 'completed',
            response: `FULL_OUTPUT_FOR_${id}`,
            totalChars: 20_000,
            totalBytes: 20_000,
            archived: false,
          });
        }
        return Response.json({ error: 'not_found' }, { status: 404 });
      },
    },
  );
  t.after(() => {
    h.exports.clearTurnFullOutputCache();
    h.resetHooks();
  });

  const tEn = makeT('en');
  const stripStyles = (html: string) => html.replace(/<style>[\s\S]*?<\/style>/g, '');

  // (a) Mount run-pinned and load full output, then flood >64 other cache entries and clear shared cache
  h.render(h.exports.LocalAgentSessionInner, { runId: 'run-pinned', t: tEn });
  await tick();
  h.render(h.exports.LocalAgentSessionInner, { runId: 'run-pinned', t: tEn });
  await tick();
  assert.match(stripStyles(h.render(h.exports.LocalAgentSessionInner, { runId: 'run-pinned', t: tEn }).html), /FULL_OUTPUT_FOR_run-pinned/);

  // Flood 70 unpinned entries into the shared cache — pinned entry must remain cached
  for (let i = 0; i < 70; i++) {
    await h.exports.ensureTurnFullOutput(`other-run-${i}`, 1);
  }
  assert.equal(h.exports.getCachedTurnFullOutput('run-pinned', 1)?.status, 'loaded');

  // Even after wiping the shared cache completely, mounted LocalAgentSessionInner retains local state (never stuck in loading)
  h.exports.clearTurnFullOutputCache();
  const afterEvictionHtml = stripStyles(h.render(h.exports.LocalAgentSessionInner, { runId: 'run-pinned', t: tEn }).html);
  assert.match(afterEvictionHtml, /FULL_OUTPUT_FOR_run-pinned/);
  assert.doesNotMatch(afterEvictionHtml, /Loading full output/);

  // (b) Switch from run-slow (pending request) to run-fast: stale request is aborted and ignored
  h.resetHooks();
  h.exports.clearTurnFullOutputCache();
  h.render(h.exports.LocalAgentSessionInner, { runId: 'run-slow', t: tEn });
  await tick();
  h.render(h.exports.LocalAgentSessionInner, { runId: 'run-slow', t: tEn });
  await tick();
  assert.ok(slowSignal, 'in-flight request for run-slow should receive an AbortSignal');
  assert.equal(slowSignal.aborted, false);

  // Switch mounted component to run-fast while run-slow is still pending
  h.render(h.exports.LocalAgentSessionInner, { runId: 'run-fast', t: tEn });
  await tick();
  h.render(h.exports.LocalAgentSessionInner, { runId: 'run-fast', t: tEn });
  await tick();
  assert.equal(slowSignal.aborted, true, 'switching runId must abort stale in-flight request');

  // Late resolution of run-slow must not overwrite run-fast or write into cache
  slowGate.resolve(Response.json({
    runId: 'run-slow',
    turn: 1,
    status: 'completed',
    response: 'STALE_SLOW_OUTPUT',
    totalChars: 20_000,
    totalBytes: 20_000,
    archived: false,
  }));
  await tick();
  const fastHtml = stripStyles(h.render(h.exports.LocalAgentSessionInner, { runId: 'run-fast', t: tEn }).html);
  assert.match(fastHtml, /FULL_OUTPUT_FOR_run-fast/);
  assert.doesNotMatch(fastHtml, /STALE_SLOW_OUTPUT/);
  assert.equal(h.exports.getCachedTurnFullOutput('run-slow', 1), undefined);
});

test('regression #6: LocalAgentResultToolView renders saved failed/killed turn error and pagination when tool call itself succeeded', async t => {
  const h = await loadStatefulUiBundle(
    "export { LocalAgentResultToolView } from './src/ui/LocalAgentToolViews.tsx';",
  );
  t.after(h.resetHooks);
  const tEn = makeT('en');
  const openDisclosure = () => ({ expanded: true, toggle: () => {} });

  // Saved failed turn with paginated error and block.isError = false, data.ok = undefined
  const failedTurnHtml = h.render(h.exports.LocalAgentResultToolView, {
    t: tEn,
    phase: 'result',
    block: {
      isError: false,
      call: { argsRaw: JSON.stringify({ run_id: 'lar-failed', turn: 2 }) },
      content: [{
        type: 'text',
        text: JSON.stringify({
          runId: 'lar-failed',
          turn: 2,
          status: 'failed',
          error: 'SAVED_TURN_FAILURE_TRACE',
          returnedChars: 120,
          totalChars: 600,
          hasMore: true,
          nextOffset: 120,
        }),
      }],
    },
    useDisclosure: openDisclosure,
  }).html;
  assert.match(failedTurnHtml, /data-state="error"/);
  assert.match(failedTurnHtml, /class="dtr-tv-error"/);
  assert.match(failedTurnHtml, /SAVED_TURN_FAILURE_TRACE/);
  assert.match(failedTurnHtml, /failed · 120\/600 chars…/);
  assert.match(failedTurnHtml, /next offset: 120/);

  // Saved killed turn with error text
  const killedTurnHtml = h.render(h.exports.LocalAgentResultToolView, {
    t: tEn,
    phase: 'result',
    block: {
      isError: false,
      call: { argsRaw: JSON.stringify({ run_id: 'lar-killed', turn: 1 }) },
      content: [{
        type: 'text',
        text: JSON.stringify({
          runId: 'lar-killed',
          turn: 1,
          status: 'killed',
          error: 'Cancelled by owner',
        }),
      }],
    },
    useDisclosure: openDisclosure,
  }).html;
  assert.match(killedTurnHtml, /data-state="error"/);
  assert.match(killedTurnHtml, /class="dtr-tv-error"/);
  assert.match(killedTurnHtml, /Cancelled by owner/);
});

test('abortable full-output readers share pending work and only the final cancellation stops it', async () => {
  const location = new URL('https://fixture.test/');
  const requests: Array<{ signal: AbortSignal; resolve: (result: Response) => void }> = [];
  const h = await loadStatefulUiBundle(
    "export { ensureTurnFullOutput, getCachedTurnFullOutput } from './src/ui/features/runs/full-output.ts';",
    { window: { location }, location, document: { baseURI: location.href },
      fetch: (_url, init) => new Promise<Response>(resolve => requests.push({ signal: init.signal, resolve })) });
  const read = (id: number, c = new AbortController()) => h.exports.ensureTurnFullOutput('id', id, { signal: c.signal });
  const a = new AbortController(), b = new AbortController();
  const first = read(1, a), second = read(1, b);
  assert.equal(requests.length, 1);
  a.abort();
  assert.equal(await first, undefined);
  assert.equal(requests[0]!.signal.aborted, false);
  requests[0]!.resolve(Response.json({ runId: 'id', turn: 1, response: 'full' }));
  assert.equal((await second).text, 'full');
  const last = read(2, b);
  b.abort();
  assert.equal(await last, undefined);
  assert.equal(requests[1]!.signal.aborted, true);
  const huge = read(3);
  requests[2]!.resolve(Response.json({ runId: 'id', turn: 3, response: 'x'.repeat(4_194_305) }));
  assert.equal((await huge).status, 'loaded');
  assert.equal(h.exports.getCachedTurnFullOutput('id', 3), undefined);
});
