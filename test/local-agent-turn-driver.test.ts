import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { UserMessage } from '@deepseek-ai/dsh-llm';
import { LocalAgentRunTracker } from '../src/adapter/dsh/local-agent-tracker.ts';
import { LocalAgentTurnDriver, resultPage } from '../src/adapter/dsh/local-agent-turn-driver.ts';
import { DIRECT_RESULT_PAGE_BYTES, NOTICE_INLINE_BYTES } from '../src/core/local-agent-delivery.ts';

test('route one attributed background result to a live owner without turning it into a human instruction', async () => {
  for (const [status, wakeOnResult, expected, expectedWakes] of [
    ['idle', true, 'wake', 0],
    ['running', true, 'queue', 1],
    ['running', false, 'queue', 0],
    ['idle', false, 'queue', 0],
  ] as const) {
    const tracker = new LocalAgentRunTracker();
    const runId = tracker.start({ sessionId: 'lead', category: 'scout', description: 'test', background: true, readOnly: true });
    const notices: string[] = [];
    let wakes = 0;
    const record = (mode: string, message: UserMessage) => {
      notices.push(mode);
      assert.equal(message.source.kind, 'octopus-local-result');
      assert.equal(message.source.terminalResult, true);
      assert.equal(tracker.get(runId)?.resultPendingTurn, 1);
      assert.equal(tracker.turnResult(runId, 1)?.response, 'answer', 'result is available before notification');
      assert.deepEqual(JSON.parse((message.content[0] as {text: string}).text), { type: 'result', runId, turn: 1, status: 'completed', receipt: { source: 'worker', delivery: 'answer', acceptance: 'not_requested', sideEffects: 'unknown' }, body: 'answer' });
    };
    const owner = {
      id: 'lead', status,
      followup: (m: UserMessage) => record('wake', m),
      inject: (m: UserMessage) => record('queue', m),
      wake: () => { wakes++; },
    } as unknown as Agent;
    const driver = new LocalAgentTurnDriver(tracker, a => a === owner, { wakeOnResult }, assert.fail);
    await driver.launch(owner, runId, 1, true, async () => ({ status: 'completed', runId, turn: 1, response: 'answer', durationMs: 5 }));
    assert.deepEqual(notices, [expected]);
    assert.equal(wakes, expectedWakes);
    await driver.dispose();
  }
});

test('long failure diagnostics and successful text can be read without a split surrogate or an infinite cursor', () => {
  const result = { runId: 'r', turn: 1, status: 'failed' as const, error: 'x'.repeat(DIRECT_RESULT_PAGE_BYTES) + '🚀end' };
  const page = resultPage(result, 0);
  assert.ok('nextOffset' in page && typeof page.nextOffset === 'number');
  assert.equal(page.hasMore, true);
  assert.equal(page.totalChars, result.error.length);
  assert.equal(String(page.error) + String(resultPage(result, page.nextOffset).error), result.error);
  assert.throws(() => resultPage(result, result.error.indexOf('🚀') + 1), /offset/);
});

test('completion notices inline up to 16 KiB and deliver structured head+tail summaries on overflow', async () => {
  const tracker = new LocalAgentRunTracker();
  const notices: Record<string, unknown>[] = [];
  const owner = {
    id: 'lead',
    status: 'idle',
    followup: (m: UserMessage) => notices.push(JSON.parse((m.content[0] as { text: string }).text)),
    inject: (m: UserMessage) => notices.push(JSON.parse((m.content[0] as { text: string }).text)),
  } as unknown as Agent;
  const driver = new LocalAgentTurnDriver(tracker, a => a === owner, { wakeOnResult: true, modelWaitStallMs: 0 }, assert.fail);

  // 12 KiB fits cleanly under NOTICE_INLINE_BYTES (16 KiB) -> delivered verbatim as `body`.
  const mediumText = 'M'.repeat(12_000);
  const run1 = tracker.start({ sessionId: 'lead', category: 'scout', description: 'medium', background: true, readOnly: true });
  await driver.launch(owner, run1, 1, true, async () => ({ status: 'completed', runId: run1, turn: 1, response: mediumText, durationMs: 5 }));
  assert.equal(notices[0]?.body, mediumText);
  assert.equal(notices[0]?.readWith, undefined);

  // >16 KiB overflows cleanly with head+tail preview, totalChars/totalBytes, changedFiles, and readWith.
  const hugeText = 'BEGIN-SECTION ' + 'Z'.repeat(NOTICE_INLINE_BYTES + 4000) + ' END-CONCLUSION';
  const run2 = tracker.start({
    sessionId: 'lead', category: 'engineering', description: 'huge', background: true, readOnly: false,
    evidence: { changedFiles: ['src/a.ts', 'src/b.ts'] },
  });
  await driver.launch(owner, run2, 1, true, async () => ({ status: 'completed', runId: run2, turn: 1, response: hugeText, durationMs: 5 }));
  assert.equal(notices[1]?.body, undefined);
  assert.equal(notices[1]?.totalChars, hugeText.length);
  assert.equal(notices[1]?.totalBytes, Buffer.byteLength(hugeText, 'utf8'));
  assert.deepEqual(notices[1]?.changedFiles, ['src/a.ts', 'src/b.ts']);
  assert.match(String(notices[1]?.preview), /^BEGIN-SECTION.*chars omitted.*END-CONCLUSION$/s);
  assert.deepEqual(notices[1]?.readWith, { tool: 'local_agent_result', run_id: run2, turn: 1 });
  await driver.dispose();
});

