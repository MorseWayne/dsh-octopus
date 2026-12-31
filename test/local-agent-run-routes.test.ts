import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Context } from '@deepseek-ai/cordis';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';
import type { LocalAgentFetchRoute } from '../src/adapter/dsh/local-agent-fetch.ts';
import { LocalAgentTools } from '../src/adapter/dsh/local-agent-tools.ts';
import { LocalAgentRunTracker } from '../src/adapter/dsh/local-agent-tracker.ts';
import {
  installLocalAgentRunRoutes,
  localAgentHandoffRoute,
  localAgentQueueRoute,
  localAgentResumeRoute,
  localAgentStreamRoute,
  workbenchRoute, type LocalAgentRouteActions,
} from '../src/adapter/dsh/local-agent-run-routes.ts';

const baseRoutes = [
  ['runs', 'GET', 'buffered'],
  ['runs/stream', 'GET', 'buffered'],
  ['runs/cancel', 'POST', 'buffered'],
  ['runs/image', 'GET', 'buffered', 'required'],
];
const fullRoutes = [
  ...baseRoutes,
  ['sessions', 'POST', 'buffered', 'required'],
  ['runs/start', 'POST', 'streaming', 'required'],
  ['routing/preview', 'POST', 'streaming', 'required'],
  ['runs/resume', 'POST', 'streaming', 'required'],
  ['runs/queue', 'POST', 'streaming', 'required'],
  ['runs/handoff', 'POST', 'buffered', 'required'],
  ['runs/diff', 'GET', 'buffered'],
  ['worktrees/manual-merge', 'POST', 'buffered', 'required'],
  ['runs/delivery', 'POST', 'buffered', 'required'],
  ['runs/discard', 'POST', 'buffered', 'required'],
  ['runs/delete', 'POST', 'buffered', 'required'],
  ['worktrees', 'GET', 'buffered', 'required'],
  ['worktrees/smart-cleanup', 'POST', 'buffered', 'required'],
  ['worktrees/reconcile', 'POST', 'buffered', 'required'],
  ['worktrees/cleanup', 'POST', 'buffered', 'required'],
];

for (const expected of [baseRoutes, fullRoutes]) {
  test('registers ' + expected.length + ' exact routes and flushes before ordered disposal', async t => {
    const ctx = new Context();
    t.after(() => ctx.fiber.dispose());
    const routes: Array<LocalAgentFetchRoute & { auth?: string }> = [];
    const teardown: string[] = [];
    ctx.provide('connection', { fetch: { register(route: typeof routes[number]) {
      routes.push(route);
      return () => teardown.push(route.path);
    } } });
    const tracker = new LocalAgentRunTracker();
    t.mock.method(tracker, 'flushToDisk', () => { teardown.push('flush'); });
    const actions = expected === baseRoutes ? undefined
      : new LocalAgentTools(ctx, { config: createDefaultRoutingConfig, root: () => true }, { tracker }).routeActions();
    const plugin = ctx.use({ apply(scope: Context) { installLocalAgentRunRoutes(scope, tracker, actions); } });
    await plugin;
    assert.deepEqual(routes.map(r => [r.path, r.methods.join(','), r.requestBody, r.auth]),
      expected.map(([path, method, body, auth]) => ['/api/octopus/' + path, method, body, auth]));
    assert.deepEqual(teardown, []);
    await plugin.dispose();
    assert.deepEqual(teardown, ['flush', ...routes.map(r => r.path)]);
  });
}

test('run stream sends an initial snapshot and scoped updates, then closes on abort', async () => {
  const tracker = new LocalAgentRunTracker();
  const input = { background: true, category: 'deep', readOnly: true, description: 'stream' };
  const runId = tracker.start(input);
  const stop = new AbortController();
  const response = await localAgentStreamRoute(tracker).fetch(new Request(
    'http://fixture/api/octopus/runs/stream?runId=' + runId, { signal: stop.signal }));
  assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  const reader = response.body!.getReader();
  const read = async () => new TextDecoder().decode((await reader.read()).value);
  const event = (name: string) => 'event: ' + name + '\ndata: ' + JSON.stringify({ run: tracker.get(runId) }) + '\n\n';
  try {
    assert.equal(await read(), event('snapshot'));
    tracker.start({ ...input, sessionId: 'another' });
    tracker.setPhase(runId, 'running', 'progress');
    assert.equal(await read(), event('update'));
  } finally { stop.abort(); }
  assert.equal((await reader.read()).done, true);
});

