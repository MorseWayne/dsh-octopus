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
      assert.deepEqual(JSON.parse((message.content[0] as {text: string}).text), { type: 'result', runId, turn: 1, status: 'completed', body: 'answer' });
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
