import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { ManualMember } from '../src/core/manual-merge.ts';
import { makeRun, makeWorktree } from './fixtures/opencode-ui.ts';
import { loadStatefulUiBundle } from './fixtures/stateful-ui.ts';
import { makeT } from './native-ui-helpers.ts';
import { historySummary, manualMember } from '../src/ui/worktree-state.ts';

const t = makeT('zh');
const main = 'refs/heads/main', next = 'refs/heads/release';
const commit = 'c'.repeat(40), batchId = '81ae0ded-886e-4712-936d-ca4ac62ebccc';
const receipt = { source: 'worker', delivery: 'answer', acceptance: 'not_requested', sideEffects: 'unknown' } as const;
const run = (runId: string, sessionId = 'owner') => makeRun({ runId, sessionId, receipt, description: 'Task ' + runId,
  worktree: makeWorktree({ branch: 'octopus/' + runId, path: '/managed/' + runId, directoryIdentity: '1/' + runId }) });
const a = run('one'), b = run('two', 'other');
const selection = [a, b].map(r => manualMember(r)!);
const asPlain = (value: unknown) => JSON.parse(JSON.stringify(value));
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
const plan = (request: any) => ({ ok: true, action: 'preflight', autoCleanup: false, paths: ['src/a.ts', 'a, b'],
  plan: { targetRef: request.targetRef, targetCommit: 'a'.repeat(40), strategy: 'squash', commitMessage: request.commitMessage,
    members: request.members.map((m: ManualMember) => ({ ...m, snapshot: 'b'.repeat(64) })) } });
const success = (action: string, members: ManualMember[], removed: string[] = []) => ({
  ok: true, action, batchId, commit, items: members.map(({ runId, turn, sessionId }) =>
    ({ runId, turn, sessionId, status: removed.includes(runId) ? 'removed' : 'retained' })),
});

async function harness(ctx: TestContext, runs = [a, b], store = new Map<string,string>()) {
  const posts: any[] = [];
  let mounted: any;
  const root = { render(element: any) { mounted = element; }, unmount() { mounted = undefined; } };
  const api = {
    pref: false,
    current: runs,
    respond(body: any): any {
      const { action, members } = body;
      if (action === 'settings') {
        if (body.autoCleanup !== undefined) api.pref = body.autoCleanup;
        return { ok: true, action, autoCleanup: api.pref };
      }
      if (action === 'targets') return { ok: true, action, targets: members.map((m: ManualMember) => ({
        ...m, repoId: m.runId === 'third' ? 'other' : 'repo', refs: [main, next], preferred: main })) };
      if (action === 'preflight') return { ...plan(body), autoCleanup: api.pref };
      if (action === 'commit') return success(action, members, api.pref ? ['one'] : []);
      return success(action, members, ['one', 'two']);
    },
  };
  const h = await loadStatefulUiBundle(`
    export { WorktreeStoragePanel } from './src/ui/WorktreeStoragePanel.tsx';
    export { ManualMergeButton, ManualCleanupSetting, MergeDialog, openManualMerge, closeManualMerge } from './src/ui/ManualMerge.tsx';
    export { ManualFlow, cleanupPreference, sendManual } from './src/ui/manual-merge-client.ts';
    export { WorktreeHistory } from './src/ui/WorktreeMergeNotice.tsx';
  `, {
    window: { sessionStorage: { getItem: (k: string) => store.get(k), setItem: (k: string, v: string) => store.set(k, v),
      removeItem: (k: string) => store.delete(k) }, location: new URL('https://example.test/dsh/'), addEventListener() {}, removeEventListener() {} },
    document: { baseURI: 'https://example.test/dsh/', body: { appendChild() {} }, createElement: () => ({ remove() {} }),
      addEventListener() {}, removeEventListener() {} },
    HTMLElement: class {},
    fetch: async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/runs/stream')) return new Response(new ReadableStream({ start(c) {
        c.enqueue(new TextEncoder().encode('event: snapshot\ndata: ' + JSON.stringify({ runs: api.current }) + '\n\n'));
        init.signal?.addEventListener('abort', () => c.close(), { once: true });
      } }));
      if (path.endsWith('/runs')) return Response.json({ runs: api.current });
      assert.equal(path, '/dsh/api/octopus/worktrees/manual-merge');
      assert.equal(init.method, 'POST');
      assert.equal(init.credentials, 'same-origin');
      const body = JSON.parse(String(init.body));
      posts.push(body);
      const result = await api.respond(body);
      return Response.json(result, { status: result.ok ? 200 : 409 });
    },
  }, { 'react-dom/client': { createRoot: () => root } });
  ctx.after(() => { h.exports.closeManualMerge(); h.resetHooks(); });
  const render = () => h.render(mounted.type, mounted.props);
  const button = (label: string) => render().controls.find(c => c.text === label)!;
  const untilReady = () => ctx.waitFor(() => assert.equal(mounted.props.flow.get().phase, 'ready'));
  return { ...h, api, posts, renderDialog: render, button, untilReady, current: () => mounted?.props?.flow,
    count: (action: string) => posts.filter(p => p.action === action).length };
}

