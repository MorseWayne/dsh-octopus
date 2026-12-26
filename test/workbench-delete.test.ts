import { fixture } from './fixtures/agent-merge.ts';
import { runDetailPath } from './run-store-fixture.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openSync, closeSync, renameSync, mkdtempSync, mkdirSync, readFileSync, existsSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { LocalAgentRunTracker } from '../src/adapter/dsh/local-agent-tracker.ts';
import { localAgentDeleteRoute, localAgentStreamRoute, installLocalAgentRunRoutes } from '../src/adapter/dsh/local-agent-run-routes.ts';
import { LocalAgentTools } from '../src/adapter/dsh/local-agent-tools.ts';
import { createLocalAgentWorktree } from '../src/adapter/dsh/local-agent-worktree.ts';
import type { LocalAgentWorktreeInfo } from '../src/core/local-agent-runs.ts';

const input = { background: true, category: 'code', description: 'Test task', readOnly: false, sessionId: 'parent' };
function actions(tracker: LocalAgentRunTracker, stateDir?: string) {
  return new LocalAgentTools({ logger: { warn() {} } } as never, {} as never, { tracker, ...(stateDir && { stateDir }) }).routeActions();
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
  const list = (await stream.fetch(new Request('http://localhost/api/octopus/runs/stream', { signal: listCtrl.signal }))).body!.getReader();
  const detail = (await stream.fetch(new Request(`http://localhost/api/octopus/runs/stream?runId=${id}`, { signal: detailCtrl.signal }))).body!.getReader();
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
  assert.equal((await stream.fetch(new Request(`http://localhost/api/octopus/runs/stream?runId=${id}`))).status, 404);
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

test('bulk cleanup rechecks outstanding work and archive state on the server', async () => {
  const tracker = new LocalAgentRunTracker();
  const ops = actions(tracker);
  const clear = (id: string) => ops.delete!(id, { onlySettled: true });
  const answer = tracker.start(input), question = tracker.start(input), archived = tracker.start(input);
  tracker.finish(answer, { phase: 'completed', notify: true, response: 'unseen' });
  tracker.finish(question, { phase: 'completed', pendingQuestion: { source: 'ask_coordinator', question: 'Which target?', askedAt: 1 } });
  tracker.finish(archived, { phase: 'completed' });
  await tracker.editSession(archived, 1, async () => ({ archived: true, result: undefined }));
  for (const id of [answer, question, archived]) {
    const result = await clear(id);
    assert.ok(!result.ok && result.status === 409);
    assert.ok(tracker.get(id));
  }
  tracker.acknowledgeResults(input.sessionId, 0, [{ runId: answer, turn: 1 }]);
  assert.equal((await clear(answer)).ok, true);
});

test('deletion preserves worktrees by default, discards on request, and keeps records on failure', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'oct-wt-delete-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, 'repo'); mkdirSync(repo);
  const git = async (...args: string[]) => (await promisify(execFile)('git', args, { cwd: repo })).stdout;
  await git('init', '-q'); writeFileSync(join(repo, 'file'), 'base'); await git('add', 'file'); await git('-c', 'user.name=Fixture', '-c', 'user.email=f@example.invalid', 'commit', '-qm', 'base');
  const tracker = new LocalAgentRunTracker(); const ops = actions(tracker, dir); const deleteRun = ops.delete!;
  const keep = await createLocalAgentWorktree(repo, 'keep', join(dir, 'worktrees'));
  const keepId = tracker.start({ ...input, worktree: keep }); tracker.finish(keepId, { phase: 'completed' });
  assert.equal((await deleteRun(keepId, { onlySettled: true })).ok, false);
  assert.equal((await deleteRun(keepId)).ok, true); assert.ok(existsSync(keep.path)); assert.match(await git('branch', '--list', keep.branch), /octopus\/keep/);
  const discard = await createLocalAgentWorktree(repo, 'discard', join(dir, 'worktrees'));
  const discardId = tracker.start({ ...input, worktree: discard }); tracker.finish(discardId, { phase: 'completed' });
  assert.equal((await deleteRun(discardId, { discardWorktree: true })).ok, false);
  const preview = await ops.discard!(discardId, 1);
  assert.ok(preview.ok && preview.pin);
  assert.equal((await deleteRun(discardId, { discardWorktree: true, pin: preview.pin })).ok, true); assert.equal(existsSync(discard.path), false); assert.equal((await git('branch', '--list', discard.branch)).trim(), '');
  const active = await createLocalAgentWorktree(repo, 'active', join(dir, 'worktrees'));
  const activeId = tracker.start({ ...input, worktree: active });
  let finishActive: (() => void) | undefined;
  tracker.setCancel(activeId, () => { finishActive = () => { tracker.finish(activeId, { phase: 'killed' }); }; });
  const pendingDelete = deleteRun(activeId, { discardWorktree: true });
  assert.ok(finishActive); assert.ok(tracker.get(activeId)); assert.ok(existsSync(active.path));
  finishActive();
  assert.equal((await pendingDelete).ok, false); assert.equal(existsSync(active.path), true);
  const broken: LocalAgentWorktreeInfo = { ...discard, path: join(dir, 'missing'), repoRoot: join(dir, 'missing-repo') };
  const brokenId = tracker.start({ ...input, worktree: broken }); tracker.finish(brokenId, { phase: 'completed' });
  const failed = await deleteRun(brokenId, { discardWorktree: true }); assert.equal(failed.ok, false); if (!failed.ok) assert.equal(failed.status, 409);
  assert.ok(tracker.get(brokenId));
  const noCancelId = tracker.start(input); const noCancel = await deleteRun(noCancelId); assert.equal(noCancel.ok, false); assert.ok(tracker.get(noCancelId));
  const liveId = tracker.start(input); let cancelled = false; tracker.setCancel(liveId, () => { cancelled = true; });
  assert.equal((await deleteRun(liveId, { onlySettled: true })).ok, false); assert.equal(cancelled, false); assert.ok(tracker.get(liveId));
});

