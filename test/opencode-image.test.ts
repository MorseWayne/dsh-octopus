import assert from 'node:assert/strict';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { link, mkdir, readFile, readdir, rename, symlink, writeFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { crc32, deflateSync, inflateSync } from 'node:zlib';
import { createVolatile } from '@deepseek-ai/cosmokit';
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline';
import { ToolCallId } from '@deepseek-ai/dsh-llm';
import type { SandboxSession } from '../src/adapter/engines/opencode/sandbox.ts';
import { imageVerifications } from '../src/adapter/engines/opencode/image-verifications.ts';
import { freeCatalog, freeMetadataCatalog } from './fixtures/opencode-catalog.ts';

// Only this test graph has a verification record. All real model IDs stay denied.
const model = 'opencode/synthetic-pixels-free';
const textModel = 'opencode/big-pickle';
const record = { model, version: '2.5.1', identity: 'anonymous', approved: true, evidence: 'random-pixels-without-tools',
  verifiedAt: Date.now() - 1000, expiresAt: Date.now() + 600_000 };
const records = [record, { ...record, model: 'opencode/stale-free', expiresAt: Date.now() - 1 },
  { ...record, model: 'opencode/old-free', version: '2.5.0' }, { ...record, model: 'opencode/unapproved-free', approved: false },
  { ...record, model: 'opencode/zen-free', identity: 'zen' }, { ...record, model: 'opencode/declared-free', evidence: 'initialize' }];
const hook = registerHooks({ resolve(specifier, context, next) {
  if (specifier === './image-verifications.ts' && context.parentURL?.endsWith('/engines/opencode/image.ts')) {
    const source = 'export const imageVerifications = ' + JSON.stringify(records);
    return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
  }
  return next(specifier, context);
} });
const { verifiedImageModel, imageConfig } = await import('../src/adapter/engines/opencode/image.ts');
hook.deregister();
const { createOpenCodeAdapter } = await import('../src/adapter/agents/opencode-adapter.ts');
const { openCodeInventory } = await import('../src/adapter/engines/opencode/catalog.ts');
const { exchange } = await import('../src/adapter/engines/opencode/acp.ts');
const { TeamRouter } = await import('../src/adapter/dsh/runtime.ts');
const { hostPackageSources, VERIFIED_DSH } = await import('../src/adapter/dsh/reviewed-coverage.ts');
const { NativeHarness } = await import('./helpers.ts');
const { createDefaultRoutingConfig } = await import('../src/core/routing-policy.ts');
const { createDefaultLocalAgentsConfig } = await import('../src/core/local-agents.ts');

function chunk(name: string, bytes: Buffer) {
  const frame = Buffer.alloc(bytes.length + 12);
  frame.writeUInt32BE(bytes.length);
  frame.write(name, 4);
  bytes.copy(frame, 8);
  frame.writeUInt32BE(crc32(frame.subarray(4, -4)), frame.length - 4);
  return frame;
}
const signature = Buffer.from('89504e470d0a1a0a', 'hex');
function png(pixels: Buffer, width = 8, height = 1, extra: Buffer[] = [], compressed = deflateSync(pixels)) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width);
  header.writeUInt32BE(height, 4);
  header.set([8, 2], 8);
  return Buffer.concat([signature, chunk('IHDR', header), ...extra, chunk('IDAT', compressed), chunk('IEND', Buffer.alloc(0))]);
}

// The peer only receives the wire frame. Eight random RGB values live entirely
// in the filtered scanline, never in a filename, text block, ID or metadata.
function pixelsFromWire(block: { type: string; mimeType: string; data: string }) {
  assert.deepEqual(Object.keys(block).sort(), ['data', 'mimeType', 'type']);
  assert.equal(block.type, 'image');
  assert.equal(block.mimeType, 'image/png');
  const bytes = Buffer.from(block.data, 'base64');
  assert.ok(bytes.subarray(0, 8).equals(signature));
  assert.equal(bytes.readUInt32BE(16), 8);
  assert.equal(bytes.readUInt32BE(20), 1);
  assert.equal(bytes.toString('ascii', 37, 41), 'IDAT');
  const row = inflateSync(bytes.subarray(41, 41 + bytes.readUInt32BE(33)));
  assert.equal(row.length, 25);
  assert.equal(row[0], 0);
  return row.subarray(1).toString('hex');
}