test('only the clicked task is preflighted, submitted once and offered one cleanup prompt across all surfaces', async ctx => {
  const h = await harness(ctx);
  const open = () => h.render(h.exports.ManualMergeButton, { run: b, t, className: 'test' }).controls[0]!.props.onClick();
  open(); open();
  h.renderDialog();
  await h.untilReady();
  assert.equal(h.count('commit'), 0);
  const ready = h.renderDialog();
  assert.match(ready.html, /Task two/);
  assert.doesNotMatch(ready.html, /Task one/);
  assert.match(ready.html, /refs\/heads\/main/);
  assert.match(ready.html, /合为一个本地提交/);
  const message = ready.controls.find(c => c.tag === 'input')!;
  message.props.onChange({ currentTarget: { value: 'my commit' } });
  assert.equal(h.button('合入到 main').props.disabled, true);
  await h.untilReady();
  const click = h.button('合入到 main').props.onClick;
  click(); click();
  await ctx.waitFor(() => assert.equal(h.current().get().phase, 'ask'));
  const body = h.posts.find(p => p.action === 'commit');
  assert.equal(h.count('commit'), 1);
  assert.equal(body.commitMessage, 'my commit');
  assert.deepEqual(body.members, [{ ...selection[1], snapshot: 'b'.repeat(64) }]);
  assert.equal((h.renderDialog().html.match(/是否清理本次已合入的工作树？/g) ?? []).length, 1);
  h.button('保留').props.onClick();
  assert.equal(h.current(), undefined);
  assert.equal(h.count('cleanup'), 0);
});

test('rejected preflight lists literal conflicts and cannot submit or show success', async ctx => {
  const h = await harness(ctx);
  const respond = h.api.respond;
  h.api.respond = body => body.action === 'preflight' ? { ok: false, error: 'checkout_conflict', paths: ['a, b', 'src/冲突.ts'] } : respond(body);
  h.exports.openManualMerge([a, b], t);
  h.renderDialog();
  await ctx.waitFor(() => assert.equal(h.current().get().phase, 'error'));
  assert.match(h.renderDialog().html, /本地修改.*a, b.*src\/冲突.ts/s);
  await h.current().commit();
  assert.equal(h.count('commit'), 0);
  assert.doesNotMatch(h.renderDialog().html, /已合入到|是否清理/);
  h.api.respond = respond;
  h.button('重新预检').props.onClick();
  await h.untilReady();
  h.api.respond = () => ({ ok: false, error: 'target_write_denied' });
  await h.current().commit();
  assert.match(h.renderDialog().html, /没有写入权限/);
  assert.equal(h.count('cleanup'), 0);
});

test('changing branch or turn invalidates the plan and an older response cannot restore it', async ctx => {
  const h = await harness(ctx);
  const flow = new h.exports.ManualFlow([a, b]);
  await flow.load();
  const gate = Promise.withResolvers<void>();
  const respond = h.api.respond;
  h.api.respond = async body => {
    if (body.targetRef === main) await gate.promise;
    return respond(body);
  };
  const delayed = flow.edit(main, 'old');
  assert.equal(flow.get().ready, undefined);
  await flow.edit(next, 'new');
  gate.resolve();
  await delayed;
  assert.equal(flow.get().ready.plan.targetRef, next);
  flow.observe([a, { ...b, turns: 2 }]);
  assert.equal(flow.get().ready, undefined);
  await flow.commit();
  assert.equal(h.count('commit'), 0);
});

test('automatic cleanup keeps failed tasks and retries only those receipts, never the merge', async ctx => {
  const h = await harness(ctx);
  h.api.pref = true;
  const flow = new h.exports.ManualFlow([a, b]);
  await flow.load();
  await flow.commit();
  assert.equal(flow.get().phase, 'retained');
  assert.deepEqual(asPlain(flow.get().remaining.map((m: ManualMember) => m.runId)), ['two']);
  const respond = h.api.respond;
  h.api.respond = () => { throw new Error('offline'); };
  await flow.clean();
  assert.equal(flow.get().phase, 'retained');
  h.api.respond = respond;
  await Promise.all([flow.clean(), flow.clean()]);
  assert.equal(flow.get().phase, 'cleaned');
  assert.equal(h.count('commit'), 1);
  assert.equal(h.count('cleanup'), 2);
  for (const body of h.posts.filter(p => p.action === 'cleanup'))
    assert.deepEqual(body, { action: 'cleanup', batchId, commit, members: [selection[1]] });
});

