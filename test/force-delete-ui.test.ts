import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { sessionSummary, type SessionSummary } from '../src/core/agent-sessions.ts';
import type { ForceDeleteItem } from '../src/ui/agent-sessions-force-contract.ts';
import { makeRun } from './fixtures/opencode-ui.ts';
import { loadStatefulUiBundle } from './fixtures/stateful-ui.ts';
import { makeT } from './native-ui-helpers.ts';

type ForceRequest = {
  action: string;
  mode?: 'keep' | 'discard';
  targets?: Array<{ runId: string; turn: number; token?: string }>;
  [key: string]: unknown;
};

const { worktree: baseWorktree, ...plain } = makeRun();
const base: SessionSummary = {
  ...sessionSummary(plain),
  activeWorktree: false,
  archived: false,
  pending: false,
  agent: 'codex',
  model: 'gpt-5',
  owner: 'main',
  project: '/repo',
  turns: 2,
};
const id = (n: number) => 'lar-' + String(n).padStart(12, '0');
const tick = () => new Promise<void>(resolve => setImmediate(resolve));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function createHarness(
  ctx: TestContext,
  options: {
    locale?: 'en' | 'zh';
    initial: SessionSummary[];
    onForceRequest?: (input: ForceRequest, rawBody: string, sessions: SessionSummary[], setSessions: (next: SessionSummary[]) => void) => Promise<Response> | Response;
  },
) {
  let sessions = [...options.initial];
  const posts: Array<{ body: ForceRequest; rawBytes: number }> = [];
  let refreshes = 0;
  let loads = 0;
  const t = makeT(options.locale ?? 'en');
  const h = await loadStatefulUiBundle(`
    export { AgentSessions, WorkbenchDeleteDialog } from './src/ui/AgentSessions.tsx';
    export { bindOctopusLayout, workbenchNavigation, openWorkbench } from './src/ui/octopus-navigation.ts';
  `, {
    document: { baseURI: 'https://example.test/dsh/', addEventListener() {}, removeEventListener() {} },
    window: { location: new URL('https://example.test/dsh/') },
    fetch: async (url: string, init: RequestInit) => {
      assert.equal(new URL(url).pathname, '/dsh/api/octopus/sessions');
      const raw = String(init.body ?? '');
      const input: ForceRequest = JSON.parse(raw);
      posts.push({ body: input, rawBytes: new TextEncoder().encode(raw).length });
      if ((input.action === 'previewForceDelete' || input.action === 'confirmForceDelete') && options.onForceRequest) {
        return options.onForceRequest(input, raw, sessions, next => { sessions = next; });
      }
      return Response.json({ sessions });
    },
  });
  const unbind = h.exports.bindOctopusLayout({ selectPanel() {} });
  ctx.after(() => { h.resetHooks(); unbind(); });

  const storageView = {
    cached: () => ({ items: [] }),
    sizes: async () => { loads++; return { items: [] }; },
  };
  const props = {
    t,
    runs: [],
    refresh: () => { refreshes++; },
    sessionsById: { main: { title: 'Main plan' } },
    storageView,
  };
  const render = () => h.render(h.exports.AgentSessions, props);
  const findControl = (label: string, tag = 'button') =>
    render().controls.find(c => c.tag === tag && (c.props['aria-label'] === label || c.text === label));
  const control = (label: string, tag = 'button') => {
    const found = findControl(label, tag);
    assert.ok(found, `Missing ${tag} "${label}"`);
    return found.props;
  };
  const click = (label: string) => {
    const button = control(label);
    assert.ok(!button.disabled, `Disabled button "${label}"`);
    button.onClick();
    render();
  };
  const check = (label: string, checked = true) =>
    control(label, 'input').onChange({ currentTarget: { checked } });

  render();
  await tick();

  return {
    t, h, render, findControl, control, click, check, posts,
    refreshes: () => refreshes,
    loads: () => loads,
    setSessions: (next: SessionSummary[]) => { sessions = next; },
    navigation: h.exports.workbenchNavigation,
    open: h.exports.openWorkbench,
  };
}

