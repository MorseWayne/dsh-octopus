import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Agent } from '@deepseek-ai/dsh-agent';
import type { UserMessage } from '@deepseek-ai/dsh-llm';
import { LocalAgentRunTracker } from '../src/adapter/dsh/local-agent-tracker.ts';
import { LocalAgentTurnDriver, resultPage } from '../src/adapter/dsh/local-agent-turn-driver.ts';

test('route one attributed background result to a live owner without turning it into a human instruction', async () => {
  for (const [status, wakeOnResult, expected] of [
    ['idle', true, 'wake'], ['running', true, 'queue'], ['idle', false, 'queue'],
  ] as const) {
    const tracker = new LocalAgentRunTracker();
    const runId = tracker.start({ sessionId: 'lead', category: 'scout', description: 'test', background: true, readOnly: true });
    const notices: string[] = [];
    const record = (mode: string, message: UserMessage) => {
      notices.push(mode);
      assert.equal(message.source.kind, 'team-router-local-result');
      assert.equal(tracker.turnResult(runId, 1)?.response, 'answer', 'result is available before notification');
      assert.deepEqual(JSON.parse((message.content[0] as {text: string}).text), { type: 'result', runId, turn: 1, status: 'completed', receipt: { source: 'worker', delivery: 'answer', acceptance: 'not_requested', sideEffects: 'unknown' }, body: 'answer' });
    };
    const owner = { id: 'lead', status, followup: (m: UserMessage) => record('wake', m), inject: (m: UserMessage) => record('queue', m) } as unknown as Agent;
    const driver = new LocalAgentTurnDriver(tracker, a => a === owner, { wakeOnResult }, assert.fail);
    await driver.launch(owner, runId, 1, true, async () => ({ status: 'completed', runId, turn: 1, response: 'answer', durationMs: 5 }));
    assert.deepEqual(notices, [expected]);
    await driver.dispose();
  }
});

test('long failure diagnostics and successful text can be read without a split surrogate or an infinite cursor', () => {
  const result = { runId: 'r', turn: 1, status: 'failed' as const, error: 'x'.repeat(12 * 1024 - 1) + '🚀end' };
  const page = resultPage(result, 0);
  assert.ok('nextOffset' in page && typeof page.nextOffset === 'number');
  assert.equal(page.error! + resultPage(result, page.nextOffset).error!, result.error);
  assert.throws(() => resultPage(result, page.nextOffset + 1), /offset/);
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
  await driver.dispose();
});

test('stall watchdog emits non-destructive waiting/tool-quiet notices once per stretch and clears on activity', async () => {
  const tracker = new LocalAgentRunTracker();
  const runId = tracker.start({ sessionId: 'lead', category: 'code-review', description: 'stall test', background: true, readOnly: true });
  const notices: Record<string, unknown>[] = [];
  const owner = {
    id: 'lead',
    status: 'idle',
    followup: (m: UserMessage) => notices.push(JSON.parse((m.content[0] as { text: string }).text)),
    inject: (m: UserMessage) => notices.push(JSON.parse((m.content[0] as { text: string }).text)),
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