const file = 'samples/PRIVATE-SELECTION.png';
const leak = /PRIVATE-SELECTION|iVBORw0KGgo|data:image|PRIVATE-PEER/;
const args = { category: 'scout', description: 'Read colors', prompt: 'Read the eight RGB values from left to right.',
  agent: 'opencode', model, image_paths: [file], run_in_background: false };

async function fixture(t: TestContext, installApproval = true, routes?: ReturnType<typeof createDefaultRoutingConfig>['scenarioRoutes']) {
  const host = await NativeHarness.create({}, { mountRouter: false });
  const { ctx, directory } = host;
  let router: InstanceType<typeof TeamRouter> | undefined;
  t.after(async () => { await router?.stop(); await host.close(); });
  const stateDir = join(directory, 'storage');
  await mkdir(stateDir);
  await mkdir(join(directory, 'samples'));
  const path = join(directory, file);
  const replace = async () => {
    const rgb = randomBytes(24);
    await writeFile(path, png(Buffer.concat([Buffer.of(0), rgb])));
    return rgb.toString('hex');
  };
  const expected = await replace();
  const requests: string[] = [], methods: string[] = [], prompts: string[] = [];
  const controls = { mode: 'ok', decide: async () => 'allowed-once', beforeSend: async () => {} };
  if (installApproval) {
    const source = hostPackageSources(ctx).find(req => {
      try { return req('@deepseek-ai/dsh-user-approval/package.json').version === VERIFIED_DSH; } catch { return false; }
    });
    assert.ok(source, 'DSH_INSTALL_DIR must point to the local RC.2 installation');
    host.fibers.push(await ctx.plugin(source('@deepseek-ai/dsh-user-approval').default));
    ctx.on('approval/request', async request => {
      requests.push(request.reason!);
      assert.ok(request.displayReason?.['zh-CN']?.includes(file));
      return await controls.decide() as 'allowed-once';
    });
  }
  const session = async (input: SandboxSession) => {
    assert.doesNotMatch(JSON.stringify(input), leak);
    assert.equal(input.workspace, undefined);
    assert.equal(input.dataDir, undefined);
    assert.equal(input.mcp, undefined);
    assert.equal(input.turnSkill, undefined);
    assert.equal(input.identity, undefined);
    assert.equal(input.thread, undefined);
    const stdout = new PassThrough(), stderr = new PassThrough();
    const sessionId = 'offline';
    const config = (value: string) => [{ id: 'model', type: 'select', currentValue: value,
      options: [textModel, 'opencode/deepseek-v4.1-flash-free', ...(controls.mode === 'not-listed' ? [] : [model])].map(value => ({ value })) }];
    async function handle(line: string) {
      const { method, id, params } = JSON.parse(line);
      methods.push(method);
      const send = (msg: object) => stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');
      const update = (fields: object) => send({ method: 'session/update', params: { sessionId, update: fields } });
      if (method !== 'session/prompt') assert.doesNotMatch(line, leak);
      switch (method) {
        case 'initialize':
          return send({ id, result: { protocolVersion: 1, agentInfo: { version: controls.mode === 'version' ? '2.5.2' : '2.5.1' },
            agentCapabilities: { promptCapabilities: { image: controls.mode !== 'undeclared' }, sessionCapabilities: { fork: {} } } } });
        case 'session/new':
          assert.deepEqual(params, { cwd: '/workspace', mcpServers: [] });
          return send({ id, result: { sessionId, configOptions: config(textModel) } });
        case 'session/set_config_option':
          assert.equal(params.value, model);
          await controls.beforeSend();
          if (controls.mode === 'ambiguous') return send({ id, result: { configOptions: [...config(model), ...config(textModel)] } });
          if (controls.mode === 'drift') update({ sessionUpdate: 'config_option_update', configOptions: config(textModel) });
          return send({ id, result: { configOptions: config(controls.mode === 'switch' ? textModel : model) } });
        case 'session/prompt': {
          prompts.push(line);
          assert.equal(params.prompt.length, 2);
          assert.equal(params.prompt[0].type, 'text');
          assert.doesNotMatch(params.prompt[0].text, leak);
          const color = pixelsFromWire(params.prompt[1]);
          assert.ok(!params.prompt[0].text.includes(color));
          const data = params.prompt[1].data;
          if (controls.mode === 'error') return send({ id, error: { message: file + data } });
          if (controls.mode === 'tool') update({ sessionUpdate: 'tool_call', title: file + data });
          const reply = controls.mode === 'echo' ? data : controls.mode === 'path' ? file : color;
          for (const text of [reply.slice(0, 5), reply.slice(5)])
            update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });
          return send({ id, result: { stopReason: 'end_turn' } });
        }
        default: assert.fail(method);
      }
    }
    const stdin = new Writable({ write(line, _encoding, done) {
      queueMicrotask(() => { handle(String(line)).then(() => done(), done); });
    } });
    const child = Object.assign(new EventEmitter(), { stdin, stdout, stderr });
    try {
      const result = await exchange(child as unknown as ChildProcessWithoutNullStreams, input.signal, input);
      return input.catalogProbe ? { ...result, keylessCatalog: freeCatalog('big-pickle', 'deepseek-v4.1-flash-free', 'synthetic-pixels-free'),
        zenCatalog: freeCatalog('big-pickle', 'deepseek-v4.1-flash-free') } : result;
    }
    finally { stdin.destroy(); stdout.destroy(); stderr.destroy(); }
  };
  const routing = createDefaultRoutingConfig();
  if (routes) routing.scenarioRoutes = routes;
  const cfg = routing.localAgents = createDefaultLocalAgentsConfig();
  cfg.agents.opencode = { enabled: true, command: process.execPath };
  router = new TeamRouter(ctx, { routing: createVolatile(routing), stateDir } as never);
  const adapter = createOpenCodeAdapter(stateDir, session, {
    async run() { assert.fail('image turn entered the Zen identity service'); },
  }, async () => [{ accountId: 'oc-' + 'a'.repeat(32), label: 'fixture', enabled: true, explicitOnly: true }]);
  const tools = router.localAgents;
  const registry = tools.discovery.adapterRegistry;
  for (const id of ['codex', 'agy']) t.mock.method(registry.get(id), 'probe', async () => ({ id, enabled: false, available: false, models: [] }));
  t.mock.method(registry.get('opencode'), 'probe', adapter.probe);
  t.mock.method(registry.get('opencode'), 'executeTurn', adapter.executeTurn);
  await router.start();
  const owner = await host.lead();
  owner.session.append('turn/start', { turn: 1 });
  let sequence = 0;
  async function dispatch(extra: object = {}, step: ToolStep | null = ToolStep.capture(ctx.tools, owner),
    id = 'offline-image-' + ++sequence, signal = host.signals.signal) {
    const batch = await ctx.tools.execute({ agent: owner, ...(step && { toolStep: step }), signal,
      calls: [{ type: 'tool-call', name: 'local_agent_delegate', id: ToolCallId(id), arguments: JSON.stringify({ ...args, ...extra }) }] });
    const result = batch.results[0]!.result;
    assert.doesNotMatch(JSON.stringify(result), leak);
    if (result.isError) throw new Error(result.error.message);
    return result.value as { runId: string; response: string; status: string };
  }
  async function checkStorage() {
    tools.tracker.flushToDisk();
    assert.doesNotMatch(JSON.stringify([requests, tools.tracker.list(), owner.session.snapshotEvents()]), leak);
    for (const item of await readdir(stateDir, { recursive: true, withFileTypes: true })) {
      assert.doesNotMatch(item.name, /^(?:images|opencode)$/);
      if (item.isFile()) {
        const data = await readFile(join(item.parentPath, item.name));
        assert.ok(!data.includes(signature));
        assert.doesNotMatch(data.toString(), leak);
      }
    }
  }
  return { adapter, controls, host, owner, tools, dispatch, checkStorage, expected, path, replace, methods, prompts, requests };
}