test('lost response requires a matching published receipt on refresh', async ctx => {
  const h = await harness(ctx);
  const flow = new h.exports.ManualFlow([a]);
  await flow.load();
  const sent = flow.get().ready.plan.members[0];
  h.api.respond = () => { throw new Error('disconnected'); };
  await flow.commit();
  await flow.refresh();
  assert.equal(flow.get().phase, 'unknown');
  await flow.commit();
  assert.equal(h.count('commit'), 1);
  h.api.current = [{ ...a, worktree: { ...a.worktree!, status: 'merged', mergedVia: 'ui', mergeStrategy: 'squash', mergedSourceCommit: commit, mergeCommit: commit,
    agentMerge: { status: 'merged', turn: 1, stage: 'complete', actor: 'user', cleanup: 'retained', targetBranch: 'main', verified: true, commit, batchId,
      plannedCommit: commit, checkoutSync: { head: 'a'.repeat(40), commit, targetBranch: 'main', checkout: null, identity: '', files: [] },
      outcome: 'newly_merged', manual: { ...sent, repoId: 'repo', head: commit, targetRef: main, memberCount: 1 }, snapshot: sent.snapshot } } }];
  await flow.refresh();
  assert.equal(flow.get().phase, 'ask');
  await flow.refresh();
  assert.equal(h.count('commit'), 1);
});

test('settings and the prompt share a single opt-in write, independent of routing drafts', async ctx => {
  const h = await harness(ctx);
  const setting = (compact: boolean) => h.render(h.exports.ManualCleanupSetting, { compact, t });
  setting(false);
  await ctx.waitFor(() => assert.equal(h.exports.cleanupPreference.get().value, false));
  const gate = Promise.withResolvers<void>();
  const respond = h.api.respond;
  h.api.respond = async body => { await gate.promise; return respond(body); };
  const change = setting(true).controls.find(c => c.props.type === 'checkbox')!.props.onChange;
  change(); change();
  assert.equal(setting(false).controls.find(c => c.props.role === 'switch')!.props.disabled, true);
  gate.resolve();
  await ctx.waitFor(() => assert.equal(h.exports.cleanupPreference.get().value, true));
  assert.equal(setting(false).controls.find(c => c.props.role === 'switch')!.props['aria-checked'], true);
  assert.deepEqual(h.posts, [{ action: 'settings' }, { action: 'settings', autoCleanup: true }]);
  h.api.respond = () => ({ ok: false, error: 'forbidden' });
  await h.exports.cleanupPreference.update(false);
  assert.match(setting(false).html, /无法确认清理设置/);
});

test('storage modes never share deletion selection or mix repositories and stale turns', async ctx => {
  const third = run('third'), denied = run('denied'), old = run('old');
  const runs = [a, b, third, old, denied, { ...run('archived'), sessionArchived: true }, { ...run('live'), phase: 'running' as const }];
  const h = await harness(ctx, runs);
  const respond = h.api.respond;
  h.api.respond = body => body.members?.[0]?.runId === 'denied' ? { ok: false, error: 'target_write_denied' } : respond(body);
  const snapshot = { totalBytes: 224, safeCleanBytes: 0, totalCount: 7, liveCount: 1, pendingCount: 6, safeCleanCount: 0, orphanCount: 0, items: runs.map(r => ({ ...r.worktree, id: r.runId, dirName: r.runId, runId: r.runId, runDescription: r.description,
    sessionId: r.sessionId, runPhase: r.phase, runTurn: r === old ? 2 : r.turns, updatedAt: 42, sizeBytes: 32,
    cleanupToken: r.runId.padEnd(64,'a'), worktreeStatus: 'active', hasChanges: true, classification: 'pending_changes', safeToAutoClean: false })) };
  const view = { cached: () => snapshot, load: async () => ({ ok: true, snapshot }), cleanup: assert.fail, review: assert.fail };
  const render = () => h.render(h.exports.WorktreeStoragePanel, { t, view, runs });
  const click = (text: string) => {
    const el = render().controls.find(c => c.text === text);
    assert.ok(el && !el.props.disabled, text);
    el.props.onClick();
  };
  const rows = () => render().controls.filter(c => c.props.type === 'checkbox');
  render(); await tick();
  assert.equal(rows().length, 0);
  click('批量删除');
  rows()[1]!.props.onChange({ currentTarget: { checked: true } });
  assert.ok(rows().some(c => c.props.checked));
  click('批量合入');
  render();
  await ctx.waitFor(() => assert.match(render().html, /选择仓库/));
  assert.equal(rows().length, 0);
  const pick = (name: string, value: string) => render().controls.find(c => c.tag === 'picker' && c.props['aria-label'] === name)!.props.onChange(value);
  pick('仓库', 'repo');
  assert.match(render().html, /已选 0 项/);
  assert.equal(rows().length, 2);
  assert.ok(render().controls.find(c => c.text === '预检合入')!.props.disabled);
  rows()[0]!.props.onChange({ currentTarget: { checked: true } });
  assert.match(render().html, /已选 1 项/);
  click('全选可合入项');
  assert.match(render().html, /已选 2 项/);
  pick('本地目标', next);
  assert.equal(rows().filter(c => c.props.checked).length, 0);
  click('全选可合入项'); click('取消全选');
  assert.ok(rows().every(c => !c.props.checked));
  click('全选可合入项'); click('预检合入');
  h.renderDialog();
  await h.untilReady();
  assert.deepEqual(asPlain(h.current().members).map((m: ManualMember) => m.runId).sort(), ['one', 'two']);
  assert.equal(h.current().get().targetRef, next);
  h.exports.closeManualMerge();
  click('批量删除');
  assert.ok(rows().every(c => !c.props.checked));
  assert.equal(h.count('commit'), 0);
  assert.ok(h.posts.every(p => p.members?.every((m: ManualMember) => !['old','archived','live'].includes(m.runId))));
});