test('installer exposes the owner-only deletion route', async () => {
  const routes: Array<{ path: string; auth?: string; fetch(req: Request): Promise<Response> }> = [];
  const ctx = { inject(_deps: string[], fn: (child: unknown) => void) { fn(this); }, get() { return { fetch: { register(route: typeof routes[number]) { routes.push(route); return () => {}; } } }; }, effect() {} };
  const tracker = new LocalAgentRunTracker(); installLocalAgentRunRoutes(ctx as never, tracker, actions(tracker));
  const path = '/api/octopus/runs/delete';
  const route = routes.find(r => r.path === path); assert.ok(route); assert.equal(route.auth, 'required');
  const id = tracker.start(input); tracker.finish(id, { phase: 'completed' });
  assert.equal((await route.fetch(post(path, JSON.stringify({ runId: id })))).status, 200); assert.equal(tracker.get(id), undefined);
});

const sessionSignal = new AbortController().signal;
const target = (runId: string) => ({ runId, turn: 1 });
const forget = (runId: string) => ({ ...target(runId), action: 'forget' as const, force: true });

test('force forget cancels before removing the checkout, branch, private shards, images and history', async t => {
  const f = fixture(t);
  const tracker = f.tools.tracker;
  const sessions = f.tools.routeActions().sessions!;
  const path = join(f.stateDir, 'local-agent-runs.json');
  const id = tracker.start({ ...input, sessionId: f.owner.id, images: [{ mimeType: 'image/png', dataBase64: 'YWJj' }] });
  const wt = await createLocalAgentWorktree(f.repo, id, join(f.stateDir, 'worktrees'));
  tracker.updateWorktree(id, wt);
  tracker.finish(id, { phase: 'completed', threadId: 'first' });
  f.tools.stopMaintenanceTimers();
  assert.equal(tracker.sessions()[0]?.worktreeStatus, 'active');
  const safe = await sessions({ action: 'batchForget', targets: [target(id)], force: false }, sessionSignal);
  assert.deepEqual(safe.batch?.skipped, [{ runId: id, reason: 'active_worktree' }]);
  await assert.rejects(sessions({ ...forget(id), force: false }, sessionSignal), /active_worktree/);
  assert.ok(tracker.prepareResume(id, 'second turn'));
  tracker.enqueuePrompt(id, { prompt: 'never run this' });
  const history = join(path + '.turns', createHash('sha256').update(id).digest('hex'));
  const images = join(f.stateDir, 'images', id);
  const detail = runDetailPath(path, id);
  for (const file of [detail, history, images, wt.path]) assert.ok(existsSync(file), file);
  let cancelled = false;
  tracker.setCancel(id, () => {
    cancelled = true;
    setImmediate(() => {
      assert.ok(existsSync(wt.path));
      assert.equal(tracker.get(id)?.queuedPrompts, undefined);
      tracker.finish(id, { phase: 'killed' });
      f.tools.stopMaintenanceTimers();
    });
  });
  const result = await sessions({ ...forget(id), turn: 2 }, sessionSignal);
  assert.equal(cancelled, true);
  assert.deepEqual(result, { sessions: [], freedWorktree: true });
  for (const file of [detail, history, images, wt.path]) assert.ok(!existsSync(file), file);
  assert.equal(f.git(f.repo, 'branch', '--list', wt.branch), '');
  assert.ok(!f.git(f.repo, 'worktree', 'list').includes(wt.path));
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).runs, []);
  assert.deepEqual(f.build().tracker.sessions(), []);
});