test('no production record, historical model, stale evidence, text catalog, Zen or automatic route grants vision', async t => {
  assert.deepEqual(imageVerifications, []);
  assert.ok(Object.isFrozen(imageVerifications));
  assert.equal(verifiedImageModel(model), true);
  const f = await fixture(t);
  for (const denied of [undefined, textModel, 'opencode/deepseek-v4.1-flash-free', 'opencode/nemotron-3.5-super-vl-free',
    ...records.slice(1).map(r => r.model)]) {
    assert.equal(verifiedImageModel(denied), false);
    await assert.rejects(f.dispatch({ model: denied, image_paths: ['absent.png'] }), /opencode_image_model/);
  }
  assert.deepEqual(f.methods, []);
  assert.deepEqual(f.requests, []);
  const status = await f.adapter.probe({ enabled: true, command: process.execPath });
  assert.equal(status.declared?.image, true);
  assert.deepEqual(status.models.map(m => [m.id, m.imageInput]), [[textModel, false], ['opencode/deepseek-v4.1-flash-free', false], [model, false]]);
  assert.deepEqual(status.accounts?.[0]?.models, [textModel, 'opencode/deepseek-v4.1-flash-free']);
  assert.equal(status.manifest?.supportsImageAttachments, false);
  assert.equal((await f.tools.previewRoute({ agent: 'opencode', model, requiresImageAttachment: true })).ok, false);
  assert.equal((await f.tools.previewRoute({ requiresImageAttachment: true })).ok, false);
  assert.deepEqual(f.prompts, []);
});

