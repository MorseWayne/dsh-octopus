import assert from 'node:assert/strict';
import { test } from 'node:test';
import { RunDraftStore } from '../src/ui/run-drafts.ts';
import { queueLocalAgentAction, resumeLocalAgentRun } from '../src/ui/local-agent-runs-client.ts';

test('switching tasks restores exact text and a late acknowledgement clears only the submitted revision', async () => {
  const store = new RunDraftStore();
  const watch = (id: string) => store.subscribe(id, () => {});
  let leaveA = watch('a');
  const input = '  first\nline ';
  store.set('a', input);
  const pending = Promise.withResolvers<{ ok: true }>();
  const sent = store.send('a', store.read('a'), 'send', () => pending.promise);
  leaveA();
  const leaveB = watch('b');
  assert.equal(store.read('b'), undefined);
  store.set('b', 'independent');
  leaveB();
  leaveA = watch('a');
  assert.equal(store.read('a')?.text, input);
  assert.equal(store.read('a')?.pending, 'send');
  const duplicate = await store.send('a', store.read('a'), 'send', () => assert.fail('duplicate request'));
  assert.equal(duplicate, undefined);
  store.set('a', 'replacement');
  store.set('a', input);
  pending.resolve({ ok: true });
  await sent;
  assert.equal(store.read('a')?.text, input);

  let notifications = 0;
  const stop = store.subscribe('a', () => notifications++);
  const second = Promise.withResolvers<{ ok: true }>();
  const retry = store.send('a', store.read('a'), 'send', () => second.promise);
  leaveA();
  second.resolve({ ok: true });
  await retry;
  assert.equal(notifications, 2);
  assert.equal(store.read('a'), undefined);
  assert.equal(store.read('b')?.text, 'independent');
  stop();
});

test('only inactive text counts against the retention limits', () => {
  const store = new RunDraftStore();
  const close = store.subscribe('active', () => {});
  const large = 'x'.repeat(1024 * 1024);
  store.set('active', large + 'x');
  for (let i = 0; i < 41; ++i) store.set(String(i), 'x');
  assert.equal(store.read('0'), undefined);
  assert.equal(store.read('1')?.text, 'x');
  store.set('recent', large);
  assert.equal(store.read('40'), undefined);
  assert.equal(store.read('recent')?.text, large);
  assert.equal(store.read('active')?.text.length, large.length + 1);
  close();
  assert.equal(store.read('active'), undefined);
  assert.equal(store.read('recent')?.text, large);
});

test('resume, enqueue and steer keep text until the endpoint confirms success', async t => {
  const browser = globalThis as unknown as { window?: Window };
  const previous = browser.window;
  browser.window = { location: new URL('http://fixture.test/') } as unknown as Window;
  t.after(() => { if (previous) browser.window = previous; else delete browser.window; });
  const request = t.mock.method(globalThis, 'fetch');
  const store = new RunDraftStore();
  for (const action of ['resume', 'enqueue', 'steer'] as const) {
    store.set('a', action, 4);
    const send = () => store.send('a', store.read('a'), action === 'steer' ? 'steer' : 'send', () => action === 'resume'
      ? resumeLocalAgentRun('a', action) : queueLocalAgentAction('a', { action, prompt: action }));
    for (const response of [new Response('invalid'), Response.json({}), Response.json({ ok: false, error: 'busy' }, { status: 409 })]) {
      request.mock.mockImplementationOnce(async () => response);
      assert.equal((await send())?.ok, false);
      assert.equal(store.read('a')?.text, action);
      assert.equal(store.read('a')?.turn, 4);
    }
    request.mock.mockImplementationOnce(async () => { throw new Error('offline'); });
    assert.equal((await send())?.ok, false);
    assert.equal(store.read('a')?.text, action);
    assert.equal(store.read('a')?.pending, undefined);
    assert.equal(store.read('a')?.error, 'offline');
    request.mock.mockImplementationOnce(async () => Response.json({ ok: true, turn: 2 }));
    assert.equal((await send())?.ok, true);
    assert.equal(store.read('a'), undefined);
  }
});