test('single active-worktree session defaults to keep (path/branch only), supports explicit discard with red button', async ctx => {
  const active: SessionSummary = {
    ...base,
    runId: id(1),
    title: 'Isolated feature',
    activeWorktree: true,
    worktreeStatus: 'active',
    branch: 'octopus/feat-1',
    worktreePath: '/tmp/wt/feat-1',
  };
  const h = await createHarness(ctx, {
    locale: 'zh',
    initial: [active],
    onForceRequest: (input, _raw, sessions, setSessions) => {
      if (input.action === 'previewForceDelete') {
        // Backend keep only returns path/branch (no changedFiles/unmergedCommits).
        const items: ForceDeleteItem[] = input.mode === 'keep'
          ? [{ runId: id(1), turn: 2, token: 'tok-keep-1', branch: 'octopus/feat-1', path: '/tmp/wt/feat-1' }]
          : [{ runId: id(1), turn: 2, token: 'tok-discard-1', branch: 'octopus/feat-1', path: '/tmp/wt/feat-1', changedFiles: 4, unmergedCommits: 2 }];
        return Response.json({ sessions, forceItems: items });
      }
      setSessions([]);
      return Response.json({
        sessions: [],
        forceItems: [{ runId: id(1), turn: 2, recordDeleted: true, worktreeDeleted: true, branchDeleted: true, branch: 'octopus/feat-1' }],
      });
    },
  });

  h.open('sessions', id(1));
  h.click(h.t('sessionDeleteRow', { name: 'Isolated feature' }));

  const normalHtml = h.render().html;
  assert.doesNotMatch(normalHtml, /将删除 0 个|预计释放 0 B|保留工作树和分支，之后可在 Git 中管理/);
  assert.equal(h.findControl('删除'), undefined);
  assert.ok(h.findControl('强制删除…'));

  h.click('强制删除…');
  await tick();
  assert.deepEqual(h.posts.at(-1)!.body, {
    action: 'previewForceDelete',
    mode: 'keep',
    targets: [{ runId: id(1), turn: 2 }],
  });
  assert.equal('nativeCleanup' in h.posts.at(-1)!.body, false);
  // No duplicate Re-check button in normal preview footer.
  assert.equal(h.findControl('重新预检'), undefined);

  const keepHtml = h.render().html;
  assert.match(keepHtml, /不可在 Octopus 中续跑或验收/);
  assert.match(keepHtml, /仍占磁盘空间/);
  assert.match(keepHtml, /自行在 Git 中管理/);
  const keepConfirm = h.control('确认仅删本地记录');
  assert.equal(keepConfirm.disabled, false);
  assert.doesNotMatch(keepConfirm.className, /\boct-danger\b/);

  // Switch to discard.
  h.control(h.t('sessionForceDiscardTitle'), 'input').onChange({ currentTarget: { checked: true } });
  await tick();
  assert.deepEqual(h.posts.at(-1)!.body, {
    action: 'previewForceDelete',
    mode: 'discard',
    targets: [{ runId: id(1), turn: 2 }],
  });
  const discardHtml = h.render().html;
  assert.match(discardHtml, /\/tmp\/wt\/feat-1/);
  assert.match(discardHtml, /octopus\/feat-1/);
  assert.match(discardHtml, /4 个改动文件/);
  assert.match(discardHtml, /2 个未合并提交/);
  assert.match(discardHtml, /代码将永久丢失/);
  const discardConfirm = h.control('确认删除记录和代码');
  assert.match(discardConfirm.className, /\boct-danger\b/);
  assert.equal(discardConfirm.disabled, false);

  h.click('确认删除记录和代码');
  await tick();
  assert.deepEqual(h.posts.at(-1)!.body, {
    action: 'confirmForceDelete',
    mode: 'discard',
    targets: [{ runId: id(1), turn: 2, token: 'tok-discard-1' }],
  });
  const resultHtml = h.render().html;
  assert.match(resultHtml, /强制删除结果/);
  assert.match(resultHtml, /记录已删/);
  assert.match(resultHtml, /工作树已删/);
  assert.match(resultHtml, /分支已删/);
  assert.equal(h.navigation.snapshot().selectedRunId, undefined);
  assert.equal(h.refreshes(), 1);
  assert.equal(h.loads(), 2);

  h.click('关闭');
  assert.doesNotMatch(h.render().html, /role="dialog"/);
});