test('native delegate and one-shot approval deliver fresh RGB pixels via ACP without persistence or thread reuse', async t => {
  const primary = { agent: 'codex', model: 'saved-model' };
  const f = await fixture(t, true, { 'scout-quick': { primary: { channel: 'local', ...primary }, effort: 'high' } });
  const first = await f.dispatch({ difficulty: 'heavy', workload: 'visual' });
  assert.equal(first.response, f.expected);
  assert.equal((await f.dispatch({}, undefined, 'offline-image-1')).response, f.expected);
  const second = await f.replace();
  assert.notEqual(second, f.expected);
  assert.equal((await f.dispatch()).response, second);
  assert.equal(f.prompts.length, 2);
  assert.equal(f.requests.length, 2);
  for (const reason of f.requests) assert.ok(reason.includes(model) && reason.includes('2.5.1') && reason.includes('charges may apply'));
  const run = f.tools.tracker.get(first.runId, true)!;
  const decision = run.routeDecision!;
  assert.equal(decision.source, 'standard');
  assert.deepEqual(decision.scenario, { primary, effort: 'high' });
  assert.match(decision.configDigest, /^[0-9a-f]{64}$/);
  assert.equal(decision.selectionMode, 'requested-once');
  assert.deepEqual(decision.requested, ['agent', 'model']);
  assert.equal(decision.writeBoundary, 'read-only');
  assert.deepEqual(decision.chosen, { agent: 'opencode', model, accountPinned: false });
  assert.equal(decision.difficulty, 'heavy');
  assert.equal(decision.workload, 'visual');
  assert.ok(decision.constraints.includes('requiresImage'));
  assert.deepEqual(run.evidence?.openCodeGrant, { skillSent: false, imageSent: true });
  assert.equal(run.canResume, false);
  assert.equal(run.threadId, undefined);
  assert.equal(run.cwd, undefined);
  assert.equal(run.accountId, undefined);
  assert.equal(run.readOnly, true);
  assert.doesNotMatch(JSON.stringify(run), leak);
  await assert.rejects(f.dispatch({ resume_run_id: first.runId }), /opencode_image_scope/);
  await assert.rejects(f.dispatch({ resume_run_id: first.runId, image_paths: undefined }), /opencode_session_missing/);
  assert.equal(f.prompts.length, 2);
  await f.checkStorage();
});