test('historical waits are selectable, acknowledged trees and sync journals remain read-only', async ctx => {
  const h = await harness(ctx);
  const pending = { status: 'processing' as const, turn: 1, stage: 'checking' as const, reason: 'waiting_for_root' };
  const legacy = { ...a, worktree: { ...a.worktree!, agentMerge: pending } };
  assert.ok(manualMember(legacy));
  for (const w of [{ ...a.worktree!, acknowledgedWithoutProof: true },
    { ...a.worktree!, agentMerge: { ...pending, plannedCommit: commit } }])
    assert.equal(manualMember({ ...a, worktree: w }), undefined);
  assert.equal(historySummary({ ...a.worktree!, acknowledgedWithoutProof: true }, t)?.badge, t('mmAcknowledged'));
  const history = h.render(h.exports.WorktreeHistory, { t, worktree: { ...a.worktree, agentMerge: {
    ...pending, plannedCommit: commit, paths: ['src/a.ts'], decisionToken: 'private-token' } } });
  assert.match(history.html, /尚未核实/);
  assert.match(history.html, /src\/a.ts/);
  assert.doesNotMatch(history.html, /private-token|<button/);
  assert.equal(h.posts.length, 0);
});

test('an offline event or inconsistent success body can never be used as merge proof', async ctx => {
  const h = await harness(ctx);
  const flow = new h.exports.ManualFlow([a]);
  await flow.load();
  const initial = flow.get().ready;
  flow.disconnect();
  await flow.commit(initial);
  assert.equal(flow.get().failure.error, 'connection');
  assert.equal(h.count('commit'), 0);
  await flow.load();
  await flow.commit(initial);
  assert.equal(h.count('commit'), 0, 'a stale button cannot submit a newer confirmation');
  h.api.respond = () => success('commit', [selection[1]!]);
  await flow.commit();
  assert.equal(flow.get().phase, 'unknown');
  await flow.clean();
  assert.equal(h.count('cleanup'), 0);
});

test('a user can enable automatic cleanup and clean this merge without resubmitting', async ctx => {
  const h = await harness(ctx);
  h.exports.openManualMerge([a], t);
  h.renderDialog();
  await h.untilReady();
  h.button('合入到 main').props.onClick();
  await ctx.waitFor(() => assert.equal(h.current().get().phase, 'ask'));
  h.renderDialog();
  await ctx.waitFor(() => assert.equal(h.exports.cleanupPreference.get().value, false));
  h.renderDialog().controls.find(c => c.props.type === 'checkbox')!.props.onChange();
  await ctx.waitFor(() => assert.equal(h.api.pref, true));
  h.button('清理工作树').props.onClick();
  await ctx.waitFor(() => assert.equal(h.current().get().phase, 'cleaned'));
  assert.doesNotMatch(h.renderDialog().html, /是否清理/);
  assert.deepEqual(h.posts.at(-1), { action: 'cleanup', batchId, commit, members: [selection[0]] });
  assert.equal(h.count('commit'), 1);
  h.button('完成').props.onClick();
  const future = new h.exports.ManualFlow([a]);
  await future.load();
  await future.commit();
  assert.equal(future.get().phase, 'cleaned');
  assert.equal(h.count('cleanup'), 1, 'the server already cleaned the second batch');
});

test('partial deletion keeps the merge result visible and retries only intact failures', async ctx => {
  const h = await harness(ctx);
  const reply = h.api.respond;
  h.api.pref = true;
  h.api.respond = body => {
    if (body.action === 'commit') return { ...success('commit', selection), items: [
      { ...selection[0], status: 'partial', reason: 'cleanup_branch_pending' },
      { ...selection[1], status: 'retained', reason: 'branch_checked_out_elsewhere' },
    ] };
    return reply(body);
  };
  h.exports.openManualMerge([a, b], t);
  h.renderDialog();
  await h.untilReady();
  await h.current().commit();
  assert.match(h.renderDialog().html, /工作树目录已移除/);
  assert.match(h.renderDialog().html, /其他工作区正在使用/);
  h.button('重试清理（1）').props.onClick();
  await ctx.waitFor(() => assert.equal(h.current().get().remaining.length, 0));
  assert.deepEqual(h.posts.at(-1).members, [selection[1]]);
  assert.equal(h.count('commit'), 1);
  assert.match(h.renderDialog().html, /cleanup.json/);
  assert.doesNotMatch(h.renderDialog().html, /已全部清理|重试清理/);
});

