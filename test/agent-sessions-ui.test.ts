import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { createDefaultLocalAgentsConfig, type LocalAgentsConfig } from '../src/core/local-agents.ts';
import { sessionSummary, type NativeCleanupSummary, type SessionAction, type SessionSummary } from '../src/core/agent-sessions.ts';
import { makeRun } from './fixtures/opencode-ui.ts';
import { loadStatefulUiBundle } from './fixtures/stateful-ui.ts';
import { makeT } from './native-ui-helpers.ts';

const threadId = 'a4edf621-d76b-4aad-b934-e24179decb25';
const { worktree, ...plain } = makeRun();
const base = { ...sessionSummary(plain), activeWorktree: false, archived: false, pending: false,
  agent: 'codex', threadId, model: 'gpt-5', owner: 'main', project: '/repo', turns: 2, durationMs: 42000, totalTokens: 12400 };
const id = (n: number) => 'lar-' + String(n).padStart(12, '0');
const fixtures = [
  { ...base, runId: id(1), title: 'First', storageBytes: 1024, updatedAt: 100 },
  { ...base, runId: id(2), title: 'Second', phase: 'failed', storageBytes: 15 * 1024 ** 2, updatedAt: 200 },
  { ...base, runId: id(3), title: 'Protected', activeWorktree: true, worktreeStatus: 'active', storageBytes: 100, updatedAt: 300 },
  { ...base, runId: id(4), title: 'In progress', phase: 'running', live: true, storageBytes: 500, updatedAt: 400 },
  { ...base, runId: id(5), title: 'Queued', pending: true, storageBytes: 200, updatedAt: 500 },
  { ...base, runId: id(6), owner: 'old', title: 'History', phase: 'killed', storageBytes: 1024, updatedAt: 600 },
] satisfies SessionSummary[];
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

async function harness(ctx: TestContext, locale: 'en' | 'zh' = 'en', initial: SessionSummary[] = fixtures,
  config?: Partial<LocalAgentsConfig>, receipts: NativeCleanupSummary[] = []) {
  let sessions = initial;
  const posts: SessionAction[] = [];
  const copied: string[] = [];
  const skipped = new Set<string>();
  let refreshes = 0, loads = 0;
  const t = makeT(locale);
  const h = await loadStatefulUiBundle(`
    export { AgentSessions } from './src/ui/AgentSessions.tsx';
    export { bindOctopusLayout, workbenchNavigation, openWorkbench } from './src/ui/octopus-navigation.ts';
  `, {
    document: { baseURI: 'https://example.test/dsh/', addEventListener() {}, removeEventListener() {} },
    window: { location: new URL('https://example.test/dsh/') },
    navigator: { clipboard: { writeText: async (value: string) => { copied.push(value); } } },
    fetch: async (url: string, init: RequestInit) => {
      assert.equal(new URL(url).pathname, '/dsh/api/octopus/sessions');
      const input: SessionAction = JSON.parse(String(init.body));
      posts.push(input);
      if ('targets' in input) {
        const ids = input.targets.map(item => item.runId);
        const done = ids.filter(key => !skipped.has(key));
        const deleted = input.action === 'batchForget';
        const freedWorktrees = input.action === 'batchForget' && input.force
          ? sessions.filter(row => done.includes(row.runId) && row.worktreeStatus).length : 0;
        const freedBytes = deleted ? sessions.reduce((sum, row) => sum + (done.includes(row.runId) ? row.storageBytes! : 0), 0) : 0;
        sessions = deleted ? sessions.filter(row => !done.includes(row.runId)) :
          sessions.map(row => done.includes(row.runId) ? { ...row, archived: input.action === 'batchArchive' } : row);
        const nativeCleanup = deleted ? receipts.shift() : undefined;
        return Response.json({ sessions, nativeCleanup, batch: { nativeCleanup, action: input.action, requested: ids.length, succeeded: done.length,
          freedBytes, freedWorktrees, skipped: ids.filter(key => skipped.has(key)).map(runId => ({ runId, reason: deleted ? 'worktree_failed' : 'busy' })) } });
      }
      if (input.action === 'forget' && skipped.has(input.runId))
        return Response.json({ error: 'worktree_failed' }, { status: 409 });
      const freedWorktree = input.action === 'forget' && input.force &&
        sessions.some(row => row.runId === input.runId && row.worktreeStatus);
      if (input.action === 'forget') sessions = sessions.filter(row => row.runId !== input.runId);
      if (input.action === 'rename') sessions = sessions.map(row => row.runId === input.runId ? { ...row, title: input.title } : row);
      return Response.json({ sessions, freedWorktree, nativeCleanup: input.action === 'forget' ? receipts.shift() : undefined });
    },
  });
  const unbind = h.exports.bindOctopusLayout({ selectPanel() {} });
  ctx.after(() => { h.resetHooks(); unbind(); });
  const snapshot = { items: [{ runId: id(3), sizeBytes: 2 * 1024 ** 3 }] };
  const props = { t, runs: [], ...(config && { localAgentsConfig: { ...createDefaultLocalAgentsConfig(), ...config } }), refresh: () => refreshes++, sessionsById: { main: { title: 'Launch plan' } },
    storageView: { cached: () => snapshot, sizes: async () => {
      loads++;
      return { items: snapshot.items.filter(item => sessions.some(row => row.runId === item.runId)) };
    } } };
  const render = () => h.render(h.exports.AgentSessions, props);
  const control = (label: string, tag = 'button') => {
    const found = render().controls.find(c => c.tag === tag && (c.props['aria-label'] === label || c.text === label));
    assert.ok(found, 'Missing ' + tag + ' ' + label);
    return found.props;
  };
  const click = (label: string) => {
    const button = control(label);
    assert.ok(!button.disabled, 'Disabled ' + label);
    button.onClick();
  };
  const check = (label: string, checked = true) => control(label, 'input').onChange({ currentTarget: { checked } });
  const pick = (label: string, value: string) => control(label, 'picker').onChange(value);
  render();
  await tick();
  return { t, render, control, click, check, pick, posts, copied, skipped, refreshes: () => refreshes, loads: () => loads,
    update: (rows: SessionSummary[]) => { sessions = rows; }, navigation: h.exports.workbenchNavigation, open: h.exports.openWorkbench };
}