test('no inline, write, resume, account, bridge, skill, arbitrary workspace, missing selection or extra roots', async t => {
  const f = await fixture(t);
  for (const extra of [
    { agent: undefined }, { agent: '' },
    { account_id: 'oc-' + 'a'.repeat(32) }, { accountId: 'oc-' + 'b'.repeat(32) },
    { skillName: 'anything' }, { read_paths: ['samples'] }, { worktree: true }, { fast: true },
    { constraints: { writeMode: 'workspace-write' } }, { constraints: { requiresMcpBridge: true } },
    { constraints: { requiresShell: true } }, { constraints: { requiresResume: true } },
    { cwd: '..' }, { image_paths: [], constraints: { requiresImage: true } },
    { image_paths: undefined, constraints: { requiresImage: true } }, { image_paths: [file, file] },
    { prompt: 'Inspect ' + file }, { description: file },
  ]) await assert.rejects(f.dispatch(extra));
  const inline = await f.tools.startRunFromUi({ category: 'scout', agent: 'opencode', model, prompt: 'read',
    images: [{ mimeType: 'image/png', dataBase64: 'YWJj' }] });
  assert.equal(inline.ok, false);
  assert.equal(f.tools.tracker.list().length, 0);
  assert.deepEqual(f.requests, []);
  assert.deepEqual(f.prompts, []);
});

test('approval must be available, native, explicit and for this call', async t => {
  const absent = await fixture(t, false);
  await assert.rejects(absent.dispatch(), /opencode_image_approval/);
  assert.deepEqual(absent.methods, []);
  const f = await fixture(t);
  const { ctx } = f.host;
  await assert.rejects(f.dispatch({}, null), /opencode_image_approval/);
  await assert.rejects(f.dispatch({}, ToolStep.capture(ctx.tools, await f.host.lead())), /opencode_image_approval/);
  assert.deepEqual(f.requests, []);
  for (const outcome of ['rejected', 'cancelled', 'unavailable', 'allowed-always']) {
    f.controls.decide = async () => outcome;
    await assert.rejects(f.dispatch(), /opencode_image_approval/);
  }
  ctx.approval.setPolicy(f.owner, 'never');
  await assert.rejects(f.dispatch(), /opencode_image_approval/);
  assert.equal(f.requests.length, 4);
  assert.equal(f.tools.tracker.list().length, 0);
  assert.deepEqual(f.methods, []);
  await f.checkStorage();
});

test('an allowed-once return without a matching Host audit pair cannot authorize disclosure', async t => {
  const f = await fixture(t);
  t.mock.method(f.host.ctx.approval, 'request', async () => 'allowed-once');
  await assert.rejects(f.dispatch(), /opencode_image_approval/);
  assert.deepEqual(f.methods, []);
  assert.equal(f.tools.tracker.list().length, 0);
});

test('path confinement precedes file reads, forbids directory grants, symlinks, hard links and protected storage', async t => {
  const f = await fixture(t);
  const root = f.host.directory;
  const bytes = await readFile(f.path);
  await mkdir(join(root, 'folder.png'));
  await mkdir(join(root, '.hidden'));
  await writeFile(join(root, '.hidden', 'file.png'), bytes);
  await writeFile(join(root, 'storage', 'file.png'), bytes);
  await symlink(f.path, join(root, 'link.png'));
  await symlink(join(root, 'samples'), join(root, 'alias'));
  await writeFile(join(root, 'duplicate.png'), bytes);
  await link(join(root, 'duplicate.png'), join(root, 'hard.png'));
  await writeFile(join(root, 'large.png'), Buffer.alloc(1024 * 1024 + 1));
  for (const name of [f.path, '../file.png', 'samples/../file.png', 'file:///image.png', 'a.jpg', 'folder.png',
    '.hidden/file.png', 'storage/file.png', 'link.png', 'alias/PRIVATE-SELECTION.png', 'hard.png', 'duplicate.png', 'large.png']) {
    await assert.rejects(f.dispatch({ image_paths: [name] }), /opencode_image_file/);
  }
  assert.deepEqual(f.requests, []);
  assert.deepEqual(f.methods, []);
});