test('discard rejects incomplete preflight missing path, branch, changedFiles, or unmergedCommits', async ctx => {
  const rows: SessionSummary[] = [
    { ...base, runId: id(1), title: 'No path', activeWorktree: true, worktreeStatus: 'active' },
    { ...base, runId: id(2), title: 'No branch', activeWorktree: true, worktreeStatus: 'active' },
    { ...base, runId: id(3), title: 'No changedFiles', activeWorktree: true, worktreeStatus: 'active' },
    { ...base, runId: id(4), title: 'No unmergedCommits', activeWorktree: true, worktreeStatus: 'active' },
  ];
  const h = await createHarness(ctx, {
    locale: 'zh',
    initial: rows,
    onForceRequest: (input, _raw, sessions) => {
      if (input.mode === 'keep') {
        return Response.json({
          sessions,
          forceItems: rows.map(r => ({ runId: r.runId, turn: 2, token: 'keep-' + r.runId, path: '/wt/' + r.runId, branch: 'b/' + r.runId })),
        });
      }
      return Response.json({
        sessions,
        forceItems: [
          { runId: id(1), turn: 2, token: 'tok-1', branch: 'b/1', changedFiles: 0, unmergedCommits: 0 },
          { runId: id(2), turn: 2, token: 'tok-2', path: '/wt/2', changedFiles: 0, unmergedCommits: 0 },
          { runId: id(3), turn: 2, token: 'tok-3', path: '/wt/3', branch: 'b/3', unmergedCommits: 0 },
          { runId: id(4), turn: 2, token: 'tok-4', path: '/wt/4', branch: 'b/4', changedFiles: 0 },
        ],
      });
    },
  });

  h.check('全选');
  h.click('删除所选');
  h.click('强制删除…');
  await tick();
  // Keep mode is confirmable with path/branch only.
  assert.equal(h.control('确认仅删本地记录').disabled, false);

  // Switch to discard -> all 4 lack required discard metadata, so confirm MUST be disabled!
  h.control(h.t('sessionForceDiscardTitle'), 'input').onChange({ currentTarget: { checked: true } });
  await tick();
  assert.equal(h.control('确认删除记录和代码').disabled, true);
  assert.match(h.render().html, /预检缺少目录、分支或改动统计/);
});