test('waitOrDetach promotes slow foreground turns without cancelling when the foreground signal later aborts', async () => {
  const tracker = new LocalAgentRunTracker();
  const runId = tracker.start({ sessionId: 'lead', category: 'scout', description: 'slow', background: false, readOnly: true });
  const notices: Record<string, unknown>[] = [];
  const owner = {
    id: 'lead',
    status: 'idle',
    followup: (m: UserMessage) => notices.push(JSON.parse((m.content[0] as { text: string }).text)),
    inject: (m: UserMessage) => notices.push(JSON.parse((m.content[0] as { text: string }).text)),
  } as unknown as Agent;
  const driver = new LocalAgentTurnDriver(tracker, a => a === owner, { foregroundDetachMs: 30, modelWaitStallMs: 0 }, assert.fail);
  const fg = new AbortController();
  const gate = Promise.withResolvers<void>();
  let aborted = false;

  const done = driver.launch(owner, runId, 1, false, async signal => {
    signal.addEventListener('abort', () => { aborted = true; }, { once: true });
    await gate.promise;
    return { status: 'completed', runId, turn: 1, response: 'done after detach', durationMs: 60 };
  }, fg.signal);

  const outcome = await driver.waitOrDetach(runId, done, () => ({ status: 'background', detached: true, runId, turn: 1 }));
  assert.deepEqual(outcome, { status: 'background', detached: true, runId, turn: 1 });
  assert.equal(tracker.get(runId, false)?.background, true);

  // Aborting the old foreground signal after detach must NOT kill the backgrounded run.
  fg.abort(new Error('foreground caller closed'));
  assert.equal(aborted, false);

  gate.resolve();
  await done;
  assert.equal(notices.length, 1);
  assert.equal(notices[0]?.type, 'result');
  assert.equal(notices[0]?.body, 'done after detach');
  assert.equal(tracker.get(runId)?.resultPendingTurn, 1);
  await driver.dispose();
});

test('stall watchdog emits non-destructive waiting/tool-quiet notices once per stretch and clears on activity', async () => {
  const tracker = new LocalAgentRunTracker();
  const runId = tracker.start({ sessionId: 'lead', category: 'code-review', description: 'stall test', background: true, readOnly: true });
  const notices: Record<string, unknown>[] = [];
  const record = (m: UserMessage) => {
    const payload = JSON.parse((m.content[0] as { text: string }).text);
    assert.equal(m.source.kind, 'octopus-local-result');
    assert.equal(m.source.terminalResult, payload.type === 'result' ? true : undefined);
    notices.push(payload);
  };
  const owner = {
    id: 'lead',
    status: 'idle',
    followup: record,
    inject: record,
  } as unknown as Agent;
  const driver = new LocalAgentTurnDriver(
    tracker,
    a => a === owner,
    { modelWaitStallMs: 40, toolQuietStallMs: 55 },
    assert.fail,
  );
  const gate = Promise.withResolvers<void>();

  const done = driver.launch(owner, runId, 1, true, async () => {
    await gate.promise;
    return { status: 'completed', runId, turn: 1, response: 'recovered ok', durationMs: 220 };
  });

  // 1) Model silence triggers a single 'waiting' stall notice without cancelling.
  await new Promise(r => setTimeout(r, 95));
  assert.equal(notices.filter(n => n.type === 'stall').length, 1);
  assert.equal(notices[0]?.kind, 'waiting');

  // 2) Activity resumes with a running tool -> clears stall and switches to tool-quiet limit.
  driver.noteActivity(runId, { kind: 'tool', summary: 'run_command: npm test', toolStatus: 'running' });
  await new Promise(r => setTimeout(r, 95));
  const stalls = notices.filter(n => n.type === 'stall');
  assert.equal(stalls.length, 2);
  assert.equal(stalls[1]?.kind, 'tool-quiet');
  assert.equal(stalls[1]?.tool, 'run_command: npm test');

  // 3) Task still completes normally and delivers its result.
  driver.noteActivity(runId, { kind: 'tool', summary: 'run_command: npm test', toolStatus: 'completed' });
  gate.resolve();
  await done;
  const results = notices.filter(n => n.type === 'result');
  assert.equal(results.length, 1);
  assert.equal(results[0]?.status, 'completed');
  assert.equal(results[0]?.body, 'recovered ok');
  await driver.dispose();
});

