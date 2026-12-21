import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs, { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  bindTurnDelegatedContext, openTurnContext, pinTurnMaterials, preflightTurnContext, restoreTurnMaterials,
  type BoundTurnContext, type PinnedMaterials,
} from '../src/adapter/dsh/delegation-context.ts';
import { LocalAgentTurnHistory } from '../src/adapter/dsh/local-agent-turn-history.ts';
import { SessionContextStore } from '../src/adapter/dsh/session-context-store.ts';
import { isWithinAdditionalReadRoots } from '../src/adapter/sandbox/path-policy.ts';

const name = 'spec.md';
const runId = 'lar-0123456789ab';
const tracker = { listWorkingSet: () => [] } as never;

function fixture(t: TestContext) {
  const stateDir = mkdtempSync(join(tmpdir(), 'pinned-material-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const restart = () => new SessionContextStore(stateDir);
  const store = restart();
  const root = store.sessionRootPath('A')!;
  const path = join(root, 'briefs', name);
  const bind = (id = 'A') => bindTurnDelegatedContext(id, tracker, store, { briefs: [name] });
  const open = (bound: BoundTurnContext, mount = true) =>
    openTurnContext(store, bound, mount, process.cwd(), [], [], { stateDir });
  return { stateDir, store, restart, root, path, bind, open };
}

for (const indexed of [false, true]) {
  test(`legacy list, read, binding and rejected preflight leave files untouched (index=${indexed})`, t => {
    const { store, restart, root, path, bind, open } = fixture(t);
    const body = '文'.repeat(7500);
    mkdirSync(join(root, 'briefs'), { recursive: true });
    writeFileSync(path, body + '\n');
    const index = join(root, 'index.json');
    if (indexed) writeFileSync(index, JSON.stringify({
      version: 1, briefs: [{ name, bytes: Buffer.byteLength(body) + 1, version: 3 }],
    }));
    const snapshot = () => readdirSync(root, { recursive: true, encoding: 'utf8' }).sort().map(file => {
      const stat = fs.statSync(join(root, file), { bigint: true });
      return [file, stat.ino, stat.ctimeNs, stat.isFile() && readFileSync(join(root, file), 'utf8')];
    });
    const before = snapshot();
    assert.equal(store.listBriefs('A')[0]!.bytes, Buffer.byteLength(body));
    assert.deepEqual(snapshot(), before);
    const record = store.readBrief('A', name)!;
    assert.deepEqual(snapshot(), before);
    const bound = bind();
    assert.throws(() => preflightTurnContext(bound), /unmounted attachments/);
    assert.throws(() => open(bound, false), /unmounted attachments/);
    const pin = pinTurnMaterials('A', bound)!;
    assert.equal(restoreTurnMaterials('A', restart(), [pin])!.briefs[0]!.instanceId, record.instanceId);
    assert.equal(store.deleteBrief('A', 'absent.md'), false);
    assert.deepEqual(snapshot(), before);

    // Replace the physical instance while retaining the same name, version and bytes.
    const replacement = join(root, 'replacement');
    writeFileSync(replacement, body + '\n');
    fs.renameSync(replacement, path);
    assert.notEqual(restart().readBrief('A', name)!.instanceId, record.instanceId);
    assert.throws(() => restoreTurnMaterials('A', store, [pin]), /revoked/);
    const next = pinTurnMaterials('A', bind())!;
    assert.equal(store.deleteBrief('A', name), true);
    assert.equal(JSON.parse(readFileSync(index, 'utf8')).version, 2);
    store.writeBrief('A', name, body);
    assert.throws(() => restoreTurnMaterials('A', restart(), [next]), /revoked/);
  });
}

test('corrupt optional discovery is omitted only for unreferenced dispatch, direct operations fail closed', t => {
  const { store, root, path, bind, open } = fixture(t);
  mkdirSync(join(root, 'briefs'), { recursive: true });
  writeFileSync(path, 'body\n');
  const index = join(root, 'index.json');
  for (const bad of [
    '{',
    JSON.stringify({ version: 1, briefs: [{ name, bytes: 6 }] }),
    JSON.stringify({ version: 1, briefs: [{ name, version: -1 }] }),
    JSON.stringify({ version: 2, briefs: [], digest: 'damaged' }),
  ]) {
    writeFileSync(index, bad);
    const bare = bindTurnDelegatedContext('A', tracker, store, {});
    assert.equal(bare.directory, undefined);
    preflightTurnContext(bare);
    assert.equal(open(bare).built, undefined);
    assert.throws(() => bind(), /corrupt/);
    assert.throws(() => store.listBriefs('A'), /corrupt/);
    assert.throws(() => store.readBrief('A', name), /corrupt/);
    assert.equal(readFileSync(index, 'utf8'), bad);
  }
});

test('legacy v3 migrates at the old path, stays fixed through v4, and only explicit reselection replaces it', t => {
  const { store, restart, root, path, bind } = fixture(t);
  mkdirSync(join(root, 'briefs'), { recursive: true });
  writeFileSync(path, 'third\n');
  writeFileSync(join(root, 'briefs', 'deleted.md'), 'RESIDUAL');
  writeFileSync(join(root, 'index.json'), JSON.stringify({
    version: 1, briefs: [{ name, title: 'Third', bytes: 5, version: 3, source: 'brief', updatedAt: 12 }],
  }));
  const v3: PinnedMaterials = JSON.parse(JSON.stringify(pinTurnMaterials('A', bind())));
  assert.equal(store.briefFilePath('A', name), path);
  assert.equal(restart().readBrief('A', 'deleted.md'), undefined);
  assert.equal(v3.briefs[0]!.version, 3);
  assert.equal(restart().readBrief('A', name)!.instanceId, v3.briefs[0]!.instanceId);
  assert.equal('instanceId' in store.listBriefs('A')[0]!, false);
  restart().writeBrief('A', name, 'fourth');
  const current = bindTurnDelegatedContext('A', tracker, store, {
    context: 'inline-current', focusFiles: ['src/a.ts'], briefs: [name],
    owner: { session: { deriveMessages: () => [{ role: 'assistant', content: [{ type: 'text', text: 'private-parent' }] }] } },
  });
  const v4 = pinTurnMaterials('A', current)!;
  assert.equal(v4.briefs[0]!.instanceId, v3.briefs[0]!.instanceId);
  assert.equal(v4.briefs[0]!.version, 4);
  assert.doesNotMatch(JSON.stringify(v4), /inline-current|private-parent|directory|mountedPath/);
  assert.equal(restoreTurnMaterials('A', restart(), [v3])!.briefs[0]!.content, 'third');
  const merged = restoreTurnMaterials('A', store, [v3], current)!;
  assert.deepEqual(merged, current);
  assert.deepEqual(restoreTurnMaterials('A', store, [v3, v4])!.briefs, current.briefs);
  assert.equal(restoreTurnMaterials('A', store, [v4, v3])!.briefs[0]!.version, 3);
  const damaged = { ...v3, briefs: [{ ...v3.briefs[0]!, content: 'other' }] };
  assert.throws(() => restoreTurnMaterials('A', store, [damaged]), /digest/);
  store.writeBrief('B', name, 'third');
  assert.throws(() => restoreTurnMaterials('B', store, [v3]), /session/);
  assert.throws(() => restoreTurnMaterials('B', store, [{ ...v3, sessionId: 'B' }]), /digest/);
  assert.throws(() => pinTurnMaterials('B', current), /session/);
  assert.throws(() => restoreTurnMaterials('B', store, [], current), /session/);
});

test('directory-only records receive stable identities and raw or stale mount fields are not inherited', t => {
  const { store, restart, root, path, bind } = fixture(t);
  mkdirSync(join(root, 'briefs'), { recursive: true });
  writeFileSync(path, 'legacy sk-sensitive-12345678900000');
  const pinned = pinTurnMaterials('A', bind())!;
  assert.equal(pinned.briefs[0]!.version, 1);
  assert.match(pinned.briefs[0]!.content, /REDACTED/);
  assert.doesNotMatch(JSON.stringify(pinned), /sk-sensitive/);
  const raw = { ...pinned, raw: 'PRIVATE', briefs: [{ ...pinned.briefs[0]!, raw: 'PRIVATE', mountedPath: path }] };
  const recovered = restoreTurnMaterials('A', restart(), [raw])!;
  assert.deepEqual(pinTurnMaterials('A', recovered), pinned);
  assert.doesNotMatch(JSON.stringify(recovered), /PRIVATE|mountedPath/);
  assert.throws(() => restoreTurnMaterials('A', store, [{ sessionId: 'A', briefs: [], runs: [] }]), /corrupt/);
});

test('same name, text and version cannot restore a revoked instance, even through a stale store', t => {
  const { store, restart, path, bind, open } = fixture(t);
  store.writeBrief('A', name, 'same');
  const first = bind();
  const pinned = pinTurnMaterials('A', first)!;
  assert.equal(restart().deleteBrief('A', name), true);
  writeFileSync(path, 'same\n');
  assert.equal(store.readBrief('A', name), undefined);
  assert.equal(restart().briefFilePath('A', name), undefined);
  assert.throws(() => open(first), /revoked/);
  restart().writeBrief('A', name, 'same');
  const second = bind();
  assert.equal(second.briefs[0]!.version, first.briefs[0]!.version);
  assert.notEqual(second.briefs[0]!.instanceId, first.briefs[0]!.instanceId);
  assert.throws(() => open(first, false), /revoked/);
  assert.throws(() => restoreTurnMaterials('A', restart(), [pinned]), /revoked/);
  assert.deepEqual(restoreTurnMaterials('A', store, [pinned], second), second);
});

test('physical delete failure is reported after durable revocation, without rediscovery on restart', t => {
  const { store, restart, root, path, bind } = fixture(t);
  store.writeBrief('A', name, 'old');
  const pinned = pinTurnMaterials('A', bind())!;
  rmSync(path);
  mkdirSync(path);
  assert.throws(() => store.deleteBrief('A', name), /revoked.*physical deletion failed/);
  rmSync(path, { recursive: true });
  writeFileSync(path, 'old\n');
  assert.deepEqual(restart().listBriefs('A'), []);
  assert.throws(() => restoreTurnMaterials('A', restart(), [pinned]), /revoked/);
  rmSync(join(root, 'index.json'));
  assert.throws(() => restart().readBrief('A', name), /missing|corrupt/);
});

test('body and manifest commit failures preserve the previous version and authorization', t => {
  const { store, restart, path, root, bind } = fixture(t);
  store.writeBrief('A', name, 'initial');
  const first = bind();
  const original = fs.renameSync;
  let failure = path;
  const mock = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (to === failure) throw new Error('injected disk failure');
    original(from, to);
  });
  syncBuiltinESMExports();
  try {
    for (failure of [path, join(root, 'index.json')]) {
      assert.throws(() => store.writeBrief('A', name, 'uncommitted'), /disk failure/);
      assert.deepEqual(bind(), first);
      assert.equal(restart().readBrief('A', name)!.content, 'initial');
    }
    assert.throws(() => store.deleteBrief('A', name), /disk failure/);
    assert.throws(() => store.writeBrief('A', 'new.md', 'orphan'), /disk failure/);
    assert.deepEqual(readdirSync(join(root, 'briefs')), [name]);
    assert.equal(restart().readBrief('A', name)!.version, 1);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
  const next = restart().writeBrief('A', name, 'retry');
  assert.equal(next.version, 2);
  assert.equal(next.instanceId, first.briefs[0]!.instanceId);
});

test('warm and cold checks detect missing files, modified bytes and a corrupt index', t => {
  const { store, restart, root, path, bind, open } = fixture(t);
  store.writeBrief('A', name, 'valid');
  const bound = bind();
  const pin = pinTurnMaterials('A', bound)!;
  writeFileSync(path, 'other\n');
  assert.throws(() => open(bound), /corrupt/);
  assert.throws(() => restoreTurnMaterials('A', restart(), [pin]), /corrupt/);
  rmSync(path);
  assert.throws(() => open(bound), /missing/);
  assert.throws(() => restoreTurnMaterials('A', store, [pin]), /missing/);
  assert.notEqual(store.writeBrief('A', name, 'valid').instanceId, pin.briefs[0]!.instanceId);
  const index = join(root, 'index.json');
  writeFileSync(index, readFileSync(index, 'utf8').replace('"version":1', '"version":5'));
  assert.throws(() => bind(), /corrupt/);
  writeFileSync(index, '{');
  assert.throws(() => restart().listBriefs('A'), /corrupt/);
});

test('t1 evidence survives actual 32-turn eviction without copying private or live fields', t => {
  const { stateDir, store, restart, open } = fixture(t);
  const history = new LocalAgentTurnHistory(runId, join(stateDir, 'history.json'));
  const secret = 'sk-sensitive-12345678900000';
  const taskReport = {
    runId, turn: 1, outcome: 'completed' as const, summary: secret, evidence: ['checked ' + secret],
    changedFiles: ['src/a.ts'], gaps: [secret], raw: 'PRIVATE_RAW',
    tests: { passed: 1, failed: 0, skipped: 0, raw: 'PRIVATE_RAW' },
  };
  history.save({ runId, turn: 1, status: 'completed', taskReport,
    response: 'turn one ' + secret + ' /state/session-context/turn-old/runs/file.md',
    evidence: { approvalPolicy: 'auto', writeBoundary: 'read-only', changedFiles: [], changedFilesTruncated: true } });
  const snapshot = { sessionId: 'A', runId, category: 'deep', description: 'task ' + secret,
    worktree: { branch: 'live-branch', status: 'active' }, evidence: { changedFiles: ['later.ts'] } };
  const source = { getForSession: () => ({ snapshot, archived: true }), listWorkingSet: () => [],
    turnResultForSession: () => ({ result: history.get(1) }) };
  const bound = bindTurnDelegatedContext('A', source as never, store, { contextFromRuns: [{ runId, turn: 1 }] });
  const pinned = pinTurnMaterials('A', bound)!;
  const serialized = JSON.stringify(pinned);
  assert.doesNotMatch(serialized, /sk-sensitive|PRIVATE_RAW|live-branch|later.ts|session-context|worktreeIsolated/);
  assert.deepEqual(pinned.runs[0]!.changedFiles, []);
  assert.equal(pinned.runs[0]!.changedFilesTruncated, true);
  for (let turn = 2; turn <= 33; turn++) history.save({ runId, turn, status: 'completed', response: 'later' });
  history.discardExpired();
  assert.equal(history.get(1), undefined);
  assert.equal(history.index().length, 32);
  const restored = restoreTurnMaterials('A', restart(), [JSON.parse(serialized)])!;
  assert.deepEqual(pinTurnMaterials('A', restored), pinned);
  const view = open(restored);
  try {
    const report = readFileSync(join(view.sessionReadRoot!, 'runs', runId + '-t1.md'), 'utf8');
    assert.match(report, /turn one/);
    assert.doesNotMatch(report, /later|sk-sensitive|PRIVATE_RAW/);
  } finally { view.release?.(); }
  const bad = { ...pinned, runs: [{ ...pinned.runs[0]!, changedFiles: ['fake.ts'] }] };
  assert.throws(() => restoreTurnMaterials('A', store, [bad]), /digest/);
  assert.throws(() => restoreTurnMaterials('B', store, [{ ...pinned, sessionId: 'B' }]), /digest/);
});

test('focus alone is session-scoped, inline and parent context alone are never pinned', () => {
  const store = new SessionContextStore();
  const focus = bindTurnDelegatedContext(undefined, tracker, store, { focusFiles: ['a.ts:2'] });
  const pinned = pinTurnMaterials(undefined, focus)!;
  assert.equal(pinned.sessionId, '');
  assert.deepEqual(restoreTurnMaterials(undefined, store, [pinned]), focus);
  assert.throws(() => restoreTurnMaterials('A', store, [pinned]), /session/);
  assert.throws(() => restoreTurnMaterials(undefined, store, [{ ...pinned, focusFiles: ['../secret'] }]));
  assert.equal(pinTurnMaterials('A', bindTurnDelegatedContext('A', tracker, store, { context: 'inline' })), undefined);
  assert.equal(restoreTurnMaterials(undefined, store, []), undefined);
  store.writeBrief('A', name, 'memory');
  const bound = bindTurnDelegatedContext('A', tracker, store, { briefs: [name] });
  assert.throws(() => pinTurnMaterials(undefined, bound), /session/);
  store.deleteBrief('A', name);
  assert.throws(() => restoreTurnMaterials('A', store, [pinTurnMaterials('A', bound)!]), /revoked/);
});

test('preflight never creates a view, only independent authorized copies are readable, paths cannot escape', t => {
  const { stateDir, store, root, path, bind, open } = fixture(t);
  const body = 'x'.repeat(22000);
  store.writeBrief('A', name, body);
  store.writeBrief('A', 'other.md', 'PRIVATE');
  const bound = bind();
  const container = join(stateDir, 'session-context');
  assert.throws(() => preflightTurnContext(bound), /unmounted attachments/);
  assert.throws(() => preflightTurnContext({ ...bound, briefs: [{ ...bound.briefs[0]!, mountedPath: path }] }),
    /unmounted attachments/);
  assert.deepEqual(readdirSync(container), [root.split('/').at(-1)]);
  for (const unsafe of ['../leak', 'briefs/../other', '/tmp/outside']) {
    assert.throws(() => store.createTurnView(new Map([[unsafe, 'bad']])), /path/);
  }
  assert.throws(() => open({ ...bound, briefs: [{ ...bound.briefs[0]!, name: '../spec.md' }] }));
  assert.throws(() => open({ ...bound, runs: [{ runId: '../../escape', turn: 1, category: '', response: '', description: '' }] }));
  assert.throws(() => openTurnContext(store, bound, true, process.cwd(), [path], [], {}), /read paths/);
  const first = open(bound);
  const second = openTurnContext(store, bound, true, process.cwd(), [], [path, root, container, first.sessionReadRoot!], {});
  try {
    const view = second.sessionReadRoot!;
    const copy = join(view, 'briefs', name);
    assert.deepEqual(second.additionalReadRoots, [view]);
    assert.deepEqual(readdirSync(join(view, 'briefs')), [name]);
    assert.notEqual(fs.statSync(copy).ino, fs.statSync(path).ino);
    const readable = (file: string) => isWithinAdditionalReadRoots(file, process.cwd(), second.additionalReadRoots, stateDir);
    assert.ok(readable(copy));
    assert.ok(!readable(path) && !readable(join(first.sessionReadRoot!, 'briefs', name)));
    symlinkSync(path, join(view, 'alias'));
    assert.equal(readable(join(view, 'alias')), false);
    store.deleteBrief('A', name);
    assert.equal(readFileSync(copy, 'utf8'), body);
    assert.throws(() => open(bound), /revoked/);
  } finally {
    first.release?.();
    second.release?.();
  }
  assert.equal(readdirSync(container).length, 1);
});

test('normal process shutdown reclaims outstanding views without touching a concurrent grant', t => {
  const { store, stateDir } = fixture(t);
  const files = new Map([['briefs/current.md', 'live']]);
  const live = store.createTurnView(files)!;
  const container = join(stateDir, 'session-context');
  const before = readdirSync(container);
  try {
    const moduleUrl = new URL('../src/adapter/dsh/session-context-store.ts', import.meta.url);
    execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { SessionContextStore } from ${JSON.stringify(moduleUrl.href)};
      const store = new SessionContextStore(process.argv[1]);
      for (let i = 0; i < 16; i++) store.createTurnView(new Map([['briefs/orphan.md', 'temporary']]));
    `, stateDir]);
    assert.deepEqual(readdirSync(container), before);
    assert.equal(readFileSync(live.files[0]!, 'utf8'), 'live');
  } finally {
    live.release();
  }
  assert.deepEqual(readdirSync(container), []);
});
