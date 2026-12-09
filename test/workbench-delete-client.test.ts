import assert from 'node:assert/strict';
import { test } from 'node:test';
import { deleteLocalAgentRun } from '../src/ui/local-agent-runs-client.ts';

test('delete client sends opt-in discard and preserves failure feedback', async t => {
  const root = globalThis as unknown as { window?: unknown; document?: unknown; fetch: typeof fetch };
  const priorWindow = root.window, priorDocument = root.document, priorFetch = root.fetch;
  t.after(() => { root.window = priorWindow; root.document = priorDocument; root.fetch = priorFetch; });
  root.window = { location: { origin: 'http://fixture.test', href: 'http://fixture.test/dsh/' } };
  root.document = { baseURI: 'http://fixture.test/dsh/' };
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  root.fetch = async (url, init) => { requests.push({ url: String(url), ...(init ? { init } : {}) }); return Response.json({ ok: true, runId: 'run-1' }); };
  assert.deepEqual(await deleteLocalAgentRun('run-1'), { ok: true, runId: 'run-1' });
  assert.equal(requests[0]!.url, 'http://fixture.test/dsh/api/team-router/local-agents/runs/delete');
  assert.deepEqual(JSON.parse(String(requests[0]!.init?.body)), { runId: 'run-1' });
  await deleteLocalAgentRun('run-1', { discardWorktree: true });
  assert.deepEqual(JSON.parse(String(requests[1]!.init?.body)), { runId: 'run-1', discardWorktree: true });
  root.fetch = async () => Response.json({ ok: false, error: 'worktree failed' }, { status: 500 });
  assert.deepEqual(await deleteLocalAgentRun('run-1'), { ok: false, error: 'worktree failed' });
  root.fetch = async () => { throw new Error('offline'); };
  assert.deepEqual(await deleteLocalAgentRun('run-1'), { ok: false, error: 'offline' });
});
