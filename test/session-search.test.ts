import assert from 'node:assert/strict';
import test from 'node:test';
import { matchingOwners } from '../src/ui/session-search.ts';

test('DSH search passes only query and cursor, deduplicates IDs and preserves partial coverage', async () => {
  const seen: unknown[] = [];
  const page = await matchingOwners(async function* (request) {
    seen.push(request);
    yield { type: 'matches', items: [{ sessionId: 'a', excerpt: 'private' }] };
    if (request.seen) yield { type: 'matches', items: [{ sessionId: 'b' }] };
    yield { type: 'done', available: true, complete: false, hasMore: !request.seen };
  }, ' review ', new AbortController().signal);
  assert.deepEqual(page, { ids: new Set(['a', 'b']), complete: false });
  assert.deepEqual(seen, [{ query: 'review', archived: 'include' },
    { query: 'review', archived: 'include', continuation: true, expanded: true, seen: ['a'] }]);
});

test('DSH search stops repeated pages, handles cancellation and unavailable services', async () => {
  const controller = new AbortController();
  const page = await matchingOwners(async function* () {
    yield { type: 'done', available: true, complete: true, hasMore: true };
  }, 'abc', controller.signal);
  assert.equal(page.complete, false);
  await assert.rejects(matchingOwners(async function* () {
    yield { type: 'done', available: false, complete: false, hasMore: false };
  }, 'abc', controller.signal), /unavailable/);
  await assert.rejects(matchingOwners(async function* () {
    controller.abort();
    yield { type: 'matches', items: [{ sessionId: 'late' }] };
  }, 'abc', controller.signal), { name: 'AbortError' });
});
