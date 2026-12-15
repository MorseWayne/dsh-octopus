import { requestRootReview } from '../src/adapter/dsh/root-merge.ts';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { advanceTarget } from '../src/adapter/dsh/checkout-sync.ts';
import { createLocalAgentWorktree, inspectRootMerge } from '../src/adapter/dsh/local-agent-worktree.ts';
import { fixture } from './fixtures/agent-merge.ts';
import { loadStatefulUiBundle } from './fixtures/stateful-ui.ts';
import { makeT } from './native-ui-helpers.ts';

type Fixture = ReturnType<typeof fixture>;
async function preview(f: Fixture) {
  const response = await f.route.fetch(new Request('http://localhost' + f.route.path + '?sessionId=owner'));
  assert.equal(response.status, 200);
  return (await response.json()).targets;
}
const select = (runId: string, targetBranch: string, targetSource: 'default' | 'explicit' = 'explicit') =>
  ({ runId, turn: 1, targetBranch, targetSource });
const integrate = async (f: Fixture, id: string) =>
  f.tools.reviewWorktrees(f.owner as never, 'integrate', [await f.inspect(id)]);
const origin = (f: Fixture, branch: string) =>
  f.git(f.repo, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/' + branch);

test('master-only automatic review publishes, syncs, persists and reverts on master after the default changes', async t => {
  const f = fixture(t);
  f.git(f.repo, 'branch', '-m', 'master');
  origin(f, 'gone');
  f.local.worktreeAutoAgentMerge = true;
  const { id } = await f.start();
  f.tools.tracker.updateMeta(id, { evidence: { changedFiles: ['fixture.txt'] } });
  f.finish(id);
  assert.equal(f.tools.tracker.turnResult(id, 1)?.agentMerge?.targetBranch, 'master');
  assert.equal(f.tools.tracker.get(id)?.worktree?.agentMerge?.automatic, true);
  assert.deepEqual(await preview(f), [{ repoRoot: f.repo, branches: ['master'], preferred: 'master' }]);
  const pin = await f.tools.reviewWorktrees(f.owner as never, 'inspect', [{ runId: id, turn: 1 }]);
  assert.ok('targetRef' in pin && pin.targetRef === 'refs/heads/master');
  await integrate(f, id);
  const receipt = f.tools.tracker.get(id)!.worktree!.agentMerge!;
  assert.equal(receipt.checkoutSync?.targetBranch, 'master');
  assert.equal(receipt.commit, f.git(f.repo, 'rev-parse', 'master'));
  assert.equal(f.git(f.repo, 'status', '--porcelain'), '');
  assert.equal(readFileSync(join(f.repo, 'fixture.txt'), 'utf8'), 'fixture text\n');
  assert.throws(() => f.git(f.repo, 'show-ref', '--verify', 'refs/heads/main'));
  f.git(f.repo, 'branch', 'main');
  origin(f, 'main');
  const result = await f.decide({ ...receipt, runId: id }, 'revert', {}, f.build());
  assert.equal(result.item.revertSync.targetBranch, 'master');
  assert.equal(result.item.revertedBy, f.git(f.repo, 'rev-parse', 'master'));
  assert.equal(f.git(f.repo, 'rev-parse', 'main'), receipt.commit);
  assert.equal(existsSync(join(f.repo, 'fixture.txt')), false);
});

test('cached custom default beats both standard names and updates only its linked checkout', async t => {
  const f = fixture(t);
  f.git(f.repo, 'branch', 'master');
  const branch = 'release/team/stable';
  const linked = join(f.stateDir, 'linked');
  f.git(f.repo, 'worktree', 'add', '-b', branch, linked);
  f.mock.additionalWritableRoots.push(linked);
  origin(f, branch);
  const { id } = await f.start();
  f.finish(id);
  const [target] = await preview(f);
  assert.equal(target.preferred, branch);
  assert.equal((await f.request({ sessionId: 'owner', selections: [select(id, 'main')] })).status, 409);
  assert.equal((await f.batch()).items[0].targetBranch, branch);
  const pin = await f.inspect(id);
  origin(f, 'main');
  await assert.rejects(f.tools.reviewWorktrees(f.owner as never, 'integrate', [pin]), /target_changed/);
  origin(f, branch);
  await integrate(f, id);
  assert.equal(f.git(linked, 'show', 'HEAD:fixture.txt'), 'fixture text');
  assert.equal(f.git(linked, 'status', '--porcelain'), '');
  assert.equal(f.git(f.repo, 'rev-parse', 'main'), f.base);
  assert.equal(f.git(f.repo, 'rev-parse', 'master'), f.base);
  assert.equal(existsSync(join(f.repo, 'fixture.txt')), false);
});

for (const both of [true, false]) test('ambiguous repository requires a literal local selection, both=' + both, async t => {
  const f = fixture(t);
  if (both) f.git(f.repo, 'branch', 'master');
  else f.git(f.repo, 'branch', '-m', 'topic');
  f.git(f.repo, 'branch', 'release/test');
  f.git(f.repo, 'symbolic-ref', 'refs/heads/alias', 'refs/heads/release/test');
  f.local.worktreeAutoAgentMerge = true;
  const { id, wt } = await f.start();
  origin(f, wt.branch);
  f.tools.tracker.updateMeta(id, { evidence: { changedFiles: ['fixture.txt'] } });
  f.finish(id);
  const [target] = await preview(f);
  assert.equal(target.preferred, undefined);
  assert.deepEqual(target.branches, both ? ['main', 'master', 'release/test'] : ['release/test', 'topic']);
  assert.equal((await f.batch()).error, 'target_required');
  for (const bad of ['HEAD', '../master', '-b', 'a@{0}', 'refs/heads/main', 'x^', 'x~', 'x:path', 'x\n', 'alias', 'missing', wt.branch]) {
    assert.ok((await f.request({ sessionId: 'owner', selections: [select(id, bad)] })).status >= 400, bad);
  }
  assert.equal(f.tools.tracker.get(id)?.worktree?.agentMerge, undefined);
  const pick = select(id, 'release/test');
  for (const selections of [[pick, pick], [pick, select('foreign', 'topic')], [{ ...pick, turn: 2 }]])
    assert.ok((await f.request({ sessionId: 'owner', selections })).status >= 400);
  assert.equal(f.tools.tracker.get(id)?.worktree?.agentMerge, undefined);
  const admitted = await f.request({ sessionId: 'owner', selections: [pick] });
  assert.equal(admitted.items[0].targetBranch, 'release/test');
  const tree = f.tools.tracker.get(id)!.worktree!;
  const other = { ...tree, agentMerge: { ...tree.agentMerge!, targetBranch: both ? 'main' : 'topic' } };
  const pin = await f.inspect(id);
  assert.notEqual((await inspectRootMerge(other)).snapshot, pin.snapshot);
  const sibling = await f.start('sibling', 'sibling');
  f.finish(sibling.id);
  await f.request({ sessionId: 'owner', selections: [select(sibling.id, other.agentMerge.targetBranch)] });
  await assert.rejects(f.tools.reviewWorktrees(f.owner as never, 'integrate', [pin, await f.inspect(sibling.id)]), /different_targets/);
  await integrate(f, id);
  assert.equal(f.git(f.repo, 'show', 'release/test:fixture.txt'), 'fixture text');
  assert.equal(f.git(f.repo, 'rev-parse', 'HEAD'), f.base);
});

test('a retained missing-main review can be explicitly retried on the original turn without reopening user skips', async t => {
  const f = fixture(t);
  f.git(f.repo, 'branch', '-m', 'master');
  const old = await f.start(), skipped = await f.start('skipped', 'skip');
  for (const { id, wt } of [old, skipped]) {
    f.finish(id);
    f.tools.tracker.updateWorktree(id, { ...wt, agentMerge: {
      turn: 1, targetBranch: 'main', rootReview: true, batchId: 'old', automatic: false, stage: 'complete',
      actor: id === old.id ? 'root' : 'user', status: 'needs_attention', outcome: 'skipped', cleanup: 'retained',
      snapshot: 'stale', inspectedTargetCommit: f.base, reason: id === old.id ? 'refs/heads/main does not exist' : 'user_skipped',
    } });
  }
  assert.deepEqual((await f.batch()).items, []);
  const retry = (id: string) => f.request({ sessionId: 'owner', selections: [{ ...select(id, 'master', 'default'), batchId: 'old', retry: true }] });
  assert.equal((await retry(skipped.id)).status, 409);
  const [item] = (await retry(old.id)).items;
  assert.equal(item.targetBranch, 'master');
  assert.notEqual(item.batchId, 'old');
  assert.equal(item.snapshot, undefined);
  assert.equal(item.inspectedTargetCommit, undefined);
  assert.equal(f.build().tracker.turnResult(old.id, 1)?.agentMerge?.targetBranch, 'master');
  await assert.rejects(f.tools.reviewWorktrees(f.owner as never, 'integrate', [{ runId: old.id, turn: 1, snapshot: 'stale' }]), /snapshot_changed/);
  await integrate(f, old.id);
  assert.equal(f.git(f.repo, 'show', 'master:fixture.txt'), 'fixture text');
  assert.equal((await retry(old.id)).status, 409);
  assert.equal(f.tools.tracker.get(old.id)?.turns, 1);
});

for (const change of ['move', 'delete', 'redirect']) test('a reviewed target cannot be replaced before publication: ' + change, async t => {
  const f = fixture(t);
  f.git(f.repo, 'branch', 'custom');
  origin(f, 'custom');
  const { id } = await f.start();
  f.finish(id);
  await f.batch();
  const pin = await f.inspect(id);
  if (change === 'delete') f.git(f.repo, 'branch', '-D', 'custom');
  else if (change === 'redirect') f.git(f.repo, 'symbolic-ref', 'refs/heads/custom', 'refs/heads/main');
  else f.git(f.repo, 'update-ref', 'refs/heads/custom', f.git(f.repo, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'moved'));
  const before = f.git(f.repo, 'show-ref');
  await assert.rejects(f.tools.reviewWorktrees(f.owner as never, 'integrate', [pin]), /target_changed|snapshot_changed/);
  assert.equal(f.git(f.repo, 'show-ref'), before);
});

for (const legacy of [false, true]) test('restart resumes the witnessed target independent of the current default, legacy=' + legacy, async t => {
  const f = fixture(t);
  const name = legacy ? 'main' : 'develop';
  if (!legacy) { f.git(f.repo, 'branch', '-m', name); origin(f, name); }
  const { id, wt } = await f.start();
  f.finish(id);
  const { result } = await f.post(id);
  const { commit, checkoutSync, ...prior } = result;
  assert.ok(commit && checkoutSync);
  f.git(f.repo, 'branch', 'next');
  origin(f, 'next');
  f.git(f.repo, 'read-tree', f.base);
  f.git(f.repo, 'clean', '-f', '--', 'fixture.txt');
  if (legacy) { delete prior.targetBranch; delete prior.targetSource; delete checkoutSync.targetBranch; }
  f.tools.tracker.updateWorktree(id, { ...wt, agentMerge: { ...prior, status: 'processing', stage: 'syncing_checkout', plannedCommit: commit, checkoutSync } });
  const restored = f.build();
  await restored.runScheduledWorktreeMaintenance();
  const receipt = restored.tracker.get(id)!.worktree!.agentMerge!;
  assert.equal(receipt.reason, 'recovered_commit');
  assert.equal(readFileSync(join(f.repo, 'fixture.txt'), 'utf8'), 'fixture text\n');
  assert.equal((await f.decide({ ...receipt, runId: id }, 'revert', {}, restored)).status, 200);
  assert.equal(f.git(f.repo, 'rev-parse', 'next'), commit);
  assert.notEqual(f.git(f.repo, 'rev-parse', name), commit);
});

async function openWorkbench(t: TestContext, f: Fixture, id: string, gate?: PromiseWithResolvers<void>) {
  const posts: unknown[] = [];
  const responses: number[] = [];
  const dialog = { open: true };
  const trigger = {
    closest: (selector: string) => selector === 'dialog[open]' ? dialog : null,
    getBoundingClientRect: () => ({ left: 24, right: 260, top: 300, bottom: 328, width: 236, height: 28 }),
    focus() {},
  };
  const h = await loadStatefulUiBundle(`
    export { SessionSmartMergeEntry } from './src/ui/SessionSmartMergeControls.tsx';
    export { observeLocalAgentRunsList } from './src/ui/local-agent-runs-client.ts';
  `, {
    window: { location: new URL('http://localhost/'), innerWidth: 320, innerHeight: 640,
      addEventListener() {}, removeEventListener() {} },
    document: { baseURI: 'http://localhost/', body: {}, addEventListener() {}, removeEventListener() {} },
    requestAnimationFrame: (fn: () => void) => { fn(); return 1; },
    cancelAnimationFrame() {},
    fetch: async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/runs/stream')) return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('event: snapshot\ndata: ' +
            JSON.stringify({ runs: f.tools.tracker.list('owner') }) + '\n\n'));
          init.signal?.addEventListener('abort', () => controller.close());
        },
      }));
      if (path.endsWith('/runs')) return Response.json({ runs: f.tools.tracker.list('owner') });
      assert.equal(path, f.route.path);
      if (init.method === 'POST') {
        posts.push(JSON.parse(String(init.body)));
        await gate?.promise;
      }
      const response = await f.route.fetch(new Request(url, init));
      if (init.method === 'POST') responses.push(response.status);
      return response;
    },
  }, {
    // Static rendering cannot mount a portal. Verify its real destination and
    // render the list inline so the test can drive the component's handlers.
    'react-dom': { createPortal(children: unknown, container: unknown) {
      assert.equal(container, dialog, 'the branch menu must stay inside the open modal');
      return children;
    } },
  });
  const store = h.exports.observeLocalAgentRunsList('owner');
  const stop = store.subscribe(() => {});
  t.after(() => { stop(); gate?.resolve(); h.resetHooks(); });
  await t.waitFor(() => assert.equal(store.getSnapshot().runs.length, f.tools.tracker.list('owner').length));
  const render = (language: 'en' | 'zh' = 'en') => h.render(h.exports.SessionSmartMergeEntry, {
    runId: id, sessionId: 'owner', t: makeT(language), className: 'dtr-sv-btn',
  });
  render().controls.find(c => c.props['data-smart-merge-open'] === id)!.props.onClick();
  const button = () => render().controls.find(c => c.props['data-smart-merge-action'])!;
  const picker = (language: 'en' | 'zh' = 'en') => {
    const control = render(language).controls.find(c => c.props.role === 'combobox');
    control?.props.ref(trigger);
    return control;
  };
  const press = (key: string) => picker()!.props.onKeyDown({ key, preventDefault() {} });
  return { posts, responses, render, button, picker, press };
}

