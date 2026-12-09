import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, mkdirSync, readFileSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { LocalAgentRunTracker, localAgentDeleteRoute, localAgentStreamRoute, installLocalAgentRunRoutes } from '../src/adapter/dsh/local-agent-tracker.ts';
import { LocalAgentTools } from '../src/adapter/dsh/local-agent-tools.ts';
import { createLocalAgentWorktree } from '../src/adapter/dsh/local-agent-worktree.ts';
import type { LocalAgentWorktreeInfo } from '../src/core/local-agent-runs.ts';

const input = { background: true, category: 'code', description: 'Test task', readOnly: false, sessionId: 'parent' };
function actions(tracker: LocalAgentRunTracker) {
  return new LocalAgentTools({ logger: { warn() {} } } as never, {} as never, { tracker }).routeActions();
}
function post(path: string, body: string) { return new Request(`http://localhost${path}`, { method: 'POST', body }); }

test('tracker delete persists and sends list snapshot and detail not_found immediately', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'oct-delete-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const storagePath = join(dir, 'runs.json'); const tracker = new LocalAgentRunTracker({ storagePath });
  const id = tracker.start(input); tracker.finish(id, { phase: 'completed', response: 'done' });
  const historyPath = join(`${storagePath}.turns`, createHash('sha256').update(id).digest('hex'));
  assert.ok(existsSync(historyPath));
  const events: string[] = []; tracker.subscribe(change => events.push(`${change.type}:${change.runId}:${change.sessionId}`));
  const listCtrl = new AbortController(), detailCtrl = new AbortController();
  const stream = localAgentStreamRoute(tracker);
  const list = (await stream.fetch(new Request('http://localhost/api/team-router/local-agents/runs/stream', { signal: listCtrl.signal }))).body!.getReader();
  const detail = (await stream.fetch(new Request(`http://localhost/api/team-router/local-agents/runs/stream?runId=${id}`, { signal: detailCtrl.signal }))).body!.getReader();
  await list.read(); await detail.read();
  tracker.appendEvent(id, 'message', 'pending update');
  assert.equal(tracker.delete(id), true); assert.equal(tracker.delete(id), false);
  const decoder = new TextDecoder();
  assert.match(decoder.decode((await list.read()).value), /event: snapshot\ndata: {"runs":\[\]}/);
  assert.match(decoder.decode((await detail.read()).value), /event: not_found/);
  assert.deepEqual(events, [`delete:${id}:parent`]);
  assert.deepEqual(JSON.parse(readFileSync(storagePath, 'utf8')).runs, []);
  assert.equal(existsSync(historyPath), false);
  assert.equal(new LocalAgentRunTracker({ storagePath }).get(id), undefined);
  assert.equal((await stream.fetch(new Request(`http://localhost/api/team-router/local-agents/runs/stream?runId=${id}`))).status, 404);
  listCtrl.abort(); detailCtrl.abort(); await list.cancel(); await detail.cancel();
});

test('delete route validates, authenticates, and propagates errors', async () => {
  const tracker = new LocalAgentRunTracker(); const route = localAgentDeleteRoute(actions(tracker));
  assert.equal(route.auth, 'required');
  for (const body of ['{', '{}', '{"runId":" "}', '{"runId":"x","discardWorktree":"true"}', '{"runId":"x","onlySettled":1}']) {
    const res = await route.fetch(post(route.path, body)); assert.equal(res.status, 400); assert.equal(res.headers.get('cache-control'), 'no-store');
  }
  assert.equal((await route.fetch(post(route.path, '{"runId":"missing"}'))).status, 404);
  const id = tracker.start(input); let reason = ''; tracker.setCancel(id, value => { reason = value ?? ''; setTimeout(() => tracker.finish(id, { phase: 'killed' }), 5); });
  const pending = route.fetch(post(route.path, JSON.stringify({ runId: id })));
  assert.ok(tracker.get(id));
  const response = await pending;
  assert.equal(response.status, 200); assert.deepEqual(await response.json(), { ok: true, runId: id });
  assert.equal(reason, 'Deleted from UI'); assert.equal(tracker.get(id), undefined);
});

