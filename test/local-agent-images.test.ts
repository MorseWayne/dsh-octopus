import { runDetailPath } from './run-store-fixture.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dataUrlForImage, validateLocalAgentImages, MAX_LOCAL_AGENT_IMAGE_BYTES } from '../src/core/local-agent-runs.ts';
import { codexUserInput } from '../src/adapter/dsh/local-agent-codex-rpc.ts';
import { agyPromptInput } from '../src/adapter/acp/protocol.ts';
import { LocalAgentRunTracker } from '../src/adapter/dsh/local-agent-tracker.ts';
import {
  localAgentResumeRoute,
  localAgentQueueRoute,
  workbenchRoute,
  localAgentImageRoute,
} from '../src/adapter/dsh/local-agent-run-routes.ts';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { localAgentImageUrl } from '../src/ui/local-agent-runs-client.ts';
import { parseCodexModelList } from '../src/core/local-agents.ts';
import { AcpSessionPool } from '../src/adapter/engines/agy/runtime/session-pool.ts';
import { LocalAgentTools, loadImagePathsAsAttachments } from '../src/adapter/dsh/local-agent-tools.ts';
import { createDefaultRoutingConfig } from '../src/core/routing-policy.ts';

test('image validation bounds and sanitizes untrusted attachments', () => {
  const image = { mimeType: 'image/png', dataBase64: 'YWJj', name: 'image.png', extra: 'ignored' };
  assert.deepEqual(validateLocalAgentImages([image]), [{ mimeType: 'image/png', dataBase64: 'YWJj', name: 'image.png' }]);
  assert.throws(() => validateLocalAgentImages(Array(6).fill(image)));
  assert.throws(() => validateLocalAgentImages([{ ...image, mimeType: 'image/svg+xml' }]));
  assert.throws(() => validateLocalAgentImages([{ ...image, dataBase64: 'not base64' }]));
  assert.throws(() => validateLocalAgentImages([{ ...image, dataBase64: 'AAAA'.repeat(Math.ceil(MAX_LOCAL_AGENT_IMAGE_BYTES / 3) + 1) }]));
});

test('large image validation accepts 10 MiB and rejects one byte more', () => {
  const make = (size: number) => ({ mimeType: 'image/png', dataBase64: Buffer.alloc(size).toString('base64') });
  assert.equal(validateLocalAgentImages([make(MAX_LOCAL_AGENT_IMAGE_BYTES)]).length, 1);
  assert.throws(() => validateLocalAgentImages([make(MAX_LOCAL_AGENT_IMAGE_BYTES + 1)]));
});

test('image URLs preserve the host mount and require the same origin', () => {
  for (const mount of ['/', '/dsh/']) {
    const url = localAgentImageUrl('lar-a', 'image', `https://host.test${mount}`, 'https://host.test');
    assert.equal(new URL(url!).pathname, `${mount}api/octopus/runs/image`);
    assert.equal(new URL(url!).searchParams.get('runId'), 'lar-a');
  }
  assert.deepEqual(localAgentImageUrl('r', 'i', 'https://evil.test/', 'https://host.test'), undefined);
});

test('Codex catalog preserves explicit text-only input capability', () => {
  const models = parseCodexModelList([{ id: 'text-only', inputModalities: ['text'] }, { id: 'vision', inputModalities: ['text', 'image'] }, { id: 'legacy' }]);
  assert.equal(models.find(model => model.id === 'text-only')?.imageInput, false);
  assert.equal(models.find(model => model.id === 'vision')?.imageInput, true);
  assert.equal(models.find(model => model.id === 'legacy')?.imageInput, undefined);
});