test('the workbench retries a retained turn only after an explicit target choice and posts exactly that selection', async t => {
  const f = fixture(t);
  f.git(f.repo, 'branch', '-m', 'topic');
  const branch = 'stable/' + 'long-name-'.repeat(12) + '发布';
  f.git(f.repo, 'branch', branch);
  for (let i = 0; i < 6; i++) f.git(f.repo, 'branch', 'feature/' + i);
  const { id, wt } = await f.start();
  f.finish(id);
  f.tools.tracker.updateWorktree(id, { ...wt, agentMerge: { rootReview: true, batchId: 'old', turn: 1, automatic: false,
    stage: 'complete', status: 'needs_attention', actor: 'root', outcome: 'skipped', reason: 'missing main', targetBranch: 'main' } });
  const gate = Promise.withResolvers<void>();
  const { posts, render, button, picker, press } = await openWorkbench(t, f, id, gate);
  assert.match(render().html, /Retry review/);
  assert.match(render('zh').html, /重新审查/);
  assert.equal(button(), undefined);
  render().controls.find(c => c.tag === 'input')!.props.onChange();
  assert.equal(button().props.disabled, true);
  await t.waitFor(() => assert.ok(picker()));
  assert.match(picker('zh')!.text, /请选择分支/);
  assert.match(picker()!.text, /Choose a branch/);
  assert.equal(picker()!.props['data-placeholder'], 'true');
  assert.equal(button().props.disabled, true);
  assert.deepEqual(posts, []);
  press('ArrowDown');
  assert.equal(picker()!.props['aria-expanded'], true);
  assert.match(render().html, /role="listbox"/);
  assert.ok(render().html.includes(branch));
  const search = () => render('zh').controls.find(c => c.tag === 'input' && c.props.type === 'text')!;
  assert.equal(search().props.placeholder, '搜索本地分支');
  search().props.onChange({ currentTarget: { value: 'absent' } });
  assert.match(render().html, /No matching branches/);
  search().props.onChange({ currentTarget: { value: '发布' } });
  search().props.onKeyDown({ key: 'Enter', preventDefault() {} });
  assert.equal(picker()!.props['aria-expanded'], false);
  assert.equal(picker()!.props.title, branch);
  assert.ok(render().html.includes('Target branch ' + branch));
  assert.ok(render('zh').html.includes('目标分支 ' + branch));
  assert.equal(button().props.disabled, false);
  button().props.onClick();
  assert.deepEqual(posts, [{ sessionId: 'owner', selections: [{ ...select(id, branch), batchId: 'old', retry: true }] }]);
  assert.ok(button().props.disabled);
  assert.equal(picker()!.props.disabled, true);
  assert.ok(render().controls.filter(c => c.tag === 'input').every(c => c.props.disabled));
  gate.resolve();
  await t.waitFor(() => assert.equal(f.tools.tracker.get(id)?.worktree?.agentMerge?.targetBranch, branch));
  await integrate(f, id);
  assert.equal(f.git(f.repo, 'show', branch + ':fixture.txt'), 'fixture text');
  assert.equal(f.git(f.repo, 'rev-parse', 'HEAD'), f.base);
});