test('immutable original runId+turn: rejects mismatched server tokens, never substitutes latest turns, and preserves manual unchecks', async ctx => {
  const rows: SessionSummary[] = [
    { ...base, runId: id(1), title: 'Item A', activeWorktree: true, worktreeStatus: 'active', turns: 2 },
    { ...base, runId: id(2), title: 'Item B', activeWorktree: true, worktreeStatus: 'active', turns: 2 },
    { ...base, runId: id(3), title: 'Mismatched turn', activeWorktree: true, worktreeStatus: 'active', turns: 2 },
  ];
  const h = await createHarness(ctx, {
    locale: 'en',
    initial: rows,
    onForceRequest: (input, _raw, sessions) => Response.json({
      sessions,
      forceItems: [
        { runId: id(1), turn: 2, token: input.mode + '-1', path: '/wt/1', branch: 'b/1', changedFiles: 1, unmergedCommits: 0 },
        { runId: id(2), turn: 2, token: input.mode + '-2', path: '/wt/2', branch: 'b/2', changedFiles: 0, unmergedCommits: 1 },
        // Server returns turn 3 instead of requested turn 2 -> MUST be rejected!
        { runId: id(3), turn: 3, token: 'BAD-TURN-TOKEN', path: '/wt/3', branch: 'b/3', changedFiles: 0, unmergedCommits: 0 },
      ],
    }),
  });

  h.check('Select all');
  h.click('Delete selected');
  h.click('Force delete…');
  await tick();

  // Mismatched turn item was rejected and has no checkbox.
  assert.equal(h.findControl(h.t('sessionForceSelectItem', { name: 'Mismatched turn' }), 'input'), undefined);
  assert.match(h.render().html, /Preview expired or session changed/);

  // Manually uncheck Item A in keep mode.
  h.check(h.t('sessionForceSelectItem', { name: 'Item A' }), false);
  assert.equal(h.control(h.t('sessionForceSelectItem', { name: 'Item A' }), 'input').checked, false);

  // Switch to discard mode -> Item A MUST remain unchecked!
  h.control(h.t('sessionForceDiscardTitle'), 'input').onChange({ currentTarget: { checked: true } });
  await tick();
  assert.equal(h.control(h.t('sessionForceSelectItem', { name: 'Item A' }), 'input').checked, false);
  assert.equal(h.control(h.t('sessionForceSelectItem', { name: 'Item B' }), 'input').checked, true);

  // Background refresh mutates Item B turn from 2 -> 3.
  h.setSessions(rows.map(r => r.runId === id(2) ? { ...r, turns: 3 } : r));
  h.click('Refresh');
  await tick();

  // Banner prompts user to close and re-select; confirm is disabled.
  assert.match(h.render().html, /Close this dialog and re-select from the refreshed list/);
  assert.equal(h.control('Confirm delete record and code').disabled, true);

  // Switching back to keep STILL sends immutable turn: 2 (NEVER latest turn: 3) and preserves Item A unchecked.
  h.control(h.t('sessionForceKeepTitle'), 'input').onChange({ currentTarget: { checked: true } });
  await tick();
  assert.deepEqual(h.posts.at(-1)!.body.targets, [
    { runId: id(1), turn: 2 },
    { runId: id(2), turn: 2 },
    { runId: id(3), turn: 2 },
  ]);
  assert.equal(h.control(h.t('sessionForceSelectItem', { name: 'Item A' }), 'input').checked, false);
});

test('partial 3-state (true/false/undefined) shows uncertain state with quarantine+Git warning and never claims kept', async ctx => {
  const rows: SessionSummary[] = [
    { ...base, runId: id(1), title: 'Plain record' },
    { ...base, runId: id(2), title: 'Merged residual', worktreeStatus: 'merged', branch: 'octopus/merged' },
    { ...base, runId: id(3), title: 'Unchecked active', activeWorktree: true, worktreeStatus: 'active', branch: 'octopus/a3' },
    { ...base, runId: id(4), title: 'Partial uncertain', activeWorktree: true, worktreeStatus: 'active', branch: 'octopus/a4' },
    { ...base, runId: id(5), title: 'Missing from result', activeWorktree: true, worktreeStatus: 'active', branch: 'octopus/a5' },
  ];
  const h = await createHarness(ctx, {
    locale: 'zh',
    initial: rows,
    onForceRequest: (input, _raw, sessions) => {
      if (input.action === 'previewForceDelete') {
        return Response.json({
          sessions,
          forceItems: [
            { runId: id(1), turn: 2, reason: 'unsupported' },
            { runId: id(2), turn: 2, reason: 'unsupported', branch: 'octopus/merged' },
            { runId: id(3), turn: 2, token: 'tok-3', path: '/wt/3', branch: 'octopus/a3', changedFiles: 0, unmergedCommits: 0 },
            { runId: id(4), turn: 2, token: 'tok-4', path: '/wt/4', branch: 'octopus/a4', changedFiles: 2, unmergedCommits: 1 },
            { runId: id(5), turn: 2, token: 'tok-5', path: '/wt/5', branch: 'octopus/a5', changedFiles: 1, unmergedCommits: 0 },
          ],
        });
      }
      return Response.json({
        sessions,
        forceItems: [
          // recordDeleted=false, worktreeDeleted=true, branchDeleted=undefined (uncertain!)
          { runId: id(4), turn: 2, recordDeleted: false, worktreeDeleted: true, reason: 'partial', branch: 'octopus/a4' },
          // id(5) intentionally omitted from server response -> MUST show unknown outcome, NEVER "已保留"!
        ],
      });
    },
  });

  h.check('全选');
  h.click('删除所选');
  h.click('强制删除…');
  await tick();
  h.control(h.t('sessionForceDiscardTitle'), 'input').onChange({ currentTarget: { checked: true } });
  await tick();

  // Uncheck id(3).
  h.check(h.t('sessionForceSelectItem', { name: 'Unchecked active' }), false);
  h.click('确认删除记录和代码');
  await tick();

  const html = h.render().html;
  // Partial 3-state: false -> 未删, true -> 已删, undefined -> 不确定 + 检查隔离区与 Git.
  assert.match(html, /记录未删/);
  assert.match(html, /工作树已删/);
  assert.match(html, /分支状态不确定/);
  assert.match(html, /检查隔离区目录和 Git/);
  // Missing item id(5) -> unknown outcome, NOT "已保留".
  assert.match(html, /请求异常或返回缺项，执行结果未知/);
  assert.doesNotMatch(html, /记录保留|分支保留|工作树保留/);
  // Preflight skips and unselected items preserved; result screen has ONLY Close (no retry).
  assert.match(html, /预检已跳过/);
  assert.match(html, /未勾选 · 未执行/);
  assert.equal(h.findControl('重新预检剩余项'), undefined);
  assert.ok(h.findControl('关闭'));
  // Zero silent retries.
  assert.equal(h.posts.filter(p => p.body.action === 'confirmForceDelete').length, 1);
});