test('direct foreground cap measures serialized JSON payload including metadata and preserves foreground metadata', async () => {
  const tracker = new LocalAgentRunTracker();
  const runId = tracker.start({ sessionId: 'lead', category: 'deep', description: 'fg cap', background: false, readOnly: false });
  const owner = {
    id: 'lead',
    status: 'idle',
    followup: () => {},
    inject: () => {},
  } as unknown as Agent;
  const driver = new LocalAgentTurnDriver(tracker, a => a === owner, { modelWaitStallMs: 0 }, assert.fail);

  // Raw response is 50_000 bytes (< 64_000), but JSON escaping of quotes + metadata pushes
  // serialized JSON well past DIRECT_RESULT_PAGE_BYTES (64_000).
  const rawResponse = '"'.repeat(50_000);
  const out = await driver.launch(owner, runId, 1, false, async () => ({
    status: 'completed',
    runId,
    turn: 1,
    response: rawResponse,
    durationMs: 420,
    agent: 'codex',
    agentLabel: 'Codex',
    model: 'gpt-5.4',
    effort: 'high',
    category: 'deep',
    readOnly: false,
    selectionMode: 'auto',
  }));

  assert.ok(Buffer.byteLength(JSON.stringify(out), 'utf8') <= DIRECT_RESULT_PAGE_BYTES);
  assert.deepEqual(tracker.listWorkingSet('lead'), []);
  assert.equal(out.agent, 'codex');
  assert.equal(out.agentLabel, 'Codex');
  assert.equal(out.model, 'gpt-5.4');
  assert.equal(out.effort, 'high');
  assert.equal(out.category, 'deep');
  assert.equal(out.durationMs, 420);
  assert.equal(out.readOnly, false);
  assert.equal(out.selectionMode, 'auto');
  assert.equal(out.totalChars, rawResponse.length);
  assert.equal(out.hasMore, true);
  assert.ok(typeof out.nextOffset === 'number' && out.nextOffset > 0 && out.nextOffset < rawResponse.length);

  // Oversized taskReport (> 64 KiB) degrades gracefully to a bounded completed envelope instead of throwing.
  const runId2 = tracker.start({ sessionId: 'lead', category: 'deep', description: 'huge report', background: false, readOnly: true });
  const out2 = await driver.launch(owner, runId2, 1, false, async () => ({
    status: 'completed',
    runId: runId2,
    turn: 1,
    response: 'Short completed response',
    durationMs: 310,
    agent: 'codex',
    agentLabel: 'Codex',
    model: 'gpt-5.4',
    category: 'deep',
    taskReport: {
      runId: runId2,
      turn: 1,
      outcome: 'completed',
      summary: 'R'.repeat(66_000),
      evidence: [],
      changedFiles: [],
      gaps: [],
    },
  }));
  assert.ok(Buffer.byteLength(JSON.stringify(out2), 'utf8') <= DIRECT_RESULT_PAGE_BYTES);
  assert.equal(out2.status, 'completed');
  assert.equal(out2.metadataOmitted, true);
  assert.equal(out2.hasMore, true);
  assert.equal(out2.nextOffset, 0);
  assert.equal(out2.agentLabel, 'Codex');
  assert.deepEqual(out2.readWith, { tool: 'local_agent_result', run_id: runId2, turn: 1 });
  await driver.dispose();
});