test('the last compare-and-swap never recreates a deleted local target', async t => {
  const f = fixture(t);
  f.git(f.repo, 'branch', 'release');
  const candidate = f.git(f.repo, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'new');
  await assert.rejects(advanceTarget(f.repo, 'release', f.base, candidate, publishing => {
    if (publishing) f.git(f.repo, 'branch', '-D', 'release');
  }), /target_changed/);
  assert.throws(() => f.git(f.repo, 'show-ref', '--verify', 'refs/heads/release'));
  assert.equal(f.git(f.repo, 'rev-parse', 'main'), f.base);
});

test('switching the checkout invalidates the review while an ordinary merge still follows the checkout', async t => {
  const f = fixture(t);
  const { id } = await f.start();
  f.finish(id);
  await f.batch();
  const pin = await f.inspect(id);
  f.git(f.repo, 'switch', '-qc', 'topic');
  await assert.rejects(f.tools.reviewWorktrees(f.owner as never, 'integrate', [pin]), /snapshot_changed/);
  const ordinary = await f.start('ordinary', 'ordinary.txt');
  f.finish(ordinary.id);
  assert.ok((await f.tools.routeActions().merge!(ordinary.id)).ok);
  assert.equal(f.git(f.repo, 'show', 'topic:ordinary.txt'), 'fixture text');
  assert.equal(f.git(f.repo, 'rev-parse', 'main'), f.base);
});