test('a legacy backup requires a second explicit action and sends no file paths', async ctx => {
  const h = await harness(ctx);
  const tree = { ...a.worktree, status: 'merged', mergedVia: 'agent', mergeCommit: commit, agentMerge: {
    status: 'merged', stage: 'complete', turn: 1, commit, outcome: 'newly_merged',
    checkoutSync: { files: [{ result: 'merged', before: { blob: 'a'.repeat(40) }, path: 'old.txt' }] },
  } };
  h.api.respond = () => ({ ok: true, action: 'restore_backups', commit });
  const render = () => h.render(h.exports.WorktreeHistory, { worktree: tree, run: { ...a, worktree: tree }, t });
  const click = () => render().controls.find(c => c.text === t('mmRestore'))!.props.onClick();
  assert.match(render().html, /old.txt/);
  click();
  assert.equal(h.posts.length, 0);
  assert.match(render().html, /同步前的文件/);
  click();
  await ctx.waitFor(() => assert.match(render().html, /已恢复备份/));
  assert.deepEqual(h.posts, [{ action: 'restore_backups', member: selection[0], commit, targetRef: main }]);
});

test('an uncertain submission survives close, another task entry and reload, with its original receipt and group', async ctx => {
  const store = new Map<string, string>();
  const h = await harness(ctx, [a, b], store);
  const flow = h.exports.openManualMerge([a, b], t, next);
  await flow.load();
  await flow.edit(next, 'private message');
  const sent = flow.get().ready.plan;
  h.api.respond = () => ({ ok: false, error: 'publication_unconfirmed', batchId, plannedCommit: commit });
  await flow.commit();
  assert.equal(flow.get().phase, 'unknown');
  assert.equal(store.size, 1);
  assert.doesNotMatch([...store.values()][0]!, /private message|managed/);
  h.exports.closeManualMerge();
  const again = h.render(h.exports.ManualMergeButton, { run: b, t }).controls[0]!;
  assert.equal(again.text, t('mmVerify'));
  again.props.onClick();
  assert.match(h.renderDialog().html, /octopus\/one.*octopus\/two.*refs\/heads\/release/s);
  assert.ok(h.renderDialog().html.includes(batchId));
  await h.current().commit();
  assert.equal(h.count('commit'), 1);
  h.exports.closeManualMerge();
  const reloaded = await harness(ctx, [a, b], store);
  const check = new reloaded.exports.ManualFlow([a]);
  assert.equal(check.get().phase, 'unknown');
  const merged = [a, b].map((r, i) => ({ ...r, worktree: { ...r.worktree!, status: 'merged', mergedVia: 'ui',
    mergeStrategy: 'squash', mergedSourceCommit: commit, mergeCommit: commit, agentMerge: {
      status: 'merged', turn: 1, stage: 'complete', verified: true, actor: 'user', cleanup: 'retained', targetBranch: 'release',
      commit, batchId, plannedCommit: commit, checkoutSync: { head: sent.targetCommit, commit, targetBranch: 'release' },
      outcome: 'newly_merged', manual: { ...sent.members[i], repoId: 'repo', head: commit, targetRef: next, memberCount: 2 },
      snapshot: sent.members[i].snapshot,
    } } }));
  const history = reloaded.render(reloaded.exports.WorktreeHistory, { t, worktree: merged[1]!.worktree });
  history.controls.find(c => c.text === t('mmVerify'))!.props.onClick();
  assert.deepEqual(asPlain(reloaded.current().members), selection);
  reloaded.exports.closeManualMerge();
  for (const mutate of [
    (r: any) => r.turns++, (r: any) => r.worktree.directoryIdentity = 'replaced',
    (r: any) => r.worktree.agentMerge.batchId = batchId.replace('81a', '82a'),
    (r: any) => r.worktree.agentMerge.plannedCommit = 'e'.repeat(40),
    (r: any) => r.worktree.agentMerge.manual.targetRef = main, (r: any) => r.worktree.agentMerge.manual.repoId = 'other',
    (r: any) => r.worktree.agentMerge.targetBranch = 'main', (r: any) => r.worktree.agentMerge.checkoutSync.targetBranch = 'main',
    (r: any) => r.worktree.agentMerge.checkoutSync.head = commit, (r: any) => r.worktree.agentMerge.snapshot = 'f'.repeat(64),
    (r: any) => r.worktree.agentMerge.manual.runId = 'one',
  ]) {
    reloaded.api.current = asPlain(merged);
    mutate(reloaded.api.current[1]!);
    await check.refresh();
    await check.clean();
    await check.recheck();
    assert.equal(check.get().phase, 'unknown');
    assert.equal(reloaded.posts.length, 0);
  }
  reloaded.api.current = asPlain(merged);
  await check.refresh();
  assert.equal(check.get().phase, 'ask');
  await check.clean();
  assert.deepEqual(reloaded.posts, [{ action: 'cleanup', members: selection, batchId, commit }]);
  assert.equal(store.size, 0);
});