test('force batch reads retained cold receipts under repo locks and counts actual removals once', async t => {
  const f = fixture(t);
  const { tracker } = f.tools;
  const retained = await f.start('retained');
  f.finish(retained.id);
  const tree = { ...retained.wt, status: 'merged' as const };
  tracker.updateWorktree(retained.id, tree);
  const key = createHash('sha256').update(JSON.stringify([tree.path, tree.directoryIdentity])).digest('hex');
  const markers = ['manual-merge-retained', 'ai-covered-worktrees'].map(name => join(f.stateDir, name, key));
  for (const dir of markers) mkdirSync(dir, { recursive: true });
  const plain = tracker.start(input);
  tracker.finish(plain, { phase: 'completed' });
  const path = join(f.stateDir, 'local-agent-runs.json');
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  for (const row of manifest.runs) {
    row.savedSession = tracker.sessions().find(s => s.runId === row.runId);
    delete row.savedSession.worktreeStatus; // older v3 summary with sizes
  }
  writeFileSync(path, JSON.stringify(manifest));
  const tools = f.build();
  const sessions = tools.routeActions().sessions!;
  assert.equal(tools.tracker.get(retained.id), undefined);
  assert.equal(tools.tracker.get(plain), undefined);
  assert.equal(tools.tracker.sessions().find(s => s.runId === retained.id)?.worktreeStatus, 'merged');
  const ids = [retained.id, plain];
  for (const name of ['active', 'failed', 'missing', 'discarded', 'handed_off']) {
    const wt = await createLocalAgentWorktree(f.repo, name, join(f.stateDir, 'worktrees'));
    if (name === 'missing') {
      f.git(f.repo, 'worktree', 'remove', '--force', wt.path);
      f.git(f.repo, 'branch', '-D', wt.branch);
    }
    if (name === 'discarded' || name === 'handed_off') wt.status = name;
    if (name === 'failed') wt.agentMerge = { status: 'needs_attention', outcome: 'skipped',
      stage: 'awaiting_decision', turn: 1, plannedCommit: f.base };
    const id = tools.tracker.start({ ...input, worktree: wt });
    tools.tracker.finish(id, { phase: name === 'failed' ? 'failed' : 'completed' });
    tools.stopMaintenanceTimers();
    if (name === 'active') tools.tracker.enqueuePrompt(id, { prompt: 'queued' });
    ids.push(id);
  }
  tools.tracker.flushToDisk();
  const freedBytes = tools.tracker.sessions().reduce((total, row) => total + row.storageBytes!, 0);
  const targets = ids.map(target);
  // Hold a hot sibling's lock. A cold run must resolve the same repository.
  await tools['maintenance'].withWorktreeWrite(ids[2]!, async () => {
    await assert.rejects(sessions(forget(retained.id), sessionSignal), /busy/);
    const { batch } = await sessions({ action: 'batchForget', targets: [targets[0]!], force: true }, sessionSignal);
    assert.deepEqual(batch?.skipped, [{ runId: retained.id, reason: 'busy' }]);
    assert.ok(existsSync(tree.path));
  });
  const result = await sessions({ action: 'batchForget', targets: [...targets, targets[0]!], force: true }, sessionSignal);
  assert.deepEqual(result.batch, { action: 'batchForget', requested: ids.length, succeeded: ids.length,
    skipped: [], freedWorktrees: 5, freedBytes });
  assert.deepEqual(result.sessions, []);
  for (const dir of [...markers, tree.path]) assert.ok(!existsSync(dir));
  assert.equal(f.git(f.repo, 'branch', '--list', 'octopus/*'), '');
  assert.deepEqual(f.build().tracker.sessions(), []);
});