test('checking a retained review excludes the normal batch across repositories and unchecking restores it', async t => {
  const f = fixture(t), other = fixture(t);
  f.git(f.repo, 'branch', '-m', 'master');
  const a = await f.start('retained');
  f.finish(a.id);
  f.tools.tracker.updateWorktree(a.id, { ...a.wt, agentMerge: {
    rootReview: true, batchId: 'previous', turn: 1, automatic: false, targetBranch: 'main',
    stage: 'complete', status: 'needs_attention', actor: 'root', outcome: 'skipped', reason: 'missing main',
  } });
  const wt = await createLocalAgentWorktree(other.repo, 'ordinary', { worktreeBaseDir: join(f.stateDir, 'worktrees') });
  writeFileSync(join(wt.path, 'ordinary'), 'other task');
  const b = f.tools.tracker.start({ sessionId: 'owner', agent: 'codex', category: 'deep', readOnly: false,
    worktree: wt, description: 'Ordinary task B', background: true });
  f.finish(b);
  const before = f.tools.tracker.turnResult(b, 1);
  const { posts, responses, render, button } = await openWorkbench(t, f, b);
  const toggle = () => render().controls.find(c => c.tag === 'input')!.props.onChange();
  await t.waitFor(() => assert.equal(button().props.disabled, false));
  assert.match(render().html, /Ordinary task B/);
  assert.match(render().html, /Target branch main/);
  toggle();
  assert.match(render().html, /Only the selected worktrees/);
  assert.match(render('zh').html, /重试所选项（1）/);
  assert.doesNotMatch(render().html, /Ordinary task B|Target branch main/);
  toggle();
  assert.match(render().html, /Ordinary task B/);
  assert.equal(button().text, 'Smart merge (1)');
  assert.deepEqual(posts, []);
  toggle();
  assert.match(render().html, /Target branch master/);
  button().props.onClick();
  await t.waitFor(() => assert.deepEqual(responses, [200]));
  assert.deepEqual(posts, [{ sessionId: 'owner', selections: [
    { ...select(a.id, 'master', 'default'), retry: true, batchId: 'previous' },
  ] }]);
  assert.equal(f.tools.tracker.get(a.id)?.worktree?.agentMerge?.targetBranch, 'master');
  assert.equal(f.tools.tracker.get(b)?.worktree?.agentMerge, undefined);
  assert.deepEqual(f.tools.tracker.turnResult(b, 1), before);
  assert.equal(f.build().tracker.get(b)?.worktree?.agentMerge, undefined);
});