test('overview, owner/project/flat modes, strict size ordering and status filters', async ctx => {
  const { render, click, pick, control, navigation } = await harness(ctx);
  const html = render().html;
  assert.equal(html.match(/data-metric=/g)?.length, 4);
  assert.match(html, /2 GB worktrees/);
  assert.match(html, /Launch plan/);
  assert.match(html, /Past session · old/);
  assert.match(html, /42s · 12.4k tokens/);
  assert.match(html, /data-large="true"/);
  click('By project');
  assert.equal(render().html.match(/class="oct-sm-group"/g)?.length, 1);
  click('Flat list');
  assert.doesNotMatch(render().html, /oct-sm-group-toggle/);
  const first = () => render().html.match(/data-run-id="([^"]+)"/)?.[1];
  assert.equal(first(), id(4));
  pick('Sort by', 'storageBytes');
  assert.equal(first(), id(2));
  click('Sort ascending');
  assert.equal(first(), id(3));
  click('Safe to clean');
  assert.equal(render().html.match(/data-run-id=/g)?.length, 3);
  assert.match(render().html, /3\/6/);
  control('Search title, project, model or ID', 'input').onChange({ currentTarget: { value: 'launch' } });
  assert.equal(render().html.match(/data-run-id=/g)?.length, 2);
  click('Clear search');
  render().controls.find(c => c.props['data-metric'] === 'storage')!.props.onClick();
  assert.equal(navigation.snapshot().activeTab, 'worktrees');
});