test('chunk request failure distinguishes unknown (failed in-flight chunk) from unsent (later chunks) without silent retry', async ctx => {
  const many: SessionSummary[] = Array.from({ length: 260 }, (_, idx) => ({
    ...base,
    runId: id(idx + 1),
    title: 'WT ' + (idx + 1),
    activeWorktree: true,
    worktreeStatus: 'active',
  }));
  const longToken = 't'.repeat(480);
  let confirmCall = 0;
  const h = await createHarness(ctx, {
    locale: 'en',
    initial: many,
    onForceRequest: (input, _raw, sessions, setSessions) => {
      if (input.action === 'previewForceDelete') {
        return Response.json({
          sessions,
          forceItems: input.targets!.map(t => ({ runId: t.runId, turn: t.turn, token: longToken + '-' + t.runId, path: '/wt/' + t.runId, branch: 'b/' + t.runId })),
        });
      }
      confirmCall++;
      if (confirmCall === 1) {
        const deleted = new Set(input.targets!.map(t => t.runId));
        const next = sessions.filter(s => !deleted.has(s.runId));
        setSessions(next);
        return Response.json({
          sessions: next,
          forceItems: input.targets!.map(t => ({ runId: t.runId, turn: t.turn, recordDeleted: true, worktreeDeleted: false, branchDeleted: false })),
        });
      }
      return Response.json({ error: 'unavailable' }, { status: 500 });
    },
  });

  h.click('Collapse all');
  h.check('Select all');
  h.click('Delete selected');
  h.click('Force delete…');
  await tick();

  const previewPosts = h.posts.filter(p => p.body.action === 'previewForceDelete');
  assert.deepEqual(previewPosts.map(p => p.body.targets!.length), [250, 10]);
  for (const post of previewPosts) assert.ok(post.rawBytes < 64 * 1024);

  // With 320-byte tokens + 260 items, confirm splits into >=3 chunks under 56 KiB;
  // chunk 1 succeeds, chunk 2 fails (unknown), chunk 3 is never sent (unsent).
  h.click('Confirm delete record only');
  await tick();

  const confirmPosts = h.posts.filter(p => p.body.action === 'confirmForceDelete');
  assert.equal(confirmPosts.length, 2); // Stopped after chunk 2 failed; chunk 3 never sent!
  for (const post of confirmPosts) {
    assert.ok(post.body.targets!.length <= 250);
    assert.ok(post.rawBytes < 64 * 1024);
  }
  const html = h.render().html;
  assert.match(html, /Deleted · \d+/);
  assert.match(html, /Uncertain · \d+/);
  assert.match(html, /Not sent · \d+/);
  assert.match(html, /Request failed or result missing — outcome unknown/);
  assert.match(html, /Not sent — stopped after an earlier batch failed/);
});