test('malformed publication hints cannot authorize cleanup, and no-journal retry requires fresh checks and consent', async ctx => {
  const h = await harness(ctx);
  const flow = new h.exports.ManualFlow([a]);
  await flow.load();
  const input = { action: 'commit', ...flow.get().ready.plan };
  const respond = h.api.respond;
  for (const fields of [{ batchId }, { plannedCommit: commit }, { batchId: 'bad', plannedCommit: commit },
    { batchId, plannedCommit: 'abc' }, { batchId, plannedCommit: input.targetCommit }, { batchId, plannedCommit: 'e'.repeat(64) }]) {
    h.api.respond = () => ({ ok: false, error: 'publication_unconfirmed', ...fields });
    assert.equal((await h.exports.sendManual(input)).error, 'invalid_receipt_response');
  }
  h.posts.length = 0;
  h.api.respond = () => { throw new Error('lost on send'); };
  await flow.commit();
  flow.dispose();
  const second = new h.exports.ManualFlow([a]);
  await second.load();
  await second.recheck();
  assert.equal(second.get().phase, 'unknown');
  h.api.respond = respond;
  await second.refresh();
  assert.equal(second.get().canRecheck, true);
  await second.recheck();
  assert.equal(second.get().phase, 'ready');
  assert.deepEqual(h.posts.map(p => p.action), ['commit', 'targets', 'preflight']);
});

test('selection is capped at 100 and long branch options belong to the dialog selector', async ctx => {
  const h = await harness(ctx);
  const runs = Array.from({ length: 101 }, (_, i) => run('r' + i));
  const overflow = new h.exports.ManualFlow(runs);
  await overflow.load();
  assert.equal(overflow.get().phase, 'error');
  assert.equal(h.posts.length, 0);
  const ref = 'refs/heads/' + 'a-long-branch/'.repeat(12) + 'tip';
  const respond = h.api.respond;
  h.api.respond = req => {
    const reply = respond(req);
    if (req.action === 'targets') for (const row of reply.targets) row.refs.push(ref);
    return reply;
  };
  h.api.current = runs;
  h.exports.openManualMerge(runs.slice(0, 100), t, ref);
  h.renderDialog();
  await h.untilReady();
  const dialog = h.renderDialog();
  const picker = dialog.controls.find(c => c.tag === 'picker')!;
  assert.equal(picker.props.menuClassName, 'oct-merge-branches');
  assert.equal(picker.props.value, ref);
  assert.ok(dialog.html.includes(ref));
  assert.equal(h.posts.at(-1).members.length, 100);
  assert.equal(h.posts.at(-1).targetRef, ref);
});

test('SSE invalidates ordinary and reviewed deletion confirmations, including stale click handlers', async ctx => {
  const h = await harness(ctx);
  const token = 'a'.repeat(64);
  const item = { ...a.worktree, id: a.runId, dirName: a.runId, runId: a.runId, runDescription: a.description,
    sessionId: a.sessionId, runPhase: a.phase, runTurn: a.turns, updatedAt: 42, sizeBytes: 32, cleanupToken: token,
    worktreeStatus: 'active', hasChanges: true, classification: 'pending_changes', safeToAutoClean: false };
  const snapshot = { totalBytes: 32, safeCleanBytes: 0, totalCount: 1, liveCount: 0, items: [item] };
  const calls: unknown[] = [];
  const view = { cached: () => snapshot, load: async () => ({ ok: true, snapshot }),
    review: async () => ({ ok: true, snapshot, verdicts: [{ id: item.id, verdict: 'confirm', reason: 'review' }] }),
    cleanup: async (body: unknown) => { calls.push(body); return { ok: false, error: 'stale' }; } };
  let runs = [a];
  const render = () => h.render(h.exports.WorktreeStoragePanel, { t, view, runs });
  const button = (text: string) => render().controls.find(c => c.text === text)!;
  const boxes = () => render().controls.filter(c => c.props['aria-label'] === a.description && c.props.type === 'checkbox');
  for (const smart of [false, true]) {
    for (const changed of [makeRun({ ...a, phase: 'running' }), makeRun({ ...a, worktree: { ...a.worktree!, handedOffToRunId: b.runId } }),
      makeRun({ ...a, worktree: { ...a.worktree!, agentMerge: { turn: 1, status: 'processing', plannedCommit: commit } } })]) {
      h.resetHooks();
      runs = [a];
      render(); await tick();
      button(t('mmDelete')).props.onClick();
      if (smart) { button(t('wtSmartClean')).props.onClick(); await tick(); }
      assert.equal(boxes().length, smart ? 2 : 1);
      boxes()[0]!.props.onChange({ currentTarget: { checked: true } });
      if (!smart) button(t('wtDeleteSelected', { count: 1 })).props.onClick();
      const confirm = button(smart ? t('wtSmartDeleteSelected', { count: 1 }) : t('octopusDeleteAction'));
      assert.ok(confirm && !confirm.props.disabled);
      runs = [changed];
      assert.ok(boxes().every(c => !c.props.checked && c.props.disabled));
      confirm.props.onClick();
      runs = [a];
      assert.ok(boxes().every(c => !c.props.checked));
      assert.deepEqual(calls, []);
    }
    if (smart) { button(t('wtSmartClean')).props.onClick(); await tick(); }
    boxes()[0]!.props.onChange({ currentTarget: { checked: true } });
    if (!smart) button(t('wtDeleteSelected', { count: 1 })).props.onClick();
    button(smart ? t('wtSmartDeleteSelected', { count: 1 }) : t('octopusDeleteAction')).props.onClick();
    await tick();
    assert.deepEqual(asPlain(calls.splice(0)), [{ mode: 'selected', selections: [{ id: a.runId, token }] }]);
  }
});