test('the default limits a mixed group to safe records and reports worktree cleanup failures', async ctx => {
  const h = await harness(ctx);
  h.check('Select Protected');
  for (const label of ['Select group Launch plan', 'Select all']) {
    const box = { indeterminate: false };
    h.control(label, 'input').ref(box);
    assert.ok(box.indeterminate);
  }
  h.check('Select group Launch plan');
  assert.match(h.render().html, /5 selected/);
  assert.match(h.render().html, /15 MB reclaimable · With worktrees · 1 · Running · 1/);
  h.click('Delete selected');
  assert.match(h.render().html, /Sessions to delete · 2/);
  assert.ok(h.render().html.includes(h.t('sessionReviewTree')));
  assert.ok(h.render().html.includes(h.t('sessionPendingReason')));
  assert.ok(h.control(h.t('sessionStopOnly')));
  assert.match(h.render().html, /Estimated space freed · 15 MB/);
  assert.match(h.render().html, /Protected sessions skipped · 3/);
  assert.equal(h.posts.length, 1);
  h.open('sessions', id(1));
  h.skipped.add(id(2));
  h.click('Delete');
  await tick();
  assert.deepEqual(h.posts.at(-1), { action: 'batchForget', nativeCleanup: 'none', force: false,
    targets: [{ runId: id(1), turn: 2 }, { runId: id(2), turn: 2 }] });
  assert.match(h.render().html, /Deleted · 1 · Freed 1 KB · Skipped · 1 · Worktree cleanup failures · 1/);
  assert.equal(h.navigation.snapshot().selectedRunId, undefined);
  assert.equal(h.refreshes(), 1);
  assert.equal(h.loads(), 2);
});

test('each row defaults to safe deletion and requires consent for live, active and pending sessions', async ctx => {
  const h = await harness(ctx);
  for (const row of fixtures) {
    const button = h.control('Delete ' + row.title);
    assert.match(button.className, /oct-sm-row-delete/);
    assert.equal(button.disabled, false);
    h.click('Delete ' + row.title);
    if (row.activeWorktree || row.live || row.pending) {
      assert.equal(h.render().controls.find(c => c.tag === 'button' && c.text === 'Delete'), undefined);
      assert.doesNotMatch(h.render().html, /Sessions to delete · 0|Estimated space freed · 0 B/);
      const forceBtn = h.render().controls.find(c => c.tag === 'button' && c.text === h.t('sessionForceEntry'));
      assert.equal(Boolean(forceBtn), row.activeWorktree && !row.live && !row.pending);
      if (row.live) {
        h.click(h.t('sessionStopOnly'));
        await tick();
        assert.deepEqual(h.posts.at(-1), { action: 'stop', runId: row.runId, turn: 2 });
      } else h.click('Cancel');
      continue;
    }
    h.click('Delete');
    await tick();
    assert.deepEqual(h.posts.at(-1), { action: 'forget', nativeCleanup: 'none', runId: row.runId, turn: 2, force: false });
  }
  assert.equal(h.render().html.match(/data-run-id=/g)?.length, 3);
  assert.equal(h.loads(), 4);
});

test('retained worktrees always use an independent review and keep the local branch', async ctx => {
  const h = await harness(ctx, 'en', [{ ...fixtures[0]!, worktreeStatus: 'merged' }]);
  h.click('Delete First');
  assert.match(h.render().html, /Worktrees and branches will be kept/);
  h.click(h.t('sessionViewTrees'));
  assert.equal(h.navigation.snapshot().activeTab, 'worktrees');
  assert.equal(h.navigation.snapshot().selectedRunId, id(1));
  assert.equal(h.posts.length, 1);
  h.click('Delete First');
  h.click('Delete');
  await tick();
  assert.deepEqual(h.posts.at(-1), { action: 'forget', nativeCleanup: 'none', runId: id(1), turn: 2, force: false });
});

for (const mode of ['group', 'selection'] as const) test(mode + ' preserves retained branches by default', async ctx => {
  const h = await harness(ctx, 'zh', [{ ...fixtures[0]!, worktreeStatus: 'merged' }, fixtures[1]!]);
  if (mode === 'group') h.click('删除本组子会话记录 · 2');
  else {
    h.check(h.t('sessionSelectAll'));
    h.click('删除所选');
  }
  assert.ok(h.render().html.includes(h.t('sessionKeepTrees')));
  h.pick(h.t('sessionCleanupLabel'), 'none');
  h.click('删除');
  await tick();
  const order = mode === 'group' ? [2, 1] : [1, 2];
  assert.deepEqual(h.posts.at(-1), { action: 'batchForget', nativeCleanup: 'none', force: false,
    targets: order.map(n => ({ runId: id(n), turn: 2 })) });
});