test('switching modes ignores late preview responses from the previous mode', async ctx => {
  const active: SessionSummary = {
    ...base,
    runId: id(1),
    title: 'Race item',
    activeWorktree: true,
    worktreeStatus: 'active',
    branch: 'octopus/race',
  };
  const keepDeferred = deferred<Response>();
  const discardDeferred = deferred<Response>();

  const h = await createHarness(ctx, {
    locale: 'en',
    initial: [active],
    onForceRequest: (input, _raw, _sessions, setSessions) => {
      if (input.action === 'previewForceDelete') {
        return input.mode === 'keep' ? keepDeferred.promise : discardDeferred.promise;
      }
      setSessions([]);
      return Response.json({
        sessions: [],
        forceItems: [{ runId: id(1), turn: 2, recordDeleted: true, worktreeDeleted: true, branchDeleted: true }],
      });
    },
  });

  h.click('Delete Race item');
  h.click('Force delete…');
  h.control(h.t('sessionForceDiscardTitle'), 'input').onChange({ currentTarget: { checked: true } });

  keepDeferred.resolve(Response.json({
    sessions: [active],
    forceItems: [{ runId: id(1), turn: 2, token: 'STALE-KEEP-TOKEN', path: '/wt/race', branch: 'octopus/race' }],
  }));
  await tick();
  assert.equal(h.control('Confirm delete record and code').disabled, true);

  discardDeferred.resolve(Response.json({
    sessions: [active],
    forceItems: [{ runId: id(1), turn: 2, token: 'FRESH-DISCARD-TOKEN', path: '/wt/race', branch: 'octopus/race', changedFiles: 1, unmergedCommits: 1 }],
  }));
  await tick();
  assert.equal(h.control('Confirm delete record and code').disabled, false);

  h.click('Confirm delete record and code');
  await tick();
  assert.deepEqual(h.posts.at(-1)!.body, {
    action: 'confirmForceDelete',
    mode: 'discard',
    targets: [{ runId: id(1), turn: 2, token: 'FRESH-DISCARD-TOKEN' }],
  });
});

test('double-clicking confirm submits only once and blocks closing while submitting', async ctx => {
  const active: SessionSummary = {
    ...base,
    runId: id(1),
    title: 'Once only',
    activeWorktree: true,
    worktreeStatus: 'active',
  };
  const confirmDeferred = deferred<Response>();
  const h = await createHarness(ctx, {
    locale: 'en',
    initial: [active],
    onForceRequest: (input, _raw, sessions) => {
      if (input.action === 'previewForceDelete') {
        return Response.json({ sessions, forceItems: [{ runId: id(1), turn: 2, token: 'tok-once', path: '/wt/1', branch: 'b/1' }] });
      }
      return confirmDeferred.promise;
    },
  });

  h.click('Delete Once only');
  h.click('Force delete…');
  await tick();

  const confirmBtn = h.control('Confirm delete record only');
  confirmBtn.onClick();
  confirmBtn.onClick();
  assert.equal(h.posts.filter(p => p.body.action === 'confirmForceDelete').length, 1);
  assert.equal(h.control('Cancel').disabled, true);
  assert.equal(h.control('Back').disabled, true);
  assert.equal(h.control('Close').disabled, true);

  confirmDeferred.resolve(Response.json({
    sessions: [],
    forceItems: [{ runId: id(1), turn: 2, recordDeleted: true, worktreeDeleted: false, branchDeleted: false }],
  }));
  await tick();
  assert.match(h.render().html, /Force delete results/);
});