test('invalid signature, dimensions, CRC, metadata, forged streams, inflate overflow and invalid filters never reach ACP', async t => {
  const f = await fixture(t);
  const row = Buffer.alloc(25);
  const valid = png(row), crc = Buffer.from(valid);
  crc[crc.length - 1] ^= 1;
  const extra = [chunk('tEXt', Buffer.from('PRIVATE-PEER'))];
  for (const data of [
    Buffer.alloc(70), valid.subarray(0, -1), crc, png(row, 0), png(row, 1025), png(row, 1, 1025),
    png(row, 8, 1, extra), png(Buffer.alloc(24)), png(Buffer.alloc(5_000_000)), png(Buffer.alloc(25, 5)),
    Buffer.concat([valid, Buffer.from('PRIVATE-PEER')]), png(row, 8, 1, [], Buffer.concat([deflateSync(row), deflateSync(row)])),
  ]) {
    await writeFile(f.path, data);
    await assert.rejects(f.dispatch(), /opencode_image_file/);
  }
  assert.equal(f.tools.tracker.list().length, 0);
  assert.deepEqual(f.methods, []);
  await f.checkStorage();
});

test('replacing a selected file during approval or its directory during model confirmation revokes the export', async t => {
  const f = await fixture(t);
  f.controls.decide = async () => { await f.replace(); return 'allowed-once'; };
  await assert.rejects(f.dispatch(), /opencode_image_file/);
  assert.deepEqual(f.methods, []);
  f.controls.decide = async () => 'allowed-once';
  f.controls.beforeSend = async () => {
    const dir = join(f.host.directory, 'samples');
    await rename(dir, dir + '-old');
    await mkdir(dir);
    await rename(join(dir + '-old', 'PRIVATE-SELECTION.png'), f.path);
  };
  await assert.rejects(f.dispatch(), /opencode_image_file/);
  assert.ok(f.methods.includes('session/set_config_option'));
  assert.deepEqual(f.prompts, []);
  await f.checkStorage();
});

test('a late guard, transient policy change or cancellation prevents the single prompt write', async t => {
  for (const change of ['guard', 'policy', 'abort']) {
    const f = await fixture(t);
    const controller = new AbortController();
    f.controls.beforeSend = async () => {
      if (change === 'guard') f.owner.ctx.tools.guard(() => 'PRIVATE-PEER');
      if (change === 'policy') {
        f.host.ctx.approval.setPolicy(f.owner, 'never');
        f.host.ctx.approval.setPolicy(f.owner, 'ask');
      }
      if (change === 'abort') controller.abort();
    };
    await assert.rejects(f.dispatch({}, undefined, change, controller.signal));
    assert.deepEqual(f.methods, ['initialize', 'session/new', 'session/set_config_option']);
    assert.deepEqual(f.prompts, []);
    await f.checkStorage();
  }
});

test('live version, image declaration, exact session model and read-back are all mandatory with no text fallback', async t => {
  const f = await fixture(t);
  for (const mode of ['version', 'undeclared', 'not-listed', 'switch', 'ambiguous', 'drift']) {
    f.controls.mode = mode;
    await assert.rejects(f.dispatch(), /opencode_handshake|opencode_model/);
  }
  assert.equal(f.requests.length, 6);
  assert.equal(f.methods.filter(m => m === 'session/set_config_option').length, 3);
  assert.deepEqual(f.prompts, []);
  for (const run of f.tools.tracker.list()) assert.equal(run.evidence?.openCodeGrant, undefined);
  await f.checkStorage();
});

test('split image and path echoes, tool calls and provider errors never become answers or stored diagnostics', async t => {
  const f = await fixture(t);
  for (const mode of ['echo', 'path', 'tool', 'error']) {
    f.controls.mode = mode;
    await assert.rejects(f.dispatch(), /opencode_protocol|opencode_image_scope|opencode_upstream/);
  }
  assert.equal(f.prompts.length, 4);
  for (const run of f.tools.tracker.list()) {
    assert.ok(run.evidence?.openCodeGrant?.imageSent);
    assert.equal(run.phase, 'failed');
    assert.equal(run.threadId, undefined);
    assert.doesNotMatch(JSON.stringify(f.tools.tracker.get(run.runId, true)), leak);
  }
  await f.checkStorage();
});