test('resume, queue and handoff normalize text while preserving distinct payloads and error precedence', async () => {
  const calls: unknown[] = [];
  const resume = localAgentResumeRoute({ resume: async (id, prompt, options) => {
    calls.push([id, prompt, options]);
    return { ok: true, runId: id, turn: 2 };
  } });
  const queue = localAgentQueueRoute({ queue: async (id, request) => {
    calls.push([id, request]);
    return { ok: true, runId: id };
  } });
  const handoff = localAgentHandoffRoute({ handoff: async (id, request) => {
    calls.push([id, request]);
    return { ok: true, runId: 'next', turn: 1 };
  } });
  const post = (route: LocalAgentFetchRoute, body: object) => route.fetch(new Request('http://fixture' + route.path,
    { method: 'POST', body: JSON.stringify(body) }));
  const input = { runId: ' id ', prompt: ' question ', model: ' m ', effort: ' high ' };
  const options = { model: 'm', effort: 'high' };
  const errors: Array<[LocalAgentFetchRoute, object, string]> = [
    [resume, { runId: '', images: null }, 'missing_run_id'],
    [resume, { prompt: '', images: null, approvalPolicy: 1 }, 'invalid_image_count'],
    [resume, { prompt: '', approvalPolicy: 1 }, 'empty_prompt'],
    [resume, { approvalPolicy: 'review', approval_policy: 'auto', accountId: 1 }, 'invalid_approval_policy'],
    [resume, { accountId: 'a', account_id: 'b', cwd: 'new' }, 'conflicting_account_ids'],
    [queue, { action: 'invalid', account_id: 'a' }, 'immutable_run_binding'],
    [queue, { action: 'invalid', images: null }, 'invalid_action'],
    [handoff, { cwd: 'new' }, 'invalid_target_agent'],
    [handoff, { targetAgent: 'agy', cwd: 'new', shareWorktree: 1 }, 'unsupported_handoff_constraints'],
    [handoff, { targetAgent: 'codex', approvalPolicy: 'review', accountId: 1 }, 'invalid_approval_policy'],
  ];
  for (const [route, patch, error] of errors) {
    const response = await post(route, { ...input, ...patch });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { ok: false, error });
  }
  assert.deepEqual(calls, []);
  assert.equal((await post(resume, { ...input, account_id: 'a', approval_policy: 'review' })).status, 200);
  assert.equal((await post(resume, { ...input, model: 1, effort: ' ' })).status, 200);
  assert.equal((await post(queue, { ...input, action: 'steer', itemId: ' q ' })).status, 200);
  assert.equal((await post(handoff, { ...input, targetAgent: 'agy', approvalPolicy: 'file-only' })).status, 200);
  assert.deepEqual(calls, [
    ['id', 'question', { ...options, accountId: 'a', approvalPolicy: 'review' }],
    ['id', 'question', undefined],
    ['id', { ...options, action: 'steer', itemId: 'q', prompt: 'question' }],
    ['id', { ...options, targetAgent: 'agy', approvalPolicy: 'file-only', prompt: 'question', shareWorktree: false }],
  ]);
});