for (const mode of ['owner', 'project'] as const) test(mode + ' headers protect an all-active group', async ctx => {
  const h = await harness(ctx, 'en', fixtures.slice(0, 2).map(row => ({ ...row, activeWorktree: true, worktreeStatus: 'active' })));
  if (mode === 'project') h.click('By project');
  h.click('Collapse all');
  h.click((mode === 'owner' ? 'Delete all' : 'Delete group') + ' · 2');
  assert.equal(h.render().controls.find(c => c.tag === 'button' && c.text === 'Delete'), undefined);
  assert.doesNotMatch(h.render().html, /Sessions to delete · 0|Estimated space freed · 0 B|Worktrees and branches will be kept/);
  assert.ok(h.control(h.t('sessionForceEntry')));
  assert.ok(h.render().html.includes(h.t('sessionOwnerSafeHint')));
  assert.match(h.render().html, /Protected sessions skipped · 2/);
  assert.equal(h.posts.length, 1);
});

for (const mode of ['By main session', 'By project', 'Flat list']) test(mode + ' deletes only eligible records in the filtered selection', async ctx => {
  const h = await harness(ctx);
  h.click(mode);
  h.check('Select all');
  assert.equal(h.control('Select all', 'input').checked, true);
  assert.match(h.render().html, /6 selected/);
  h.check('Select all', false);
  assert.doesNotMatch(h.render().html, /oct-sm-bulk/);
  h.control('Search title, project, model or ID', 'input').onChange({ currentTarget: { value: 'launch' } });
  h.check('Select all');
  h.click('Delete selected');
  h.click('Delete');
  await tick();
  assert.deepEqual(h.posts.at(-1), { action: 'batchForget', nativeCleanup: 'none', force: false,
    targets: fixtures.slice(0, 2).map(({ runId }) => ({ runId, turn: 2 })) });
});

test('record-only batches preserve every chunk and aggregate removals, skips and bytes before one reload', async ctx => {
  const many = Array.from({ length: 502 }, (_, index) => ({ ...fixtures[0]!, runId: id(index + 1), storageBytes: 1024 }));
  const h = await harness(ctx, 'en', many, { nativeCleanupOnForget: 'none' }, [
    { archived: 0, deleted: 494, skipped: 2, unsupported: 3, failed: 1 },
    { archived: 0, deleted: 0, skipped: 0, unsupported: 0, failed: 1 },
  ]);
  h.skipped.add(id(501));
  h.click('Collapse all');
  h.check('Select all');
  h.click('Delete selected');
  const label = h.t('sessionCleanupLabel');
  assert.equal(h.control(label, 'picker').value, 'none');
  assert.ok(h.render().html.includes(h.t('sessionCleanupNoneHint')));
  h.pick(label, 'delete');
  assert.match(h.render().html, /This cannot be undone/);
  h.click('Delete');
  await tick();
  const parts = h.posts.filter(post => post.action === 'batchForget');
  assert.deepEqual(parts.map(part => part.nativeCleanup), ['delete', 'delete']);
  assert.match(h.render().html, /Native sessions deleted · 494 · Native cleanup skipped · 2 · Native cleanup unsupported · 3 · Native cleanup failed · 2/);
  assert.deepEqual(parts.map(part => [part.targets.length, part.force]), [[500, false], [2, false]]);
  assert.deepEqual(parts.flatMap(part => part.targets), many.map(({ runId }) => ({ runId, turn: 2 })));
  assert.match(h.render().html, /Deleted · 501 · Freed 501 KB · Skipped · 1/);
  assert.equal(h.loads(), 2);
});

test('archive ignores selected running and pending tasks without blocking delete', async ctx => {
  const h = await harness(ctx);
  h.check('Select Queued');
  h.check('Select In progress');
  assert.equal(h.control('Batch archive').disabled, true);
  assert.equal(h.control('Delete selected').disabled, false);
  h.check('Select Protected');
  h.click('Batch archive');
  await tick();
  assert.deepEqual(h.posts.at(-1), { action: 'batchArchive', targets: [{ runId: id(3), turn: 2 }] });
});

test('quick selection, bulk archive and restore prune selection and clear only successful workbench targets', async ctx => {
  const h = await harness(ctx);
  h.pick('Quick select', 'orphanOwners');
  assert.match(h.render().html, /1 selected/);
  h.open('sessions', id(6));
  h.click('Batch archive');
  await tick();
  assert.deepEqual(h.posts.at(-1), { action: 'batchArchive', targets: [{ runId: id(6), turn: 2 }] });
  assert.equal(h.navigation.snapshot().selectedRunId, undefined);
  assert.match(h.render().html, /Archived · 1/);
  assert.doesNotMatch(h.render().html, /oct-sm-bulk/);
  h.click('Archived 1');
  h.check('Select History');
  h.click('Batch restore');
  await tick();
  assert.match(h.render().html, /Restored · 1/);
  assert.equal(h.refreshes(), 2);
});