test('a stale default forces a fresh workbench choice, which stays pinned even when origin changes', async t => {
  const f = fixture(t);
  const { id } = await f.start();
  f.finish(id);
  const { posts, responses, render, button, picker, press } = await openWorkbench(t, f, id);
  await t.waitFor(() => assert.equal(button().props.disabled, false));
  assert.match(render().html, /Target branch main/);
  f.git(f.repo, 'branch', 'master');
  button().props.onClick();
  await t.waitFor(() => assert.deepEqual(responses, [409]));
  assert.deepEqual(posts, [{ sessionId: 'owner', selections: [select(id, 'main', 'default')] }]);
  assert.equal(f.tools.tracker.get(id)?.worktree?.agentMerge, undefined);
  assert.equal((await f.request({ sessionId: 'owner', selections: [{ runId: id, turn: 1, targetBranch: 'main' }] })).status, 400);
  await t.waitFor(() => assert.equal(picker()?.props.disabled, false));
  assert.equal(picker()!.props['data-placeholder'], 'true');
  assert.equal(button().props.disabled, true);
  picker()!.props.onClick({ preventDefault() {} });
  assert.match(render().html, /role="option"[^>]*aria-selected="false"/);
  press('ArrowDown');
  assert.equal(button().props.disabled, true);
  press('Enter');
  assert.equal(picker()!.props.title, 'master');
  button().props.onClick();
  await t.waitFor(() => assert.deepEqual(responses, [409, 200]));
  assert.deepEqual(posts[1], { sessionId: 'owner', selections: [select(id, 'master')] });
  const prior = f.tools.tracker.get(id)!.worktree!.agentMerge!;
  assert.equal(prior.targetSource, 'explicit');
  origin(f, 'main');
  assert.equal((await f.batch()).items[0].targetBranch, 'master');
  const pin = await f.inspect(id);
  f.git(f.repo, 'branch', '-D', 'master');
  await assert.rejects(f.tools.reviewWorktrees(f.owner as never, 'integrate', [pin]), /target_changed/);
  assert.equal((await f.batch()).status, 409);
  assert.equal(f.tools.tracker.get(id)?.worktree?.agentMerge?.targetBranch, 'master');
  assert.equal(f.git(f.repo, 'rev-parse', 'main'), f.base);
});