test('Workbench forwards supported policy aliases and refuses dropped inputs before any action', async () => {
  type RecordedRouteCall =
    | Parameters<NonNullable<LocalAgentRouteActions['start']>>[0]
    | Parameters<NonNullable<LocalAgentRouteActions['resume']>>[2]
    | Parameters<NonNullable<LocalAgentRouteActions['queue']>>[1]
    | Parameters<NonNullable<LocalAgentRouteActions['handoff']>>[1];
  const calls: RecordedRouteCall[] = [];
  const result = { ok: true as const, runId: 'id', turn: 1 };
  const actions: LocalAgentRouteActions = {
    async start(data) { calls.push(data); return result; },
    async resume(_id, _prompt, data) { calls.push(data); return result; },
    async queue(_id, data) { calls.push(data); return result; },
    async handoff(_id, data) { calls.push(data); return result; },
  };
  const routes = {
    start: workbenchRoute('start', actions), resume: localAgentResumeRoute(actions),
    queue: localAgentQueueRoute(actions), handoff: localAgentHandoffRoute(actions),
  };
  const defaults = { start: { agent: 'agy' }, resume: { runId: 'id' },
    queue: { runId: 'id', action: 'enqueue' }, handoff: { runId: 'id', targetAgent: 'agy' } };
  const post = (kind: keyof typeof routes, data: object) => routes[kind].fetch(new Request('http://fixture/', {
    method: 'POST', body: JSON.stringify({ ...defaults[kind], prompt: 'go', ...data }),
  }));
  const images = [{ mimeType: 'image/png', dataBase64: 'YWJj' }];
  const policy = { requireTaskReport: false, accountId: 'test', approvalPolicy: 'review' };
  const aliases = { require_task_report: false, account_id: 'test', approval_policy: 'review' };
  for (const kind of ['start', 'resume', 'handoff'] as const) {
    assert.equal((await post(kind, aliases)).status, 200);
    assert.equal((await post(kind, { ...aliases, ...policy, requireTaskReport: true })).status, 400);
    assert.equal((await post(kind, { ...aliases, accountId: 'other' })).status, 400);
    assert.equal((await post(kind, { ...aliases, approvalPolicy: 'auto' })).status, 400);
    assert.equal((await post(kind, { require_task_report: 'true' })).status, 400);
    assert.equal((await post(kind, { account_id: null })).status, 400);
  }
  assert.deepEqual(calls.splice(0), [
    { ...policy, prompt: 'go', agent: 'agy' }, policy, { ...policy, targetAgent: 'agy', prompt: 'go', shareWorktree: false },
  ]);
  for (const kind of ['start', 'resume', 'queue', 'handoff'] as const) {
    for (const key of ['imagePaths', 'image_paths', 'readPaths', 'read_paths', 'additionalReadRoots', 'additional_read_roots',
      'threadId', 'thread_id', 'resume_run_id', 'write_mode', 'session_id', 'requires_image_attachment']) {
      assert.equal((await post(kind, { [key]: ['path'] })).status, 400, kind + '/' + key);
    }
  }
  for (const key of [...Object.keys(policy), ...Object.keys(aliases)])
    assert.equal((await post('queue', { [key]: false })).status, 400, key);
  for (const action of ['clear', 'remove', 'resume-queue'])
    assert.equal((await post('queue', { action, images })).status, 400);
  assert.equal((await post('handoff', { images })).status, 400);
  assert.equal(calls.length, 0);
  for (const kind of ['start', 'resume', 'queue'] as const) {
    assert.equal((await post(kind, { images, ...(kind !== 'queue' && { require_task_report: true }) })).status, 200);
    const last = calls.at(-1);
    assert.ok(last && 'images' in last);
    assert.deepEqual(last.images, images);
    if (kind !== 'queue') {
      assert.ok('requireTaskReport' in last);
      assert.equal(last.requireTaskReport, true);
    }
  }
});

test('compact and legacy subscribers do not share incompatible list frames', async t => {
  const tracker = new LocalAgentRunTracker();
  const id = tracker.start({ sessionId: 's', background: true, category: 'scout', readOnly: true, description: 'stream' });
  tracker.appendEvent(id, 'tool', 'read', 'event detail');
  async function subscribe(compact: boolean) {
    const route = localAgentStreamRoute(tracker);
    const url = 'http://fixture' + route.path + '?sessionId=s&delta=1' + (compact ? '&omitEvents=1' : '');
    const reader = (await route.fetch(new Request(url))).body!.getReader();
    t.after(() => reader.cancel());
    return async () => {
      const frame = new TextDecoder().decode((await reader.read()).value);
      const body = JSON.parse(frame.split('data: ')[1]!);
      const run = body.run ?? body.runs[0];
      assert.equal(run.runId, id);
      assert.equal(run.events.some(e => e.detail === 'event detail'), !compact);
      if (compact) assert.deepEqual(run.events, []);
      return run.phase;
    };
  }
  const readers = await Promise.all([subscribe(true), subscribe(false)]);
  for (const read of readers) await read();
  tracker.setPhase(id, 'running', 'progress');
  for (const read of readers) assert.equal(await read(), 'running');
  assert.ok(tracker.get(id)!.events.length);
});