test('account-backed fake peer receives image-only start and resume and rejects unsupported images', async t => {
  const sent: unknown[] = [];
  let capable = true;
  const provider = { isAccountEligible: () => true, acquireQuotaLease: async () => ({ accountId: 'a', env: {}, release: async () => {} }) };
  const pool = new AcpSessionPool({ accountProvider: provider, getConfig: () => ({ enabled: true, requestTimeoutMs: 5000 }), resolveBin: () => process.execPath, log: () => {} } as any);
  t.after(() => (pool as any).dispose());
  const p = pool as any;
  p.recordTurnUsage = () => {};
  p.reportAccountSuccess = () => {};
  p.selectAdvertisedModel = async () => ({ currentModel: 'model', route: { kind: 'model' }, configOptions: [] });
  p.newClient = async () => {
    let listener: ((update: unknown) => void) | undefined;
    return { closed: Promise.resolve(), initResult: { agentCapabilities: { promptCapabilities: { image: capable }, sessionCapabilities: { resume: true } } }, client: {
      sessionNew: async () => ({ sessionId: 'session', configOptions: [] }),
      sessionResume: async () => ({ configOptions: [] }),
      onSessionUpdate: (_sessionId: string, fn: (update: unknown) => void) => { listener = fn; return () => { listener = undefined; }; },
      sessionPrompt: async (frame: unknown) => { sent.push(frame); listener?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } }); return { stopReason: 'end_turn' }; },
      dispose: () => {},
    } };
  };
  const policy = () => ({ workspaceRoot: process.cwd(), mode: 'workspace-write', approval: 'never' });
  const image = { mimeType: 'image/png', dataBase64: 'YWJj' };
  await pool.runDelegatedPrompt('a', 'model', '', policy as any, policy as any, new AbortController().signal, { images: [image] });
  await pool.runDelegatedPrompt('a', 'model', '', policy as any, policy as any, new AbortController().signal, { images: [image], resumeThreadId: 'session' });
  assert.deepEqual(sent, [{ sessionId: 'session', prompt: [{ type: 'image', data: 'YWJj', mimeType: 'image/png' }] }, { sessionId: 'session', prompt: [{ type: 'image', data: 'YWJj', mimeType: 'image/png' }] }]);
  capable = false;
  await assert.rejects(pool.runDelegatedPrompt('a', 'model', '', policy as any, policy as any, new AbortController().signal, { images: [image] }), /image support/);
  assert.equal(sent.length, 2);
});

test('overlapping steers are rejected and failed replacement retains the queued image', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dtr-steer-test-'));
  const tracker = new LocalAgentRunTracker({ storagePath: join(dir, 'runs.json') });
  try {
    const context = { agents: { get: () => undefined }, logger: { warn() {}, info() {} }, tools: { include() {} }, effect() {}, get: () => undefined };
    const service = new LocalAgentTools(context as never, { config: () => createDefaultRoutingConfig(), root: () => true }, { tracker });
    const runId = tracker.start({ background: true, category: 'debugging', description: 'steer', prompt: 'x', readOnly: true, agent: 'codex', model: 'gpt-6.2-sol', nativeStorage: 'isolated' });
    let finish!: (value: boolean) => void;
    (service as any).liveControls.set(runId, { steer: () => new Promise<boolean>(resolve => { finish = resolve; }) });
    (service as any).discovery.probeAll = async () => [{ id: 'codex', label: 'Codex', enabled: true, available: true, signedIn: true, command: '/codex', models: [{ id: 'gpt-6.2-sol', label: 'Sol', efforts: ['high'], cliModel: 'gpt-6.2-sol', imageInput: true }], probedAt: Date.now() }];
    const first = service.queueActionFromUi(runId, { action: 'steer', prompt: 'first' });
    const second = await service.queueActionFromUi(runId, { action: 'steer', prompt: 'second' });
    assert.equal(second.ok, false);
    if (!second.ok) assert.equal(second.status, 409);
    await t.waitFor(() => assert.ok(finish));
    finish(true);
    assert.equal((await first).ok, true);
    const queued = tracker.enqueuePrompt(runId, { prompt: 'image', images: [{ mimeType: 'image/png', dataBase64: 'YWJj' }] })!;
    tracker.setCancel(runId, () => { tracker.finish(runId, { phase: 'completed' }); });
    (service as any).resumeRunFromUi = async () => ({ ok: false, status: 409, error: 'refused' });
    const redirect = await service.queueActionFromUi(runId, { action: 'steer', prompt: queued.prompt, itemId: queued.id, model: 'gpt-6.2-sol' });
    assert.equal(redirect.ok, true);
    assert.equal(tracker.get(runId)?.queuedPrompts?.[0]?.id, queued.id);
    (service as any).afterTurnSettled(undefined, runId, 1, false);
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(tracker.get(runId)?.queuedPrompts?.[0]?.id, queued.id);
    assert.equal(tracker.resolveImages(runId, tracker.get(runId)!.queuedPrompts![0]!.images!)[0]!.dataBase64, 'YWJj');
    assert.equal(tracker.get(runId)?.queuePaused, true);
  } finally { tracker.flushToDisk(); rmSync(dir, { recursive: true, force: true }); }
});