test('single actions copy IDs, support Codex naming, require confirmations and open the selected run', async ctx => {
  const h = await harness(ctx);
  h.click('Manage First');
  assert.match(h.render().html, /codex:\/\/threads\//);
  h.click('Copy run ID');
  h.click('Copy thread ID');
  assert.deepEqual(h.copied, [id(1), threadId]);
  h.click('Rename');
  h.control('Rename', 'input').onChange({ currentTarget: { value: 'Updated' } });
  h.check('Also rename in Codex', false);
  h.render().controls.find(c => c.tag === 'form')!.props.onSubmit({ preventDefault() {} });
  await tick();
  assert.deepEqual(h.posts.at(-1), { action: 'rename', title: 'Updated', runId: id(1), turn: 2, native: false });
  h.click('Manage Updated');
  h.click('Archive in both');
  assert.match(h.render().html, /Codex may also archive child threads/);
  h.click('Cancel');
  h.click('Manage Updated');
  h.click('Delete session');
  assert.match(h.render().html, /Sessions to delete · 1/);
  h.click('Delete');
  await tick();
  assert.deepEqual(h.posts.at(-1), { action: 'forget', nativeCleanup: 'none', runId: id(1), turn: 2, force: false });
  h.click('Second');
  await tick();
  assert.equal(h.navigation.snapshot().selectedRunId, id(2));
  assert.equal(h.navigation.snapshot().activeTab, 'tasks');
});

test('a refreshed turn invalidates prior selection and confirmation', async ctx => {
  const h = await harness(ctx);
  h.check('Select First');
  h.click('Delete selected');
  h.update(fixtures.map(row => ({ ...row, turns: 3 })));
  h.click('Refresh');
  await tick();
  assert.doesNotMatch(h.render().html, /role="dialog"|oct-sm-bulk/);
  assert.deepEqual(h.posts.map(p => p.action), ['list', 'list']);
});

test('Chinese labels, manual collapse and filter expansion stay usable', async ctx => {
  const h = await harness(ctx, 'zh');
  assert.match(h.render().html, /会话管理/);
  h.click('全部折叠');
  assert.doesNotMatch(h.render().html, /data-run-id/);
  h.click('可安全清理');
  h.render();
  assert.match(h.render().html, /历史主会话/);
  assert.equal(h.render().html.match(/data-run-id=/g)?.length, 3);
  h.click('全部折叠');
  assert.doesNotMatch(h.render().html, /data-run-id/);
});

test('large selections respect the 500-target limit and preserve a skipped workbench selection', async ctx => {
  const many = Array.from({ length: 501 }, (_, index) => ({ ...fixtures[0]!, runId: id(index + 1) }));
  const h = await harness(ctx, 'en', many);
  h.open('sessions', id(501));
  h.skipped.add(id(501));
  h.click('Collapse all');
  h.check('Select group Launch plan');
  h.click('Batch archive');
  await tick();
  const parts = h.posts.flatMap(post => 'targets' in post ? [post.targets] : []);
  assert.deepEqual(parts.map(part => part.length), [500, 1]);
  assert.equal(new Set(parts.flat().map(item => item.runId)).size, 501);
  assert.equal(h.navigation.snapshot().selectedRunId, id(501));
  assert.match(h.render().html, /Archived · 500 · Skipped · 1/);
  assert.match(h.render().html, /1 selected/);
});

test('actions dialog protects unfinished work while preserving archive behavior', async ctx => {
  const h = await harness(ctx);
  for (const title of ['Protected', 'Queued', 'In progress']) {
    h.click('Manage ' + title);
    h.click('Delete session');
    assert.equal(h.render().controls.find(c => c.tag === 'button' && c.text === 'Delete'), undefined);
    const forceBtn = h.render().controls.find(c => c.tag === 'button' && c.text === h.t('sessionForceEntry'));
    assert.equal(Boolean(forceBtn), title === 'Protected');
    h.click('Cancel');
  }
  h.click('Manage Protected');
  h.click('Archive in Octopus');
  await tick();
  assert.deepEqual(h.posts.at(-1), { action: 'archive', runId: id(3), turn: 2 });
  h.click('Manage First');
  h.click('Archive in both');
  assert.equal(h.posts.length, 2);
  h.click('Archive in both');
  await tick();
  assert.deepEqual(h.posts.at(-1), { action: 'nativeArchive', runId: id(1), turn: 2 });
});

test('failed single cleanup keeps the row visible and explains why', async ctx => {
  const h = await harness(ctx);
  h.skipped.add(id(1));
  h.click('Delete First');
  h.click('Delete');
  await tick();
  assert.match(h.render().html, /Worktree cleanup failed. The session record was kept/);
  assert.ok(h.control('Delete First'));
  assert.equal(h.loads(), 2);
});

test('Chinese quick presets and group confirmation explain the scope and receipt', async ctx => {
  const h = await harness(ctx, 'zh');
  h.pick('快速选择', 'cleanable');
  assert.match(h.render().html, /已选 3 项/);
  h.pick('快速选择', 'withWorktree');
  assert.match(h.render().html, /已选 1 项/);
  h.click('删除本组子会话记录 · 5');
  assert.match(h.render().html, /DSH 主会话本身不受影响/);
  assert.match(h.render().html, /将跳过 3 个受保护的子会话/);
  h.click('删除');
  await tick();
  assert.match(h.render().html, /已删除 2 个子会话 · 已释放 15 MB/);
});

test('current modes link to agents and historical storage controls the Codex desktop link', async ctx => {
  const rows = [
    fixtures[0]!, { ...fixtures[1]!, nativeStorage: 'isolated' as const },
    { ...fixtures[2]!, accountId: 'cx-fixture' }, { ...fixtures[3]!, threadId: 'invalid' },
  ];
  const h = await harness(ctx, 'en', rows, { codexSessionStorage: 'isolated' });
  const html = h.render().html;
  assert.match(html, /Codex<\/strong> Isolated/);
  assert.doesNotMatch(html, /OpenCode<\/strong>/);
  assert.doesNotMatch(html, /Auto-archive/);
  assert.equal(html.match(/data-tone="isolated"/g)?.length, 1);
  for (const row of rows) {
    h.click('Manage ' + row.title);
    assert.equal(h.render().html.includes('codex://threads/' + threadId), row.runId === id(1));
    h.click('Close');
  }
  h.click('Configure');
  assert.equal(h.navigation.snapshot().activeTab, 'agents');
});

test('standalone sessions show isolated storage by default', async ctx => {
  const h = await harness(ctx);
  assert.match(h.render().html, /Codex<\/strong> Isolated/);
  assert.doesNotMatch(h.render().html, /OpenCode<\/strong>/);
  h.click('Delete First');
  assert.equal(h.control(h.t('sessionCleanupLabel'), 'picker').value, 'none');
  assert.ok(h.render().html.includes(h.t('sessionCleanupNoneHint')));
  h.click(h.t('sessionUsePreference') + ' · ' + h.t('sessionCleanupArchive'));
  assert.match(h.render().html, /Archive linked Codex threads and permanently delete/);
});

test('per-deletion choices change warnings and report the native result separately', async ctx => {
  const h = await harness(ctx, 'en', fixtures, { codexAutoArchive: false, nativeCleanupOnForget: 'delete' }, [
    { archived: 1, deleted: 0, skipped: 0, unsupported: 0, failed: 0 },
    { archived: 0, deleted: 0, skipped: 1, unsupported: 0, failed: 0 },
  ]);
  assert.doesNotMatch(h.render().html, /Auto-archive/);
  const label = h.t('sessionCleanupLabel');
  h.click('Delete First');
  assert.equal(h.control(label, 'picker').value, 'none');
  h.pick(label, 'delete');
  assert.match(h.render().html, /This cannot be undone/);
  h.pick(label, 'archive');
  assert.ok(h.render().html.includes(h.t('sessionCleanupArchiveHint')));
  assert.doesNotMatch(h.render().html, /This cannot be undone/);
  h.click('Delete');
  await tick();
  assert.deepEqual(h.posts.at(-1), { action: 'forget', runId: id(1), turn: 2, force: false, nativeCleanup: 'archive' });
  assert.match(h.render().html, /Session deleted · Native sessions archived · 1/);
  h.check('Select Second');
  h.click('Delete selected');
  assert.equal(h.control(label, 'picker').value, 'none');
  assert.ok(h.render().html.includes(h.t('sessionCleanupNoneHint')));
  assert.doesNotMatch(h.render().html, /permanently delete linked|This cannot be undone/i);
  h.click('Delete');
  await tick();
  assert.deepEqual(h.posts.at(-1), { action: 'batchForget', targets: [{ runId: id(2), turn: 2 }], force: false, nativeCleanup: 'none' });
  assert.match(h.render().html, /Native cleanup skipped · 1/);
});

test('only eligible targets show the native cleanup selector, excluding protected sessions', async ctx => {
  const h = await harness(ctx, 'en', [
    { ...fixtures[0]!, threadId: undefined }, { ...fixtures[1]!, agent: 'custom-acp' }, { ...fixtures[2]!, agent: 'agy' },
  ]);
  h.check('Select all');
  h.click('Delete selected');
  assert.doesNotMatch(h.render().html, /External native sessions/);
  h.click('Delete');
  await tick();
  assert.deepEqual(h.posts.at(-1), { action: 'batchForget', targets: [{ runId: id(1), turn: 2 }, { runId: id(2), turn: 2 }],
    nativeCleanup: 'none', force: false });
});

test('Chinese mode summary, AGY delete warning and failure receipt use localized copy', async ctx => {
  const h = await harness(ctx, 'zh', [{ ...fixtures[0]!, agent: 'agy' }],
    { codexSessionStorage: 'shared', nativeCleanupOnForget: 'none' },
    [{ archived: 0, deleted: 0, failed: 1, unsupported: 0, skipped: 0 }]);
  assert.match(h.render().html, /共享 · 自动归档/);
  h.click(h.t('sessionDeleteRow', { name: 'First' }));
  assert.match(h.render().html, /保留外部原生会话/);
  h.pick('外部原生会话处理方式', 'delete');
  assert.match(h.render().html, /此操作无法撤销/);
  assert.doesNotMatch(h.render().html, /保留外部原生会话/);
  h.click('删除');
  await tick();
  assert.deepEqual(h.posts.at(-1), { action: 'forget', runId: id(1), turn: 2, nativeCleanup: 'delete', force: false });
  assert.match(h.render().html, /已删除子会话 · 原生清理失败 · 1/);
  h.click('切换模式');
  assert.equal(h.navigation.snapshot().activeTab, 'agents');
});

for (const locale of ['en', 'zh'] as const) test(locale + ' storage settings are visible, editable and honor read-only mode', async ctx => {
  const t = makeT(locale);
  const h = await loadStatefulUiBundle(`export { LocalAgentsPanel } from './src/ui/LocalAgentsPanel.tsx';`);
  ctx.after(h.resetHooks);
  const savedAgents = createDefaultLocalAgentsConfig();
  let localAgents = savedAgents;
  const render = (disabled = false) => h.render(h.exports.LocalAgentsPanel, {
    t, locale, view: 'agents', instance: 'test', initialToolTab: 'codex', savedAgents, disabled,
    agyStatus: null, statusSnapshot: { agents: [], busy: false }, draft: { localAgents, custom: [] },
    onChange: (next: LocalAgentsConfig) => { localAgents = next; },
  });
  const control = (label: string, tag = 'picker') => render().controls.find(c => c.tag === tag && c.props['aria-label'] === label)!.props;
  const html = render().html;
  assert.ok(html.indexOf('dtr-session-storage') >= 0 && html.indexOf('dtr-session-storage') < html.indexOf('dtr-advanced'));
  assert.ok(html.includes(t('sessionCodexIsolatedHint')));
  assert.ok(html.includes(t('sessionCodexManagedHint')));
  assert.doesNotMatch(html, /opencodeSessionStorage/);
  const prefix = () => render().controls.find(c => c.props.id === 'test-codex-prefix')!.props;
  assert.equal(prefix().value, '🐙');
  prefix().onChange({ currentTarget: { value: '' } });
  assert.equal(control(t('sessionCodexStorage')).value, 'isolated');
  control(t('sessionCodexStorage')).onChange('shared');
  assert.ok(render().html.includes(t('sessionCodexSharedHint')));
  for (const inheritField of ['sessionInheritCodex', 'sessionInheritAgy'] as const) {
    assert.equal(control(t(inheritField), 'input').checked, true);
  }
  const toggle = control(t('sessionAutoArchive'), 'input');
  assert.equal(toggle.checked, true);
  toggle.onChange({ currentTarget: { checked: false } });
  assert.equal(control(t('sessionCleanupDefault')).value, 'archive');
  control(t('sessionCleanupDefault')).onChange('delete');
  assert.ok(render().html.includes(t('sessionCleanupDeleteHint')));
  assert.deepEqual({ ...localAgents }, { ...savedAgents, codexTitlePrefix: '', codexSessionStorage: 'shared',
    codexAutoArchive: false, nativeCleanupOnForget: 'delete' });
  const locked = render(true).controls;
  for (const id of ['test-codex-prefix', 'test-auto-archive', 'test-codexSessionStorage',
    'test-codexInheritHostConfig', 'test-agyInheritHostConfig']) {
    assert.ok(locked.find(c => c.props.id === id)?.props.disabled, id);
  }
  assert.ok(locked.find(c => c.props['aria-label'] === t('sessionCleanupDefault'))?.props.disabled);
});

test('Workbench passes saved storage to Sessions and defaults to preserving native sessions for single and group task deletion', async ctx => {
  const t = makeT('en');
  const h = await loadStatefulUiBundle(`
    export { OctopusWorkbench } from './src/ui/OctopusWorkbench.tsx';
    export { createDefaultRoutingConfig } from './src/core/routing-policy.ts';
    export { observeLocalAgentRunsList } from './src/ui/local-agent-runs-client.ts';
    export { bindOctopusLayout, openWorkbench } from './src/ui/octopus-navigation.ts';
  `, {
    document: { baseURI: 'https://example.test/', addEventListener() {}, removeEventListener() {} },
    window: { location: new URL('https://example.test/'), addEventListener() {}, removeEventListener() {} },
    fetch: async (url: string) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/runs/stream')) return new Response(null, { status: 404 });
      if (path.endsWith('/runs')) return Response.json({ runs: [{ ...plain, phase: 'completed', agent: 'codex', threadId }] });
      if (path.endsWith('/sessions')) return Response.json({ sessions: fixtures });
      return Response.json({ items: [], agents: [] });
    },
  });
  const channel = h.exports.observeLocalAgentRunsList();
  const unsubscribe = channel.subscribe(() => {});
  const unbind = h.exports.bindOctopusLayout({ selectPanel() {} });
  ctx.after(() => { unsubscribe(); unbind(); h.resetHooks(); });
  await ctx.waitFor(() => assert.equal(channel.getSnapshot().runs.length, 1));
  const config = { ...h.exports.createDefaultRoutingConfig(), localAgents: {
    ...createDefaultLocalAgentsConfig(), codexSessionStorage: 'shared', nativeCleanupOnForget: 'delete',
  } };
  const render = () => h.render(h.exports.OctopusWorkbench, { t, config, renderEditor: () => null });
  const findButton = (label: string) => render().controls.find(c => c.tag === 'button' && (c.props['aria-label'] ?? c.text) === label);
  const click = (label: string) => {
    const button = findButton(label);
    assert.ok(button, 'Missing ' + label);
    button.props.onClick({ stopPropagation() {} });
  };
  assert.equal(findButton(t('octopusDelete')), undefined);
  assert.equal(findButton(t('octopusClearSettled')), undefined);
  click(t('octopusAll'));
  click(t('octopusDelete'));
  assert.ok(render().html.includes(t('sessionCleanupNoneHint')));
  assert.ok(render().html.includes(t('sessionUsePreference')));
  click(t('octopusClose'));
  config.localAgents.nativeCleanupOnForget = 'none';
  click(t('octopusClearSettled'));
  assert.ok(render().html.includes(t('sessionCleanupNoneHint')));
  click(t('octopusClose'));
  h.exports.openWorkbench('sessions');
  assert.match(render().html, /Codex<\/strong> Shared/);
});