test('force refuses the primary checkout, checked out branch and redirected directory without losing the manifest', async t => {
  const f = fixture(t);
  const sessions = f.tools.routeActions().sessions!;
  const row = await f.start('reserved');
  f.finish(row.id);
  f.git(f.repo, 'worktree', 'remove', '--force', row.wt.path);
  f.git(f.repo, 'switch', '-q', row.wt.branch);
  const ids = [row.id];
  for (const path of [f.repo, join(f.stateDir, 'worktrees', 'redirect')]) {
    if (path !== f.repo) symlinkSync(f.repo, path);
    const id = f.tools.tracker.start({ ...input, worktree: { ...row.wt, path, branch: 'octopus/redirect' } });
    f.finish(id);
    ids.push(id);
  }
  await assert.rejects(sessions(forget(row.id), sessionSignal), /worktree_failed/);
  const result = await sessions({ action: 'batchForget', targets: ids.map(target), force: true }, sessionSignal);
  assert.deepEqual(result.batch?.skipped, ids.map(runId => ({ runId, reason: 'worktree_failed' })));
  assert.equal(result.batch?.freedBytes, 0);
  assert.equal(result.batch?.freedWorktrees, 0);
  assert.equal(f.git(f.repo, 'branch', '--show-current'), row.wt.branch);
  assert.ok(existsSync(join(f.repo, '.gitignore')));
  assert.deepEqual(f.build().tracker.sessions().map(s => s.runId).sort(), ids.sort());
});

test('force removes interrupted native and manual quarantines and a stale private edit without following links', async t => {
  const f = fixture(t);
  const base = join(f.stateDir, 'worktrees');
  const { tracker } = f.tools;
  const targets = [];
  const paths = [];
  for (const name of ['native', 'manual']) {
    const { id, wt } = await f.start(name);
    f.finish(id);
    const dir = join(base, name === 'native' ? '.opencode-publish-native' : '.manual-cleanup-random');
    mkdirSync(dir);
    const quarantined = join(dir, name);
    writeFileSync(join(dir, 'cleanup.json'), JSON.stringify({
      original: wt.path, quarantined, branch: wt.branch, identity: wt.directoryIdentity,
    }));
    f.git(f.repo, 'worktree', 'move', wt.path, quarantined);
    if (name === 'native') {
      const seal = join(base, '.opencode-owned-native');
      writeFileSync(seal, 'stale');
      paths.push(seal);
      tracker.updateWorktree(id, { ...wt, openCodeNative: true });
    }
    targets.push(target(id));
    paths.push(dir);
  }
  const unrelated = join(base, '.manual-cleanup-other');
  mkdirSync(unrelated);
  writeFileSync(join(unrelated, 'cleanup.json'), JSON.stringify({ original: 'another' }));
  const edit = tracker.start({ ...input, agent: 'opencode' });
  const root = join(f.stateDir, 'opencode-edit-' + edit);
  mkdirSync(join(root, 'checkout'), { recursive: true });
  mkdirSync(join(root, 'store.git'));
  symlinkSync(f.repo, join(root, 'checkout', 'external'));
  tracker.updateWorktree(edit, { path: join(root, 'checkout'), repoRoot: join(root, 'store.git'),
    branch: 'octopus/' + edit, baseCommit: f.base, baseBranch: 'base', status: 'active',
    openCodeEdit: { file: 'file', project: f.repo, head: f.base, seal: 'stale' } });
  f.finish(edit);
  targets.push(target(edit));
  const result = await f.tools.routeActions().sessions!({ action: 'batchForget', targets, force: true }, sessionSignal);
  assert.deepEqual(result.batch?.skipped, []);
  assert.equal(result.batch?.freedWorktrees, 3);
  for (const path of [...paths, root]) assert.ok(!existsSync(path), path);
  assert.ok(existsSync(unrelated));
  assert.ok(existsSync(join(f.repo, '.gitignore')));
  assert.equal(f.git(f.repo, 'branch', '--list', 'octopus/*'), '');
});

