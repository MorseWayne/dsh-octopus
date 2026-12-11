import assert from 'node:assert/strict';
import { chmod, link, mkdir, mkdtemp, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { resolveConflictText } from '../src/adapter/dsh/resolve-conflict-text.ts';

type Input = Parameters<typeof resolveConflictText>[0];
type Request = { hunks: { id: string; path: string; current: string; incoming: string; base?: string;
  before: string; after: string; atEOF: boolean }[]; task: string; instructions: string };

const onlyLinux = { skip: process.platform !== 'linux' };
const conflict = '<<<<<<< HEAD\na\n=======\nb\n>>>>>>> incoming\n';

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(process.cwd(), '.conflict-text-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cwd = join(dir, 'checkout');
  await mkdir(cwd);
  const path = join(cwd, 'source.ts');
  await writeFile(path, conflict);
  const controller = new AbortController();
  const run = (overrides: Partial<Input> = {}) => resolveConflictText({
    cwd, paths: ['source.ts'], task: 'Preserve compatibility.', signal: controller.signal,
    authorize: () => {}, propose: async request => JSON.stringify((JSON.parse(request) as Request).hunks.map(h => [h.id, 'ok\n'])),
    ...overrides,
  });
  return { dir, cwd, path, run, controller };
}

test('one proposal covers multiple files and diff3, preserving bytes and executable mode', onlyLinux, async t => {
  const { cwd, path, run } = await fixture(t);
  const prefix = '\uFEFF' + 'λ🔑\t \n'.repeat(700);
  const middle = '\tintervening line \r\n';
  const suffix = 'untouched trailing spaces  ';
  const diff3 = '<<<<<<<< ours\r\nα\r\n|||||||| original\r\nbase\r\n========\r\nβ\r\n>>>>>>>> theirs\r\n';
  await writeFile(path, prefix + diff3 + middle + conflict + suffix);
  await chmod(path, 0o755);
  const other = join(cwd, 'other.txt');
  await writeFile(other, conflict.trimEnd());
  const before = await stat(path);
  let calls = 0;
  await run({ paths: ['source.ts', 'other.txt'], propose: async request => {
    calls++;
    const { hunks, task, instructions } = JSON.parse(request) as Request;
    assert.equal(task, 'Preserve compatibility.');
    assert.match(instructions, /\[id, replacementText\]/);
    assert.equal(hunks.length, 3);
    const [h1, h2, h3] = hunks;
    assert.equal(h1!.path, 'source.ts');
    assert.equal(h1!.current, 'α\r\n');
    assert.equal(h1!.base, 'base\r\n');
    assert.equal(h1!.incoming, 'β\r\n');
    assert.ok(h1!.before.length <= 512);
    assert.equal(h1!.after, middle);
    assert.equal(h2!.before, middle);
    assert.equal(h2!.after, suffix);
    assert.equal(h3!.atEOF, true);
    assert.equal(new Set(hunks.map(h => h.id)).size, 3);
    return JSON.stringify([[h3!.id, 'no trailing LF'], [h2!.id, ''], [h1!.id, 'α\nβ\n']]);
  } });
  assert.equal(calls, 1);
  assert.deepEqual(await readFile(path), Buffer.from(prefix + 'α\r\nβ\r\n' + middle + suffix));
  assert.equal(await readFile(other, 'utf8'), 'no trailing LF');
  const after = await stat(path);
  assert.equal(after.mode, before.mode);
  assert.equal(after.ino, before.ino);
});

test('BOM immediately before the first marker and a blank line after it survive', onlyLinux, async t => {
  const { path, run } = await fixture(t);
  await writeFile(path, '\uFEFF' + conflict + '\n');
  await run();
  assert.deepEqual(await readFile(path), Buffer.from('\uFEFFok\n\n'));
});

test('unsafe paths, links, sensitive files and absent files never reach the model', onlyLinux, async t => {
  const { dir, cwd, run } = await fixture(t);
  const outside = join(dir, 'outside');
  await mkdir(outside);
  const target = join(outside, 'source.ts');
  await writeFile(target, conflict);
  await symlink(target, join(cwd, 'file-link'));
  await symlink(outside, join(cwd, 'dir-link'));
  await link(target, join(cwd, 'hard-link'));
  await writeFile(join(cwd, '.env'), conflict);
  await writeFile(join(cwd, 'token.json'), conflict);
  let calls = 0;
  for (const path of ['../outside/source.ts', target, 'file-link', 'dir-link/source.ts', 'hard-link', '.git/config',
    '.env', 'token.json', 'C:\\secret', './source.ts', 'source.ts\n', '', 'missing', 'unexpected//path']) {
    await assert.rejects(run({ paths: [path], propose: async () => { calls++; return '[]'; } }), /CONFLICT_TEXT_/);
  }
  assert.equal(calls, 0);
  assert.equal(await readFile(target, 'utf8'), conflict);
});

test('rejects invalid encodings, binary data, secrets, large files and unsupported modes', onlyLinux, async t => {
  const { path, run } = await fixture(t);
  let calls = 0;
  const propose = async () => { calls++; return ''; };
  for (const [data, code] of [
    [Buffer.from([0xff, 0xfe]), 'ENCODING'], [Buffer.from('binary\0\n' + conflict), 'ENCODING'],
    [Buffer.from('-----BEGIN PRIVATE KEY-----\n' + conflict), 'SENSITIVE'], [Buffer.alloc(256 * 1024 + 1), 'LIMIT'],
  ] as const) {
    await writeFile(path, data);
    await assert.rejects(run({ propose }), { code: 'CONFLICT_TEXT_' + code });
  }
  await writeFile(path, conflict);
  await chmod(path, 0o444);
  await assert.rejects(run({ propose }), { code: 'CONFLICT_TEXT_UNSAFE_FILE' });
  assert.equal(calls, 0);
});

test('rejects malformed, nested, orphan, mixed-width and mixed-EOL conflicts', onlyLinux, async t => {
  const { path, run } = await fixture(t);
  let called = false;
  for (const data of ['ordinary\n', conflict + '=======\n', conflict.replace('a\n', conflict),
    conflict.replace('=======', '========'), conflict.replace('a\n', 'a\r\n'),
    conflict.replace('>>>>>>> incoming', ''), conflict.replace('=======', '  ======='),
    conflict.replace('=======', '======= trailing')]) {
    await writeFile(path, data);
    await assert.rejects(run({ propose: async () => { called = true; return ''; } }), { code: 'CONFLICT_TEXT_MARKERS' });
    assert.equal(await readFile(path, 'utf8'), data);
  }
  assert.equal(called, false);
});

test('rejects empty, malformed, incomplete, duplicate, unbound and unsafe replies before writing any file', onlyLinux, async t => {
  const { path, cwd, run } = await fixture(t);
  const other = join(cwd, 'other.ts');
  await writeFile(other, conflict + 'persistent suffix');
  const cases: ((a: string, b: string) => unknown)[] = [
    () => '', () => '[]', () => '[', () => 'null', () => '```json\n[]\n```',
    a => [[a, 'ok\n']], a => [[a, 'ok\n'], [a, 'ok\n']],
    a => [[a, 'ok\n'], ['../outside', 'text']], (a, b) => [[a, 'ok\n'], [b, 3]],
    (a, b) => [[a, 'ok\n'], [b, 'a\n', 'path']], (a, b) => [[a, 'ok\n'], [b, 'line fusion']],
    (a, b) => [[a, 'ok\n'], [b, '\ud800\n']], (a, b) => [[a, 'ok\n'], [b, 'a\0b\n']],
    (a, b) => [[a, 'ok\n'], [b, 'a\r\nb\n']], (a, b) => [[a, 'ok\n'], [b, '<<<<<<< label\n']],
    (a, b) => [[a, 'ok\n'], { id: b, path: '../outside', text: 'bad' }],
  ];
  for (const reply of cases) {
    await assert.rejects(run({ paths: ['source.ts', 'other.ts'], propose: async request => {
      const { hunks } = JSON.parse(request) as Request;
      const value = reply(hunks[0]!.id, hunks[1]!.id);
      return typeof value === 'string' ? value : JSON.stringify(value);
    } }), /CONFLICT_TEXT_(REPLY|MARKERS|ENCODING)/);
    assert.equal(await readFile(path, 'utf8'), conflict);
    assert.equal(await readFile(other, 'utf8'), conflict + 'persistent suffix');
  }
});

test('a changed second input prevents applying the first replacement', onlyLinux, async t => {
  const { cwd, path, run } = await fixture(t);
  const other = join(cwd, 'other.ts');
  for (const swap of [false, true]) {
    await writeFile(other, conflict);
    await assert.rejects(run({ paths: ['source.ts', 'other.ts'], propose: async request => {
      if (swap) await rename(other, other + '.original');
      await writeFile(other, swap ? conflict : conflict.replace('HEAD', 'head'));
      return JSON.stringify((JSON.parse(request) as Request).hunks.map(h => [h.id, 'ok\n']));
    } }), { code: 'CONFLICT_TEXT_STALE' });
    assert.equal(await readFile(path, 'utf8'), conflict);
    assert.equal(await readFile(other, 'utf8'), swap ? conflict : conflict.replace('HEAD', 'head'));
  }
});

test('a directory replaced with an external symlink during proposal cannot redirect a write', onlyLinux, async t => {
  const { cwd, dir, run } = await fixture(t);
  const nested = join(cwd, 'src');
  await mkdir(nested);
  await writeFile(join(nested, 'a'), conflict);
  await writeFile(join(dir, 'a'), conflict);
  await assert.rejects(run({ paths: ['src/a'], propose: async request => {
    await rename(nested, nested + '-moved');
    await symlink(dir, nested);
    return JSON.stringify([[JSON.parse(request).hunks[0].id, 'resolved\n']]);
  } }), /CONFLICT_TEXT_/);
  assert.equal(await readFile(join(dir, 'a'), 'utf8'), conflict);
  assert.equal(await readFile(join(nested + '-moved', 'a'), 'utf8'), conflict);
});

test('authorization gates reads, disclosure and apply, and proposal failures preserve the input', onlyLinux, async t => {
  const { run, path } = await fixture(t);
  for (const denyAt of [1, 2, 3]) {
    let grants = 0;
    let proposals = 0;
    await assert.rejects(run({ authorize: async () => { if (++grants === denyAt) throw new Error('expired'); },
      propose: async req => { proposals++; return JSON.stringify([[JSON.parse(req).hunks[0].id, 'changed\n']]); },
    }), { code: 'CONFLICT_TEXT_DENIED' });
    assert.equal(proposals, denyAt === 3 ? 1 : 0);
  }
  await assert.rejects(run({ propose: async () => { throw new Error('transport unavailable'); } }), { code: 'CONFLICT_TEXT_PROPOSAL' });
  assert.equal(await readFile(path, 'utf8'), conflict);
});

test('cancellation releases a pending proposal and prevents subsequent writes', onlyLinux, async t => {
  const { run, path, controller } = await fixture(t);
  let finish!: (reply: string) => void;
  const response = new Promise<string>(r => { finish = r; });
  let reply!: string;
  await assert.rejects(run({ propose: async (request, signal) => {
    assert.equal(signal, controller.signal);
    reply = JSON.stringify([[JSON.parse(request).hunks[0].id, 'changed\n']]);
    controller.abort();
    return response;
  } }), { code: 'CONFLICT_TEXT_ABORTED' });
  finish(reply);
  await assert.rejects(run(), { code: 'CONFLICT_TEXT_ABORTED' });
  assert.equal(await readFile(path, 'utf8'), conflict);
});

test('IDs from an earlier proposal cannot be reused on the same path and content', onlyLinux, async t => {
  const { path, run } = await fixture(t);
  let oldReply = '';
  await run({ propose: async request => {
    oldReply = JSON.stringify([[JSON.parse(request).hunks[0].id, 'old resolution']]);
    return oldReply;
  } });
  await writeFile(path, conflict);
  await assert.rejects(run({ propose: async () => oldReply }), { code: 'CONFLICT_TEXT_REPLY' });
  assert.equal(await readFile(path, 'utf8'), conflict);
});

test('duplicate paths, excess hunks and oversized requests or replies fail closed', onlyLinux, async t => {
  const { path, run } = await fixture(t);
  let calls = 0;
  const propose = async () => { calls++; return ' '; };
  await assert.rejects(run({ paths: ['source.ts', 'source.ts'], propose }), { code: 'CONFLICT_TEXT_INPUT' });
  await writeFile(path, conflict.repeat(65));
  await assert.rejects(run({ propose }), { code: 'CONFLICT_TEXT_LIMIT' });
  const large = conflict.replace('a\n', 'x'.repeat(128 * 1024) + '\n');
  await writeFile(path, large);
  await assert.rejects(run({ propose }), { code: 'CONFLICT_TEXT_LIMIT' });
  assert.equal(calls, 0);
  await writeFile(path, conflict);
  await assert.rejects(run({ propose: async () => ' '.repeat(128 * 1024 + 1) }), { code: 'CONFLICT_TEXT_REPLY' });
  assert.equal(await readFile(path, 'utf8'), conflict);
});

test('replacing the checkout itself invalidates the pinned files', onlyLinux, async t => {
  const { cwd, path, run } = await fixture(t);
  await assert.rejects(run({ propose: async request => {
    await rename(cwd, cwd + '-old');
    await mkdir(cwd);
    await writeFile(path, conflict);
    return JSON.stringify([[JSON.parse(request).hunks[0].id, 'changed']]);
  } }), { code: 'CONFLICT_TEXT_STALE' });
  assert.equal(await readFile(path, 'utf8'), conflict);
  assert.equal(await readFile(join(cwd + '-old', 'source.ts'), 'utf8'), conflict);
});