function afterPlan(t: TestContext, f: Fixture, runId: string, mutate: (candidate: string) => void) {
  const tracker = f.tools.tracker;
  const persist = tracker.assertRunPersisted.bind(tracker);
  let observed = false;
  t.mock.method(tracker, 'assertRunPersisted', (id: string) => {
    persist(id);
    if (id !== runId || observed) return;
    const receipt = tracker.get(id, false)?.worktree?.agentMerge;
    if (!receipt?.checkoutSync || !receipt.plannedCommit) return;
    observed = true;
    mutate(receipt.plannedCommit);
  });
  t.after(() => assert.ok(observed, 'the mutation ran after plan persistence'));
}

for (const change of ['move', 'delete']) test('unpublished plan is cleared after target ' + change + ' following journal persistence', async t => {
  const f = fixture(t);
  f.git(f.repo, 'branch', 'release');
  origin(f, 'release');
  const a = await f.start('first');
  f.finish(a.id);
  await f.batch();
  const pin = await f.inspect(a.id);
  const third = f.git(f.repo, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'outside change');
  afterPlan(t, f, a.id, candidate => {
    assert.notEqual(candidate, third);
    if (change === 'move') f.git(f.repo, 'update-ref', 'refs/heads/release', third, f.base);
    else f.git(f.repo, 'branch', '-D', 'release');
  });
  await assert.rejects(f.tools.reviewWorktrees(f.owner as never, 'integrate', [pin]), /target_changed|snapshot_changed/);
  assert.equal(f.git(f.repo, 'rev-parse', 'main'), f.base);
  if (change === 'move') assert.equal(f.git(f.repo, 'rev-parse', 'release'), third);
  else assert.throws(() => f.git(f.repo, 'show-ref', '--verify', 'refs/heads/release'));
  const review = f.build().tracker.get(a.id)!.worktree!.agentMerge!;
  assert.equal(review.stage, 'awaiting_decision');
  assert.equal(review.outcome, 'blocked');
  for (const field of ['checkoutSync', 'plannedCommit', 'decisionToken', 'snapshot', 'inspectedTargetCommit'] as const)
    assert.equal(review[field], undefined, field);
  assert.equal(readFileSync(join(a.wt.path, 'fixture.txt'), 'utf8'), 'fixture text\n');
  assert.equal(existsSync(join(f.repo, 'fixture.txt')), false);
  await assert.rejects(f.tools.reviewWorktrees(f.owner as never, 'integrate', [pin]), /snapshot_changed/);
  const b = await f.start('second', 'second.txt');
  f.finish(b.id);
  const branch = change === 'move' ? 'release' : 'main';
  assert.equal((await f.request({ sessionId: 'owner', selections: [select(b.id, branch, 'default')] })).status, 200);
  await integrate(f, b.id);
  assert.equal(f.git(f.repo, 'show', branch + ':second.txt'), 'fixture text');
  const retry = { ...select(a.id, branch, 'default'), retry: true, batchId: review.batchId };
  assert.equal((await f.request({ sessionId: 'owner', selections: [retry] })).status, 200);
  await integrate(f, a.id);
  assert.equal(f.git(f.repo, 'show', branch + ':fixture.txt'), 'fixture text');
  assert.equal(f.git(f.repo, 'show', branch + ':second.txt'), 'fixture text');
});