test('image bytes persist outside index and are served and deleted with the run', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'dtr-image-test-'));
  let tracker: LocalAgentRunTracker | undefined;
  try {
    const storagePath = join(dir, 'runs.json');
    tracker = new LocalAgentRunTracker({ storagePath });
    const runId = tracker.start({ background: true, category: 'debugging', description: 'Image', prompt: '', images: [{ mimeType: 'image/png', dataBase64: 'YWJj', name: 'a.png' }], readOnly: true });
    const transcript = tracker.get(runId, true)!.transcript!;
    const entry = transcript.find(item => item.kind === 'user');
    assert.ok(entry && entry.kind === 'user');
    const ref = entry.images![0]!;
    assert.equal(ref.dataBase64, undefined);
    const full = tracker.resolveImages(runId, [ref])[0]!;
    assert.equal(full.dataBase64, 'YWJj');
    assert.ok(full.localPath && existsSync(full.localPath));
    tracker.flushToDisk();
    assert.equal(readFileSync(runDetailPath(storagePath, runId), 'utf8').includes('YWJj'), false);
    const queued = tracker.enqueuePrompt(runId, { prompt: 'next', images: [ref] });
    assert.ok(queued?.images?.[0]);
    assert.equal(queued.images[0].dataBase64, undefined);
    assert.equal(tracker.resolveImages(runId, queued.images)[0]!.dataBase64, 'YWJj');
    tracker.flushToDisk();
    const reloaded = new LocalAgentRunTracker({ storagePath });
    assert.equal(reloaded.resolveImages(runId, [ref])[0]!.dataBase64, 'YWJj');
    const route = localAgentImageRoute(reloaded);
    const fetch = (id: string) => route.fetch(new Request(`http://localhost/?runId=${runId}&imageId=${encodeURIComponent(id)}`));
    const response = await fetch(ref.id!);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(await response.text(), 'abc');
    assert.equal((await fetch('../x')).status, 400);
    assert.equal((await fetch('a'.repeat(32))).status, 404);
    const shard = runDetailPath(storagePath, runId);
    const detail = JSON.parse(readFileSync(shard, 'utf8'));
    detail.snapshot.transcript.find((item: { kind: string }) => item.kind === 'user').images.push({ id: '../secret', mimeType: 'image/png', dataBase64: 'YWJj' });
    writeFileSync(shard, JSON.stringify(detail));
    const sanitized = new LocalAgentRunTracker({ storagePath }).get(runId, true)!.transcript!.find(item => item.kind === 'user');
    assert.ok(sanitized && sanitized.kind === 'user');
    assert.equal(sanitized.images!.length, 1);
    assert.equal(tracker.delete(runId), true);
    assert.equal(existsSync(full.localPath!), false);
  } finally { tracker?.flushToDisk(); rmSync(dir, { recursive: true, force: true }); }
});