test('standalone branch picker installs styles, opens in the dialog layer, fits 320px and returns keyboard focus', async ctx => {
  const dialog = {};
  let portal: any, target: unknown, css = '', focused = 0;
  const branch = 'feature/' + 'x'.repeat(200);
  const h = await loadStatefulUiBundle(`
    export { OctopusSelect } from './src/ui/OctopusSelect.tsx';
    export { workbenchStyles } from './src/ui/octopus-styles.ts';
  `, {
    document: { body: {}, head: { appendChild(node: any) { css = node.textContent; } },
      getElementById: () => css ? {} : null, createElement: () => ({}), addEventListener() {}, removeEventListener() {} },
    window: { innerWidth: 320, innerHeight: 540, addEventListener() {}, removeEventListener() {} },
  }, { 'react-dom': { createPortal(node: any, container: unknown) { portal = node; target = container; return node; } } });
  ctx.after(() => h.resetHooks());
  const render = () => h.render(h.exports.OctopusSelect, { className: 'oct-merge-branch', menuClassName: 'oct-merge-branches',
    value: branch, options: [{ label: branch, value: branch }] });
  const trigger = () => render().controls.find(c => c.props.role === 'combobox')!.props;
  const initial = trigger();
  initial.ref({ closest(selector: string) { assert.equal(selector, 'dialog[open]'); return dialog; },
    focus() { focused++; }, getBoundingClientRect() { return { left: 18, right: 302, top: 160, bottom: 204, width: 284 }; } });
  initial.onKeyDown({ key: 'ArrowDown', preventDefault() {} });
  const opened = trigger();
  assert.equal(opened['aria-expanded'], true);
  assert.equal(target, dialog);
  assert.equal(portal.props.className, 'oct-sel-menu oct-merge-branches');
  assert.ok(portal.props.style.left + portal.props.style.minWidth <= 312);
  assert.equal(opened.title, branch);
  assert.match(css, /\.oct-sel-menu\s*\{[^}]*position: fixed;[^}]*z-index: 12000/);
  assert.match(css, /\.oct-merge-branches \.oct-sel-option-label\s*\{[^}]*white-space: normal;[^}]*overflow-wrap: anywhere/);
  assert.match(css, /\.oct-merge-branches \.oct-sel-option \{ min-height: 44px/);
  assert.match(h.exports.workbenchStyles, /@media \(pointer: coarse\), \(max-width: 530px\) \{\s*\.oct-storage button:not\(\.oct-sel-trigger\),[^}]*min-height: 44px/);
  opened.onKeyDown({ key: 'Enter', preventDefault() {} });
  assert.equal(trigger()['aria-expanded'], false);
  assert.equal(focused, 1);
});

test('a newer turn frees unaffected tasks without dropping the original pending group or accepting its old plan', async ctx => {
  const h = await harness(ctx);
  const flow = new h.exports.ManualFlow([a, b]);
  await flow.load();
  const respond = h.api.respond;
  h.api.respond = () => ({ ok: false, error: 'timeout' });
  await flow.commit();
  h.api.current = [a, { ...b, turns: 2 }];
  await flow.refresh();
  assert.equal(flow.get().phase, 'unknown');
  h.api.respond = respond;
  const current = new h.exports.ManualFlow([a]);
  await current.load();
  assert.equal(current.get().phase, 'ready');
  const original = new h.exports.ManualFlow([a, b]);
  await original.load();
  await original.commit();
  assert.equal(original.get().phase, 'unknown');
  assert.equal(h.count('commit'), 1);
  assert.equal(h.count('cleanup'), 0);
});