for (const outcome of ['success', 'throw', 'pre-abort'] as const)
test('pre-opened resources are released before publishing ' + outcome, async () => {
  const tracker = new LocalAgentRunTracker();
  const driver = new LocalAgentTurnDriver(tracker, () => true, {}, assert.fail);
  const runId = tracker.start({ category: 'scout', description: 'turn', background: false, readOnly: true });
  const steps: string[] = [];
  const released = Promise.withResolvers<void>();
  const done = driver.launch(undefined, runId, 1, false, async () => {
    steps.push('work');
    if (outcome === 'throw') throw new Error('worker failure');
    return { status: 'completed', runId, turn: 1, durationMs: 1, response: 'ok' };
  }, outcome === 'pre-abort' ? AbortSignal.abort() : undefined, async () => {
    steps.push('dispose');
    await released.promise;
  });
  await new Promise(resolve => setImmediate(resolve));
  const during = tracker.turnResult(runId, 1);
  released.resolve();
  if (outcome === 'success') await done;
  else await assert.rejects(done);
  assert.equal(during, undefined);
  assert.deepEqual(steps, outcome === 'pre-abort' ? ['dispose'] : ['work', 'dispose']);
  assert.equal(tracker.turnResult(runId, 1)?.status, outcome === 'success' ? 'completed' : outcome === 'throw' ? 'failed' : 'killed');
  await driver.dispose();
});

test('cross-session capacity includes isolated cleanup and releases slots after work drains', async () => {
  const tracker = new LocalAgentRunTracker();
  const driver = new LocalAgentTurnDriver(tracker, () => true, { maxConcurrentTotal: 1 }, assert.fail);
  const a = { id: 'a' } as Agent, b = { id: 'b' } as Agent;
  const task = { sessionId: 'a', category: 'scout', description: 'test', background: false, readOnly: true };
  const runId = tracker.start(task);
  const release = Promise.withResolvers<void>();
  const done = driver.launch(a, runId, 1, false, async () => {
    await release.promise;
    return { status: 'completed', runId, turn: 1, response: 'ok', durationMs: 1 };
  });
  assert.throws(() => driver.checkAdmission(b), /across sessions/);
  assert.throws(() => driver.reserveMaintenance(), /across sessions/);
  release.resolve();
  await done;
  const reservation = driver.reserveMaintenance();
  assert.throws(() => driver.checkAdmission(b), /across sessions/);
  reservation[Symbol.dispose]();
  driver.checkAdmission(b);
  await driver.dispose();
});

test('coordinator gets a bounded conclusion and a turn-pinned path to the full report', async () => {
  const tracker = new LocalAgentRunTracker();
  const notices: any[] = [];
  const owner = { id: 'lead', status: 'idle', followup: (m: UserMessage) =>
    notices.push(JSON.parse((m.content[0] as { text: string }).text)) } as unknown as Agent;
  const driver = new LocalAgentTurnDriver(tracker, () => true, {}, assert.fail, () => true);
  const runId = tracker.start({ sessionId: 'lead', category: 'deep', description: 'implementation',
    background: true, readOnly: false, requireTaskReport: true, evidence: { changedFiles: ['a.ts', 'b.ts'] } });
  const report = { runId, turn: 1, outcome: 'partial', summary: 'Auth boundary checked',
    tests: { passed: 2, failed: 1, skipped: 0 }, gaps: ['integration failed', 'retry pending'],
    changedFiles: ['a.ts'], evidence: Array(12).fill('完整验证详情'.repeat(160)) };
  const response = 'progress\n```task-report\n' + JSON.stringify(report) + '\n```';
  await driver.launch(owner, runId, 1, true, async () => ({ status: 'completed', runId, turn: 1, response, durationMs: 1 }));
  const [notice] = notices;
  assert.equal(notice.preview, report.summary);
  assert.equal(notice.firstGap, report.gaps[0]);
  assert.equal(notice.gapCount, 2);
  assert.equal(notice.receipt.acceptance, 'incomplete');
  assert.deepEqual(notice.receipt.reportedTests, report.tests);
  assert.equal(notice.changedFilesCount, 2);
  assert.deepEqual(notice.readWith, { tool: 'local_agent_result', run_id: runId, turn: 1, view: 'content' });
  assert.ok(Buffer.byteLength(JSON.stringify(notice)) < 1000);
  const saved = tracker.turnResult(runId, 1)!;
  assert.deepEqual(saved.taskReport, report);
  let read = '', offset = 0;
  do {
    const page = resultPage(saved, offset, { view: notice.readWith.view, budgetBytes: 8192 });
    read += page.response;
    if (!page.hasMore) break;
    assert.ok(page.nextOffset > offset);
    offset = page.nextOffset;
  } while (true);
  assert.equal(read, response);
  await driver.dispose();
});