test('a missing attachment cannot consume a queued item or start a turn', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dtr-image-missing-'));
  const tracker = new LocalAgentRunTracker({ storagePath: join(dir, 'runs.json') });
  try {
    const runId = tracker.start({ background: true, category: 'debugging', description: 'x', prompt: 'x', readOnly: true });
    const queued = tracker.enqueuePrompt(runId, { prompt: 'next', images: [{ mimeType: 'image/png', dataBase64: 'YWJj' }] })!;
    const file = tracker.resolveImages(runId, queued.images!)[0]!.localPath!;
    tracker.finish(runId, { phase: 'completed' });
    rmSync(file);
    assert.throws(() => tracker.prepareResume(runId, queued.prompt, { queuedItemId: queued.id, images: queued.images }));
    const run = tracker.get(runId)!;
    assert.equal(run.phase, 'completed');
    assert.equal(run.queuedPrompts?.[0]?.id, queued.id);
  } finally { tracker.flushToDisk(); rmSync(dir, { recursive: true, force: true }); }
});

test('pinned steer images survive queue removal until released', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dtr-image-pinned-'));
  const tracker = new LocalAgentRunTracker({ storagePath: join(dir, 'runs.json') });
  try {
    const runId = tracker.start({ background: true, category: 'debugging', description: 'x', prompt: 'x', readOnly: true });
    const queued = tracker.enqueuePrompt(runId, { prompt: 'next', images: [{ mimeType: 'image/png', dataBase64: 'YWJj' }] })!;
    const file = tracker.resolveImages(runId, queued.images!)[0]!.localPath!;
    const release = tracker.pinImages(runId, queued.images!);
    tracker.removeQueuedPrompt(runId, queued.id);
    assert.equal(existsSync(file), true);
    release();
    assert.equal(existsSync(file), false);
  } finally { tracker.flushToDisk(); rmSync(dir, { recursive: true, force: true }); }
});

test('failed image cleanup cannot suppress worktree eviction callback', t => {
  const dir = mkdtempSync(join(tmpdir(), 'dtr-image-cleanup-failure-'));
  const evicted: string[] = [];
  const tracker = new LocalAgentRunTracker({ storagePath: join(dir, 'runs.json'), onRunEvicted: run => evicted.push(run.runId) });
  try {
    const worktree = { path: '/worktree', repoRoot: '/repo', branch: 'agent', baseBranch: 'main', baseCommit: 'abc', status: 'active' as const };
    const runId = tracker.start({ background: true, category: 'debugging', description: 'first', prompt: 'x', readOnly: true, worktree, images: [{ mimeType: 'image/png', dataBase64: 'YWJj' }] });
    tracker.finish(runId, { phase: 'completed' });
    t.mock.method(tracker as any, 'deleteImages', () => { throw new Error('cleanup failed'); });
    for (let i = 0; i < 45; i++) { const id = tracker.start({ background: true, category: 'debugging', description: 'next', prompt: 'x', readOnly: true }); tracker.finish(id, { phase: 'completed' }); }
    assert.ok(evicted.includes(runId));
  } finally { tracker.flushToDisk(); rmSync(dir, { recursive: true, force: true }); }
});

test('retention eviction removes image files and invokes the worktree callback', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dtr-image-eviction-'));
  const evicted: string[] = [];
  const tracker = new LocalAgentRunTracker({ storagePath: join(dir, 'runs.json'), onRunEvicted: run => evicted.push(run.runId) });
  try {
    const worktree = { path: '/worktree', repoRoot: '/repo', branch: 'agent', baseBranch: 'main', baseCommit: 'abc', status: 'active' as const };
    const runId = tracker.start({ background: true, category: 'debugging', description: 'first', prompt: 'x', readOnly: true, worktree, images: [{ mimeType: 'image/png', dataBase64: 'YWJj' }] });
    const user = tracker.get(runId, true)!.transcript!.find(item => item.kind === 'user');
    assert.ok(user && user.kind === 'user');
    const file = tracker.resolveImages(runId, user.images!)[0]!.localPath!;
    tracker.finish(runId, { phase: 'completed' });
    for (let i = 0; i < 45; i++) { const id = tracker.start({ background: true, category: 'debugging', description: 'next', prompt: 'x', readOnly: true }); tracker.finish(id, { phase: 'completed' }); }
    assert.ok(evicted.includes(runId));
    assert.equal(existsSync(file), false);
  } finally { tracker.flushToDisk(); rmSync(dir, { recursive: true, force: true }); }
});