test('deletion preserves worktrees by default, discards on request, and keeps records on failure', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'oct-wt-delete-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, 'repo'); mkdirSync(repo);
  const git = async (...args: string[]) => (await promisify(execFile)('git', args, { cwd: repo })).stdout;
  await git('init', '-q'); writeFileSync(join(repo, 'file'), 'base'); await git('add', 'file'); await git('-c', 'user.name=Fixture', '-c', 'user.email=f@example.invalid', 'commit', '-qm', 'base');
  const tracker = new LocalAgentRunTracker(); const deleteRun = actions(tracker).delete!;
  const keep = await createLocalAgentWorktree(repo, 'keep', join(dir, 'trees'));
  const keepId = tracker.start({ ...input, worktree: keep }); tracker.finish(keepId, { phase: 'completed' });
  assert.equal((await deleteRun(keepId, { onlySettled: true })).ok, false);
  assert.equal((await deleteRun(keepId)).ok, true); assert.ok(existsSync(keep.path)); assert.match(await git('branch', '--list', keep.branch), /team-router\/keep/);
  const discard = await createLocalAgentWorktree(repo, 'discard', join(dir, 'trees'));
  const discardId = tracker.start({ ...input, worktree: discard }); tracker.finish(discardId, { phase: 'completed' });
  assert.equal((await deleteRun(discardId, { discardWorktree: true })).ok, true); assert.equal(existsSync(discard.path), false); assert.equal((await git('branch', '--list', discard.branch)).trim(), '');
  const active = await createLocalAgentWorktree(repo, 'active', join(dir, 'trees'));
  const activeId = tracker.start({ ...input, worktree: active });
  let finishActive: (() => void) | undefined;
  tracker.setCancel(activeId, () => { finishActive = () => { tracker.finish(activeId, { phase: 'killed' }); }; });
  const pendingDelete = deleteRun(activeId, { discardWorktree: true });
  assert.ok(finishActive); assert.ok(tracker.get(activeId)); assert.ok(existsSync(active.path));
  finishActive();
  assert.equal((await pendingDelete).ok, true); assert.equal(existsSync(active.path), false);
  const broken: LocalAgentWorktreeInfo = { ...discard, path: join(dir, 'missing'), repoRoot: join(dir, 'missing-repo') };
  const brokenId = tracker.start({ ...input, worktree: broken }); tracker.finish(brokenId, { phase: 'completed' });
  const failed = await deleteRun(brokenId, { discardWorktree: true }); assert.equal(failed.ok, false); if (!failed.ok) assert.equal(failed.status, 500);
  assert.ok(tracker.get(brokenId));
  const noCancelId = tracker.start(input); const noCancel = await deleteRun(noCancelId); assert.equal(noCancel.ok, false); assert.ok(tracker.get(noCancelId));
  const liveId = tracker.start(input); let cancelled = false; tracker.setCancel(liveId, () => { cancelled = true; });
  assert.equal((await deleteRun(liveId, { onlySettled: true })).ok, false); assert.equal(cancelled, false); assert.ok(tracker.get(liveId));
});

test('installer exposes both deletion paths', async () => {
  const routes: Array<{ path: string; auth?: string; fetch(req: Request): Promise<Response> }> = [];
  const ctx = { inject(_deps: string[], fn: (child: unknown) => void) { fn(this); }, get() { return { fetch: { register(route: typeof routes[number]) { routes.push(route); return () => {}; } } }; }, effect() {} };
  const tracker = new LocalAgentRunTracker(); installLocalAgentRunRoutes(ctx as never, tracker, actions(tracker));
  for (const path of ['/api/octopus/runs/delete', '/api/team-router/local-agents/runs/delete']) {
    const route = routes.find(r => r.path === path); assert.ok(route); assert.equal(route.auth, 'required');
    const id = tracker.start(input); tracker.finish(id, { phase: 'completed' });
    assert.equal((await route.fetch(post(path, JSON.stringify({ runId: id })))).status, 200); assert.equal(tracker.get(id), undefined);
  }
});
