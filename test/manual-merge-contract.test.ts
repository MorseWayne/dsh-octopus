import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync } from 'node:fs';
import { fixture } from './fixtures/agent-merge.ts';
import { loadUiModule } from './fixtures/ui-bundle.ts';

test('actual storage and tracker records pass the browser contract and recover a dropped POST on a local branch', async t => {
  const f = fixture(t);
  f.git(f.repo, 'branch', 'feature');
  const first = await f.start('a', 'file-a'), second = await f.start('b', 'file-b', 'other');
  f.finish(first.id); f.finish(second.id);
  const { tracker } = f.tools;
  const snapshot = await f.tools.inspectWorktrees();
  const runs = tracker.list();
  for (const { id, wt } of [first, second]) {
    const item = snapshot.items.find(i => i.runId === id)!;
    assert.equal(item.runTurn, 1);
    assert.equal(item.directoryIdentity, wt.directoryIdentity);
    assert.equal(item.classification, 'pending_changes');
  }
  const actions: string[] = [];
  const origin = 'http://localhost';
  const { ManualFlow } = await loadUiModule('src/ui/manual-merge-client.ts', {
    window: { location: new URL(origin) },
    fetch: async (url: string, init: RequestInit) => {
      if (url.endsWith('/runs')) return Response.json({ runs: tracker.list() });
      assert.equal(new URL(url).pathname, f.route.path);
      const action = JSON.parse(String(init.body)).action;
      actions.push(action);
      const response = await f.route.fetch(new Request(url, { ...init, headers: { ...init.headers, origin } }));
      if (action === 'commit') throw new Error('response lost after publication');
      return response;
    },
  });
  const flow = new ManualFlow(runs, 'refs/heads/feature');
  await flow.load();
  assert.equal(flow.get().phase, 'ready', JSON.stringify(flow.get().failure));
  await flow.commit();
  assert.equal(flow.get().phase, 'unknown');
  await flow.refresh();
  assert.equal(flow.get().phase, 'ask');
  assert.equal(f.git(f.repo, 'rev-parse', 'main'), f.base);
  assert.equal(f.git(f.repo, 'rev-parse', 'feature'), flow.get().result.commit);
  assert.deepEqual(actions, ['targets', 'preflight', 'commit']);
  assert.ok(existsSync(first.wt.path) && existsSync(second.wt.path));
  await flow.clean();
  assert.equal(flow.get().phase, 'cleaned');
  assert.deepEqual(actions, ['targets', 'preflight', 'commit', 'cleanup']);
  assert.ok(!existsSync(first.wt.path) && !existsSync(second.wt.path));
});

test('authenticated manual route admits 100 members and rejects an oversized selection before dispatch', async () => {
  const { manualMergeRoute } = await import('../src/adapter/dsh/local-agent-run-routes.ts');
  const route = manualMergeRoute({ manualMerge: async () => ({ ok: true, action: 'targets', targets: [] }) });
  const request = (length: number) => route.fetch(new Request('http://localhost' + route.path, {
    method: 'POST', headers: { origin: 'http://localhost', 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'targets', members: Array.from({ length }, (_, i) => ({
      runId: 'r' + i, sessionId: 's', turn: 1,
    })) }),
  }));
  assert.equal((await request(100)).status, 200);
  assert.equal((await request(101)).status, 400);
});