test('machine reason codes map cleanly and unknown reason codes fall back safely', async ctx => {
  const codes = ['unsafe', 'unauthorized', 'shared', 'changed', 'branch_in_use', 'partial', 'stale', 'brand_new_future_code'];
  const rows: SessionSummary[] = [
    { ...base, runId: id(1), title: 'Anchor active', activeWorktree: true, worktreeStatus: 'active' },
    ...codes.map((_code, idx) => ({
      ...base,
      runId: id(idx + 2),
      title: 'Item #' + (idx + 2),
      activeWorktree: true,
      worktreeStatus: 'active' as const,
    })),
  ];
  const h = await createHarness(ctx, {
    locale: 'zh',
    initial: rows,
    onForceRequest: (_input, _raw, sessions) => Response.json({
      sessions,
      forceItems: [
        { runId: id(1), turn: 2, token: 'tok-anchor', path: '/wt/1', branch: 'b/1' },
        ...codes.map((reason, idx) => ({ runId: id(idx + 2), turn: 2, reason })),
      ],
    }),
  });

  h.check('全选');
  h.click('删除所选');
  h.click('强制删除…');
  await tick();

  const html = h.render().html;
  assert.match(html, /工作树路径或 Git 状态无法安全核实/);
  assert.match(html, /身份或写入权限不足/);
  assert.match(html, /工作树或分支被其他任务共享/);
  assert.match(html, /预检后文件或分支已发生变化/);
  assert.match(html, /分支已在其他位置检出/);
  assert.match(html, /工作树或分支仅部分清理成功/);
  assert.match(html, /预检已过期或会话已变化/);
  assert.match(html, /无法确认该子会话的安全状态，已安全跳过/);
  assert.doesNotMatch(html, /brand_new_future_code/);
});

test('WorkbenchDeleteDialog enables force delete for manual single-task selection but excludes group clear-completed', async ctx => {
  const activeRun = { ...makeRun(), runId: id(9), phase: 'completed' as const, turns: 2, worktree: { ...baseWorktree, status: 'active' as const } };
  const t = makeT('en');
  const h = await loadStatefulUiBundle(`
    export { WorkbenchDeleteDialog } from './src/ui/AgentSessions.tsx';
    export { bindOctopusLayout } from './src/ui/octopus-navigation.ts';
  `, {
    document: { baseURI: 'https://example.test/dsh/', addEventListener() {}, removeEventListener() {} },
    window: { location: new URL('https://example.test/dsh/') },
    fetch: async () => Response.json({ sessions: [sessionSummary(activeRun)] }),
  });
  const unbind = h.exports.bindOctopusLayout({ selectPanel() {} });
  ctx.after(() => { h.resetHooks(); unbind(); });

  const single = h.render(h.exports.WorkbenchDeleteDialog, {
    t, runs: [activeRun], targets: [activeRun], group: false, close() {}, refresh() {},
  });
  assert.ok(single.controls.find(c => c.tag === 'button' && c.text === 'Force delete…'));
  assert.equal(single.controls.find(c => c.tag === 'button' && c.text === 'Delete'), undefined);
  h.resetHooks();

  const settled = h.render(h.exports.WorkbenchDeleteDialog, {
    t, runs: [activeRun], targets: [activeRun], group: true, close() {}, refresh() {},
  });
  assert.equal(settled.controls.find(c => c.tag === 'button' && c.text === 'Force delete…'), undefined);
});

test('archived active-worktree sessions are excluded from force-delete entry', async ctx => {
  const archivedActive: SessionSummary = {
    ...base,
    runId: id(1),
    title: 'Archived tree',
    archived: true,
    activeWorktree: true,
    worktreeStatus: 'active',
  };
  const h = await createHarness(ctx, { locale: 'en', initial: [archivedActive] });
  h.click('Archived 1');
  h.click('Delete Archived tree');
  assert.equal(h.findControl('Delete'), undefined);
  assert.equal(h.findControl('Force delete…'), undefined);
});