test('image-only requests reach start, resume and queue actions and reject invalid types', async () => {
  const image = { mimeType: 'image/png', dataBase64: 'YWJj' };
  const seen: unknown[] = [];
  const actions = {
    start: async (req: any) => { seen.push(req); return { ok: true as const, runId: 'run', turn: 1 }; },
    resume: async (_id: string, prompt: string, opts: any) => { seen.push({ prompt, images: opts.images }); return { ok: true as const, runId: 'run', turn: 2 }; },
    queue: async (_id: string, req: any) => { seen.push(req); return { ok: true as const, runId: 'run' }; },
  };
  const post = (body: unknown) => new Request('http://localhost/', { method: 'POST', body: JSON.stringify(body) });
  assert.equal((await workbenchRoute('start', actions).fetch(post({ category: 'debugging', prompt: '', images: [image] }))).status, 200);
  assert.equal((await localAgentResumeRoute(actions).fetch(post({ runId: 'run', prompt: '', images: [image] }))).status, 200);
  assert.equal((await localAgentQueueRoute(actions).fetch(post({ runId: 'run', action: 'steer', images: [image] }))).status, 200);
  assert.equal(seen.length, 3);
  assert.deepEqual((seen[2] as any).images, [image]);
  assert.equal((await localAgentQueueRoute(actions).fetch(post({ runId: 'run', action: 'enqueue', images: [{ ...image, mimeType: 'image/svg+xml' }] }))).status, 400);
});

test('image routes report request and action errors separately', async () => {
  const actions = {
    resume: async () => { throw new Error('unexpected'); },
    queue: async () => { throw new Error('unexpected'); },
    start: async () => { throw new Error('unexpected'); },
  };
  const post = (body: string, headers?: Record<string, string>) => new Request('http://localhost/', { method: 'POST', body, headers });
  const resume = localAgentResumeRoute(actions);
  const queue = localAgentQueueRoute(actions);
  const start = workbenchRoute('start', actions);
  for (const route of [resume, queue, start]) {
    assert.equal((await route.fetch(post('{'))).status, 400);
    assert.equal((await route.fetch(post('{}', { 'content-length': String(73 * 1024 * 1024) }))).status, 413);
  }
  const image = { mimeType: 'image/svg+xml', dataBase64: 'YWJj' };
  const bad = JSON.stringify({ runId: 'r', category: 'debugging', action: 'enqueue', prompt: 'x', images: [image] });
  assert.equal((await resume.fetch(post(bad))).status, 400);
  assert.equal((await queue.fetch(post(bad))).status, 400);
  assert.equal((await start.fetch(post(JSON.stringify({ category: 'debugging', prompt: 'x', images: [image] })))).status, 400);
  assert.equal((await resume.fetch(post(JSON.stringify({ runId: 'r', prompt: 'x' })))).status, 500);
  assert.equal((await queue.fetch(post(JSON.stringify({ runId: 'r', action: 'enqueue', prompt: 'x' })))).status, 500);
  assert.equal((await start.fetch(post(JSON.stringify({ category: 'debugging', prompt: 'x' })))).status, 500);
});

test('protocol serializers support images without text', () => {
  const image = { mimeType: 'image/png', dataBase64: 'YWJj' };
  assert.equal(dataUrlForImage(image), 'data:image/png;base64,YWJj');
  assert.deepEqual(codexUserInput('', [image]), [{ type: 'image', url: 'data:image/png;base64,YWJj' }]);
  assert.deepEqual(codexUserInput('', [{ ...image, localPath: '/private/image.png' }]), [{ type: 'localImage', path: '/private/image.png' }]);
  assert.deepEqual(agyPromptInput('', [image]), [{ type: 'image', data: 'YWJj', mimeType: 'image/png' }]);
});