test('GroupPicker enforces single-repo selection and disables Select All across mixed repositories', async ctx => {
  const h = await loadStatefulUiBundle(`
    export { GroupPicker } from './src/ui/DeliveryCard.tsx';
  `, {
    window: { addEventListener() {}, removeEventListener() {}, location: { origin: 'http://localhost' } },
    document: { baseURI: 'http://localhost/' },
    fetch: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
  });
  ctx.after(() => h.resetHooks());
  const repoA1 = makeRun({ runId: 'r-a1', description: 'Repo A task 1', sessionId: 's1', worktree: makeWorktree({ repoRoot: '/repos/alpha' }) });
  const repoA2 = makeRun({ runId: 'r-a2', description: 'Repo A task 2', sessionId: 's1', worktree: makeWorktree({ repoRoot: '/repos/alpha' }) });
  const repoB1 = makeRun({ runId: 'r-b1', description: 'Repo B task 1', sessionId: 's1', worktree: makeWorktree({ repoRoot: '/repos/beta' }) });
  const render = (runs = [repoA1, repoA2, repoB1]) => h.render(h.exports.GroupPicker, { runs, t });
  const initial = render();
  const selectAll = () => render().controls.find(c => c.text === t('dlAll'))!;
  const boxes = () => render().controls.filter(c => c.props.type === 'checkbox');
  assert.equal(initial.controls.filter(c => c.props.type === 'checkbox').length, 3);
  // Across mixed repos with nothing selected yet, Select All must be disabled.
  assert.equal(selectAll().props.disabled, true);
  // Checking a repo-alpha item enables Select All for repo-alpha and disables repo-beta's checkbox.
  boxes()[0]!.props.onChange({ target: { checked: true } });
  const afterPickA = boxes();
  assert.equal(afterPickA[0]!.props.checked, true);
  assert.equal(afterPickA[1]!.props.disabled, false);
  assert.equal(afterPickA[2]!.props.disabled, true);
  assert.equal(selectAll().props.disabled, false);
  // Clicking Select All selects only the two repo-alpha runs, never repo-beta.
  selectAll().props.onClick();
  const afterAll = boxes();
  assert.equal(afterAll[0]!.props.checked, true);
  assert.equal(afterAll[1]!.props.checked, true);
  assert.equal(afterAll[2]!.props.checked, false);
  assert.equal(afterAll[2]!.props.disabled, true);
});

test('model delete suggestions wait for human selection and cannot authorize directory release', async ctx => {
  const h = await harness(ctx);
  const token = '1'.repeat(64), release = '2'.repeat(64);
  const item = { ...a.worktree, id: a.runId, dirName: a.runId, runId: a.runId, runDescription: a.description,
    sessionId: a.sessionId, runPhase: a.phase, runTurn: a.turns, updatedAt: 42, sizeBytes: 32,
    cleanupToken: token, releaseToken: release, worktreeStatus: 'active', hasChanges: false,
    classification: 'empty', safeToAutoClean: true };
  const snapshot = { totalBytes: 32, safeCleanBytes: 32, totalCount: 1, liveCount: 0, items: [item] };
  const calls: unknown[] = [];
  const view = { cached: () => snapshot, load: async () => ({ ok: true, snapshot }),
    review: async () => ({ ok: true, snapshot, verdicts: [{ id: item.id, verdict: 'delete', reason: 'AI advice' }] }),
    cleanup: async (input: unknown) => {
      calls.push(input);
      return { ok: true, snapshot: { ...snapshot, items: [] }, skipped: [], cleaned: [item.id], freedBytes: 32 };
    } };
  const render = () => h.render(h.exports.WorktreeStoragePanel, { t, view, runs: [a] });
  const click = (text: string) => {
    const button = render().controls.find(c => c.text === text && !c.props.disabled);
    assert.ok(button, text);
    button.props.onClick();
  };
  render(); await tick();
  click(t('mmDelete'));
  click(t('wtSmartClean'));
  await tick();
  assert.match(render().html, /AI advice/);
  assert.deepEqual(calls, []);
  click(t('wtCleanSafe'));
  assert.ok(render().html.includes(t('wtReleaseConfirm', { count: 1 })));
  assert.deepEqual(calls, []);
  const confirmation = render().controls.filter(c => c.text === t('wtReleaseSelected')).at(-1)!;
  confirmation.props.onClick();
  await tick();
  assert.deepEqual(asPlain(calls), [{ mode: 'release', selections: [{ id: a.runId, token: release }] }]);
});

test('unclaimed branches require the full typed ref and no arbitrary repository reaches the route', async ctx => {
  const h = await harness(ctx);
  const item = { id: '1'.repeat(64), token: '2'.repeat(64), head: commit, repoRoot: '/repo',
    needsClaim: true, branch: 'team-router/lar-abcdef123456', state: 'unclaimed', target: 'main' };
  const calls: unknown[] = [];
  const snapshot = { items: [], branches: [item], totalBytes: 0, safeCleanBytes: 0, totalCount: 0, liveCount: 0 };
  const view = { cached: () => snapshot, load: async () => ({ ok: true, snapshot }),
    cleanup: async (input: unknown) => { calls.push(input); return { ok: false, error: 'stale' }; } };
  const render = () => h.render(h.exports.WorktreeStoragePanel, { t, view, runs: [] });
  const button = (text: string) => render().controls.find(c => c.text === text)!.props;
  render(); await tick();
  button(t('branchTab')).onClick();
  button(t('branchClaim')).onClick();
  const field = () => render().controls.find(c => c.tag === 'input' && c.props.autoComplete === 'off')!.props;
  field().onChange({ currentTarget: { value: item.branch } });
  assert.equal(button(t('branchRemove')).disabled, true);
  const confirmRef = 'refs/heads/' + item.branch;
  field().onChange({ currentTarget: { value: confirmRef } });
  assert.equal(button(t('branchRemove')).disabled, false);
  button(t('branchRemove')).onClick();
  await tick();
  assert.deepEqual(asPlain(calls), [{ mode: 'branch', id: item.id, token: item.token, confirmRef }]);
});