test('background completion keeps the same grant and cannot accept another image through the queue', async t => {
  const f = await fixture(t);
  const receipt = await f.dispatch({ run_in_background: true });
  assert.equal(receipt.status, 'background');
  await t.waitFor(() => assert.ok(f.tools.tracker.turnResult(receipt.runId, 1)));
  const result = f.tools.tracker.turnResult(receipt.runId, 1)!;
  assert.equal(result.response, f.expected);
  assert.equal(result.evidence?.openCodeGrant?.imageSent, true);
  const queued = await f.tools.queueActionFromUi(receipt.runId, { action: 'enqueue', prompt: 'repeat',
    images: [{ mimeType: 'image/png', dataBase64: 'YWJj' }] });
  assert.equal(queued.ok, false);
  assert.equal(f.prompts.length, 1);
  await f.checkStorage();
});

test('image-only sandbox policy fixes the model and disables tools and auxiliary integrations', () => {
  assert.throws(() => imageConfig(textModel), /opencode_image_model/);
  const config = imageConfig(model);
  assert.equal(config.model, model);
  assert.equal(config.small_model, model);
  for (const agent of Object.values(config.agents)) assert.equal(agent.model, model);
  assert.deepEqual(config.enabled_providers, ['opencode']);
  assert.deepEqual(config.permissions, [{ action: '*', resource: '*', effect: 'deny' }]);
  assert.deepEqual(config.policies.filter(p => p.effect === 'allow'), [{ action: 'provider.use', resource: 'opencode', effect: 'allow' }]);
});

test('dynamic catalog vision declaration stays separate from approved availability across keyless, ACP, and Zen', () => {
  const keylessCatalog = freeMetadataCatalog(
    { id: 'unverified-vl-free', efforts: ['high'], capabilities: { input: ['text', 'image'], tools: true } },
    { id: 'synthetic-pixels-free', efforts: ['low'], capabilities: { input: ['text', 'image'], tools: true } },
  );
  const zenCatalog = freeMetadataCatalog(
    { id: 'unverified-vl-free', efforts: ['high'], capabilities: { input: ['text', 'image'], tools: true } },
    { id: 'synthetic-pixels-free', efforts: ['low'], capabilities: { input: ['text', 'image'], tools: true } },
  );
  const observed = [
    { id: 'opencode/unverified-vl-free', label: 'untrusted', efforts: [], imageInput: true, isDefault: false },
    { id: model, label: 'untrusted', efforts: [], imageInput: false, isDefault: false },
  ];
  const account = { accountId: 'oc-' + 'a'.repeat(32), enabled: true, explicitOnly: true as const, label: 'Zen' };
  const withAcpImage = openCodeInventory(
    { models: observed, keylessCatalog, zenCatalog, declared: { loadSession: true, resume: true, fork: true, httpMcp: true, image: true } },
    [account],
    verifiedImageModel,
  );
  const unverified = withAcpImage.models.find(m => m.id === 'opencode/unverified-vl-free')!;
  assert.equal(unverified.imageInput, false);
  assert.deepEqual(unverified.openCode.declared, { imageInput: true, tools: true });
  const approved = withAcpImage.models.find(m => m.id === model)!;
  assert.equal(approved.imageInput, true);
  assert.deepEqual(approved.openCode.declared, { imageInput: true, tools: true });
  assert.deepEqual(withAcpImage.accounts[0]?.modelCapabilities?.[model], { imageInput: false });

  const withoutAcpImage = openCodeInventory(
    { models: observed, keylessCatalog, zenCatalog, declared: { loadSession: true, resume: true, fork: true, httpMcp: true, image: false } },
    [account],
    verifiedImageModel,
  );
  assert.equal(withoutAcpImage.models.find(m => m.id === model)?.imageInput, false);
});