test('loadImagePathsAsAttachments reads valid images and rejects non-images or protected paths', t => {
  const dir = mkdtempSync(join(tmpdir(), 'dtr-img-paths-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const pngPath = join(dir, 'shot.png');
  const txtPath = join(dir, 'notes.txt');
  const envPng = join(dir, '.env');
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
  writeFileSync(pngPath, pngBytes);
  writeFileSync(txtPath, 'not an image');
  writeFileSync(envPng, pngBytes);

  const loaded = loadImagePathsAsAttachments([pngPath], dir);
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0]!.mimeType, 'image/png');
  assert.equal(loaded[0]!.name, 'shot.png');
  assert.equal(loaded[0]!.dataBase64, pngBytes.toString('base64'));

  assert.throws(() => loadImagePathsAsAttachments([txtPath], dir), /not a supported PNG, JPEG, WebP, or GIF/);
  assert.throws(() => loadImagePathsAsAttachments([envPng], dir), /protected or sensitive/);
  assert.throws(() => loadImagePathsAsAttachments([join(dir, 'missing.png')], dir), /does not exist/);
  assert.throws(() => loadImagePathsAsAttachments(Array(6).fill(pngPath), dir), /At most 5 images/);
});

test('confined read-only AGY session honors additionalReadRoots and reports clear denial reasons when blocked', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'dtr-agy-read-roots-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const externalRubric = join(dir, 'rubric.md');
  const unlistedFile = join(dir, 'unlisted.md');
  const externalSecret = join(dir, '.env');
  writeFileSync(externalRubric, '# Rubric\n');
  writeFileSync(unlistedFile, '# Unlisted\n');
  writeFileSync(externalSecret, 'SECRET=1\n');

  const provider = { isAccountEligible: () => true, acquireQuotaLease: async () => ({ accountId: 'a', env: {}, release: async () => {} }) };
  const pool = new AcpSessionPool({ accountProvider: provider, getConfig: () => ({ enabled: true, requestTimeoutMs: 5000 }), resolveBin: () => process.execPath, log: () => {} } as any);
  t.after(() => (pool as any).dispose());
  const p = pool as any;
  p.recordTurnUsage = () => {};
  p.reportAccountSuccess = () => {};
  p.selectAdvertisedModel = async () => ({
    currentModel: 'model',
    route: { kind: 'config' },
    configOptions: [
      { id: 'mode', category: 'mode', type: 'select', currentValue: 'default', options: [{ value: 'default', name: 'Default' }] },
      { id: 'model', category: 'model', type: 'select', currentValue: 'model', options: [{ value: 'model', name: 'Model' }] },
    ],
  });

  let requestedPath = externalRubric;
  let lastDecision: unknown;
  p.newClient = async (_acc: string, _pol: unknown, _env: unknown, _sig: unknown, onPermission: (req: any) => Promise<any>) => {
    let listener: ((update: unknown) => void) | undefined;
    let readRequested = false;
    return {
      closed: Promise.resolve(),
      initResult: { agentCapabilities: {} },
      client: {
        pid: process.pid,
        sessionNew: async () => ({
          sessionId: 'sid-1',
          configOptions: [{ id: 'mode', category: 'mode', type: 'select', currentValue: 'default', options: [{ value: 'default', name: 'Default' }] }],
        }),
        onSessionUpdate: (_sid: string, fn: (update: unknown) => void) => { listener = fn; return () => { listener = undefined; }; },
        sessionPrompt: async () => {
          // A recovery prompt asks for a summary, not another read. This peer has no answer after denial.
          if (readRequested) return { stopReason: 'end_turn' };
          readRequested = true;
          lastDecision = await onPermission({
            sessionId: 'sid-1',
            toolCall: { sessionUpdate: 'tool_call', toolCallId: 'tc-read', name: 'read_file', kind: 'read', rawInput: { Path: requestedPath } },
            options: [
              { optionId: 'allow', kind: 'allow_once', name: 'Allow' },
              { optionId: 'deny', kind: 'reject_once', name: 'Deny' },
            ],
          });
          if ((lastDecision as any)?.outcome?.optionId === 'allow') {
            listener?.({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Audit complete.' } });
          }
          return { stopReason: 'end_turn' };
        },
        dispose: () => {},
      },
    };
  };

  const workspaceRoot = join(dir, 'workspace');
  mkdirSync(workspaceRoot);
  const previousCwd = process.cwd();
  process.chdir(workspaceRoot); // The fake ACP client reports this process's PID.
  t.after(() => process.chdir(previousCwd));
  const policy = () => ({ workspaceRoot, mode: 'read-only', approval: 'never', preset: 'read-only', sessionId: 'child-1' });
  const okRes = await pool.runDelegatedPrompt('a', 'model', 'review UI', policy as any, policy as any, new AbortController().signal, {
    additionalReadRoots: [externalRubric],
  });
  assert.equal(okRes.text, 'Audit complete.');
  assert.deepEqual(lastDecision, { outcome: { outcome: 'selected', optionId: 'allow' } });

  // Non-sensitive local files outside workspace are readable under moderate protection without read_paths.
  requestedPath = unlistedFile;
  const unlistedRes = await pool.runDelegatedPrompt('a', 'model', 'review UI', policy as any, policy as any, new AbortController().signal, {
    additionalReadRoots: [externalRubric],
  });
  assert.equal(unlistedRes.text, 'Audit complete.');

  // External sensitive files (e.g. external .env) remain strictly blocked.
  requestedPath = externalSecret;
  const denials: Array<{ sequence: number; tool: string; reason: string }> = [];
  await assert.rejects(
    pool.runDelegatedPrompt('a', 'model', 'review UI', policy as any, policy as any, new AbortController().signal, {
      additionalReadRoots: [externalRubric],
      onPolicyDenial: d => denials.push(d),
    }),
    /Octopus denied 1 AGY tool request\(s\); #1 \(read_file\): sensitive or protected path blocked/,
  );
  assert.equal(denials.length, 1);
  assert.equal(denials[0]!.tool, 'read_file');
});

test('failed legacy migration retains queued image bytes until the queue edit commits', t => {
  const dir = mkdtempSync(join(tmpdir(), 'dtr-image-migration-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const storagePath = join(dir, 'runs.json');
  const tracker = new LocalAgentRunTracker({ storagePath });
  const id = tracker.start({ background: true, category: 'debugging', description: 'image', readOnly: true });
  const queued = tracker.enqueuePrompt(id, { prompt: 'inspect', images: [{ mimeType: 'image/png', dataBase64: 'YWJj' }] })!;
  tracker.finish(id, { phase: 'completed' });
  const imagePath = tracker.resolveImages(id, queued.images!)[0]!.localPath!;
  const legacy = JSON.stringify({ version: 2, runs: [tracker.get(id)], turnIndex: { [id]: [{ turn: 1, status: 'completed' }] } });
  writeFileSync(storagePath, legacy);
  rmSync(storagePath + '.runs', { recursive: true });
  writeFileSync(storagePath + '.runs', 'blocked');
  const migrating = new LocalAgentRunTracker({ storagePath });
  migrating.removeQueuedPrompt(id, queued.id);
  migrating.flushToDisk();
  assert.equal(readFileSync(storagePath, 'utf8'), legacy);
  assert.equal(readFileSync(imagePath, 'utf8'), 'abc');
  rmSync(storagePath + '.runs');
  migrating.flushToDisk();
  assert.equal(existsSync(imagePath), false);
  assert.equal(new LocalAgentRunTracker({ storagePath }).get(id)?.queuedPrompts, undefined);
});