test('an attempted update-ref keeps its journal and restart refuses a third head', async t => {
  const f = fixture(t);
  f.git(f.repo, 'branch', 'release');
  origin(f, 'release');
  const { id } = await f.start();
  f.finish(id);
  await f.batch();
  const lock = join(f.repo, '.git', 'refs', 'heads', 'release.lock');
  afterPlan(t, f, id, () => writeFileSync(lock, '', { flag: 'wx' }));
  await assert.rejects(integrate(f, id), /git_lock_busy/);
  unlinkSync(lock);
  const pending = f.tools.tracker.get(id)!.worktree!.agentMerge!;
  assert.equal(pending.stage, 'syncing_checkout');
  assert.ok(pending.checkoutSync);
  assert.equal(pending.plannedCommit, pending.checkoutSync.commit);
  const third = f.git(f.repo, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'third');
  f.git(f.repo, 'update-ref', 'refs/heads/release', third, f.base);
  const restored = f.build();
  await restored.runScheduledWorktreeMaintenance();
  assert.deepEqual(restored.tracker.get(id)?.worktree?.agentMerge?.checkoutSync, pending.checkoutSync);
  assert.equal(f.git(f.repo, 'rev-parse', 'release'), third);
});

test('the workbench takes over a review-only snapshot in the same turn and wakes the idle owner once', async t => {
  const f = fixture(t);
  f.local.worktreeAutoAgentMerge = false;
  const { id } = await f.start();
  f.finish(id);
  await requestRootReview(f.tools['mergeHost'](), f.owner as never, { runId: id, turn: 1 });
  const pin = await f.inspect(id);
  const batchId = f.tools.tracker.get(id)!.worktree!.agentMerge!.batchId;
  const { posts, button, render, responses } = await openWorkbench(t, f, id);
  await t.waitFor(() => assert.equal(button().props.disabled, false));
  assert.match(render('zh').html, /等待授权合入/);
  assert.deepEqual(f.notices, []);
  button().props.onClick();
  await t.waitFor(() => assert.deepEqual(responses, [200]));
  assert.deepEqual(posts, [{ sessionId: 'owner', selections: [{ ...select(id, 'main', 'default'), batchId }] }]);
  await f.tools.runScheduledWorktreeMaintenance();
  assert.equal(f.notices.length, 1);
  await f.tools.reviewWorktrees(f.owner as never, 'integrate', [pin]);
  assert.equal(f.git(f.repo, 'show', 'main:fixture.txt'), 'fixture text');
});