test('force forget removes only the last owner of a content-addressed checkout backup', async t => {
  const f = fixture(t);
  const git = (args: string[], input: string) => {
    const file = join(f.repo, 'backup-input');
    writeFileSync(file, input);
    const fd = openSync(file, 'r');
    try {
      return execFileSync('git', args, { cwd: f.repo, stdio: [fd, 'pipe', 'pipe'], timeout: 5000, encoding: 'utf8' }).trim();
    } finally { closeSync(fd); rmSync(file); }
  };
  const before = git(['hash-object', '-w', '--stdin'], 'local');
  const after = git(['hash-object', '-w', '--stdin'], 'combined');
  const tree = git(['mktree'], [before, after].map(oid => '100644 blob ' + oid + '\t' + oid + '\n').join(''));
  const ref = 'refs/octopus/checkout-backups/' + tree;
  const unrelated = 'refs/octopus/checkout-backups/' + f.git(f.repo, 'rev-parse', 'HEAD^{tree}');
  f.git(f.repo, 'update-ref', ref, tree);
  f.git(f.repo, 'update-ref', unrelated, 'HEAD^{tree}');
  const ids = [];
  for (const name of ['first', 'second']) {
    const { id, wt } = await f.start(name);
    f.finish(id);
    ids.push(id);
    f.tools.tracker.updateWorktree(id, { ...wt, status: 'merged', agentMerge: {
      turn: 1, stage: 'complete', status: 'merged', checkoutSync: {
        head: f.base, checkout: f.repo, commit: f.base, identity: 'legacy', files: [{
          path: 'file', index: null, target: null, result: 'merged',
          before: { mode: '100644', blob: before }, after: { mode: '100644', blob: after },
        }],
      },
    } });
  }
  const sessions = f.tools.routeActions().sessions!;
  const safe = await sessions({ action: 'batchForget', targets: ids.map(target) }, sessionSignal);
  assert.deepEqual(safe.batch?.skipped, ids.map(runId => ({ runId, reason: 'pending' })));
  await sessions(forget(ids[0]!), sessionSignal);
  assert.equal(f.git(f.repo, 'rev-parse', ref), tree);
  await sessions(forget(ids[1]!), sessionSignal);
  assert.equal(f.git(f.repo, 'for-each-ref', '--format=%(refname)', 'refs/octopus/checkout-backups/'), unrelated);
});

test('forgetting a handoff predecessor preserves its successor checkout until the owner is forgotten', async t => {
  const f = fixture(t);
  const { id, wt } = await f.start('shared');
  f.finish(id);
  const next = f.tools.tracker.start({ ...input, sessionId: f.owner.id, handoffFromRunId: id, worktree: wt });
  const sessions = f.tools.routeActions().sessions!;
  assert.equal((await sessions(forget(id), sessionSignal)).freedWorktree, undefined);
  assert.ok(existsSync(wt.path));
  f.finish(next);
  assert.equal((await sessions(forget(next), sessionSignal)).freedWorktree, true);
  assert.ok(!existsSync(wt.path));
});

test('force cleans missing and damaged checkout registrations, but preserves a replacement directory', async t => {
  const f = fixture(t);
  const sessions = f.tools.routeActions().sessions!;
  const missing = await f.start('missing-with-branch');
  const broken = await f.start('broken-registration');
  const changed = await f.start('replaced');
  for (const row of [missing, broken, changed]) f.finish(row.id);
  rmSync(missing.wt.path, { recursive: true });
  rmSync(join(broken.wt.path, '.git'));
  const original = changed.wt.path + '-old';
  renameSync(changed.wt.path, original);
  mkdirSync(changed.wt.path);
  writeFileSync(join(changed.wt.path, 'unrelated'), 'keep');
  const result = await sessions({ action: 'batchForget', force: true,
    targets: [changed, broken, missing].map(row => target(row.id)) }, sessionSignal);
  assert.deepEqual(result.batch?.skipped, [{ runId: changed.id, reason: 'worktree_failed' }]);
  assert.equal(result.batch?.freedWorktrees, 2);
  assert.equal(result.batch?.succeeded, 2);
  for (const row of [missing, broken]) {
    assert.ok(!existsSync(row.wt.path));
    assert.equal(f.git(f.repo, 'branch', '--list', row.wt.branch), '');
    assert.ok(!f.git(f.repo, 'worktree', 'list').includes(row.wt.path));
  }
  assert.equal(readFileSync(join(changed.wt.path, 'unrelated'), 'utf8'), 'keep');
  assert.deepEqual(f.build().tracker.sessions().map(row => row.runId), [changed.id]);
});
