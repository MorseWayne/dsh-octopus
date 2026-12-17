import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildDelegatedBwrapMaskArgs } from '../src/adapter/engines/agy/runtime/session-cleanup.ts';

const bwrapUsable = process.platform === 'linux' &&
  spawnSync('bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', '--tmpfs', '/tmp', '--', 'true'], { stdio: 'ignore' }).status === 0;

test('buildDelegatedBwrapMaskArgs hides host credentials, sibling accounts, and workspace secrets inside real bwrap', { skip: !bwrapUsable }, t => {
  // Keep fixture beneath process.cwd() so bwrap's private --tmpfs /tmp does not already shadow hostHome or outside.
  const base = mkdtempSync(join(process.cwd(), '.bwrap-mask-test-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const fakeHome = join(base, 'home');
  const activeAcct = join(fakeHome, '.dsh', 'agy-acp', 'accounts', 'acct-active');
  const activeState = join(activeAcct, '.gemini', 'antigravity-cli', 'cache');
  const siblingAcct = join(fakeHome, '.dsh', 'agy-acp', 'accounts', 'acct-other');
  const worktree = join(base, 'worktree');
  const outside = join(base, 'outside');
  const skillDir = join(fakeHome, '.agents', 'skills', 'demo');
  mkdirSync(join(fakeHome, '.ssh'), { recursive: true });
  mkdirSync(activeState, { recursive: true });
  mkdirSync(siblingAcct, { recursive: true });
  mkdirSync(join(worktree, 'packages', 'api'), { recursive: true });
  mkdirSync(outside, { recursive: true });
  mkdirSync(skillDir, { recursive: true });
  writeFileSync(join(fakeHome, '.ssh', 'id_ed25519'), 'SSH_SECRET');
  writeFileSync(join(fakeHome, '.npmrc'), '//registry/:_authToken=NPM_SECRET');
  writeFileSync(join(fakeHome, '.dsh', 'agy-acp', 'accounts.json'), '{"secret":true}');
  writeFileSync(join(activeAcct, 'profile.txt'), 'ACTIVE_OK');
  writeFileSync(join(siblingAcct, 'token.json'), 'SIBLING_SECRET');
  writeFileSync(join(skillDir, 'SKILL.md'), 'SKILL_OK');
  writeFileSync(join(worktree, '.env'), 'ROOT_SECRET=1');
  writeFileSync(join(worktree, 'packages', 'api', '.env.local'), 'NESTED_SECRET=1');
  writeFileSync(join(worktree, '.env.example'), 'EXAMPLE_OK=1');
  writeFileSync(join(worktree, '.git'), 'gitdir: /nonexistent\n');
  symlinkSync(join(worktree, '.env'), join(worktree, 'env-link'));
  writeFileSync(join(outside, 'tracked'), 'OUTSIDE_DATA');

  const masks = buildDelegatedBwrapMaskArgs({
    workspaceRoot: worktree,
    mode: 'workspace-write',
    hostHome: fakeHome,
    activeAccountHome: activeAcct,
    executablePath: process.execPath,
    additionalWritableRoots: [activeState],
    additionalReadRoots: [skillDir],
    privateTmpRoot: '/tmp',
  });
  const probeScript = `
    import fs from 'node:fs';
    import assert from 'node:assert/strict';
    const assertHiddenFile = p => {
      try { assert.equal(fs.readFileSync(p, 'utf8'), ''); }
      catch (err) { assert.ok(['EACCES', 'EPERM', 'ENOENT'].includes(err.code), p + ': ' + err.code); }
    };
    const assertReadOnlyWrite = p => {
      assert.throws(() => fs.writeFileSync(p, 'x'), err => ['EROFS', 'EACCES', 'EPERM'].includes(err.code));
    };
    assert.deepEqual(fs.readdirSync(${JSON.stringify(join(fakeHome, '.ssh'))}), []);
    // Sibling AGY accounts are hidden atomically by container tmpfs (not even account IDs leak).
    assert.deepEqual(fs.readdirSync(${JSON.stringify(join(fakeHome, '.dsh', 'agy-acp', 'accounts'))}), ['acct-active']);
    assert.throws(() => fs.readdirSync(${JSON.stringify(siblingAcct)}), err => err.code === 'ENOENT');
    assertHiddenFile(${JSON.stringify(join(fakeHome, '.npmrc'))});
    assertHiddenFile(${JSON.stringify(join(fakeHome, '.dsh', 'agy-acp', 'accounts.json'))});
    assertHiddenFile(${JSON.stringify(join(worktree, '.env'))});
    assertHiddenFile(${JSON.stringify(join(worktree, 'packages', 'api', '.env.local'))});
    assertHiddenFile(${JSON.stringify(join(worktree, 'env-link'))});
    assert.equal(fs.readFileSync(${JSON.stringify(join(activeAcct, 'profile.txt'))}, 'utf8'), 'ACTIVE_OK');
    assert.equal(fs.readFileSync(${JSON.stringify(join(skillDir, 'SKILL.md'))}, 'utf8'), 'SKILL_OK');
    assert.equal(fs.readFileSync(${JSON.stringify(join(worktree, '.env.example'))}, 'utf8'), 'EXAMPLE_OK=1');
    assert.match(fs.readFileSync(${JSON.stringify(join(worktree, '.git'))}, 'utf8'), /^gitdir:/);
    assertReadOnlyWrite(${JSON.stringify(join(worktree, '.git'))});
    assertReadOnlyWrite(${JSON.stringify(join(worktree, '.env'))});
    assertReadOnlyWrite(${JSON.stringify(join(outside, 'tracked'))});
    assertReadOnlyWrite(${JSON.stringify(join(fakeHome, '.ssh', 'new'))});
    fs.writeFileSync(${JSON.stringify(join(worktree, 'ok.txt'))}, 'WORKTREE_OK');
    fs.writeFileSync(${JSON.stringify(join(activeState, 'state.txt'))}, 'STATE_OK');
    fs.writeFileSync('/tmp/private-probe.txt', 'TMP_OK');
    console.log('KERNEL_MASKS_OK');
  `;
  const run = spawnSync(
    'bwrap',
    ['--ro-bind', '/', '/', '--dev', '/dev', '--tmpfs', '/tmp', '--bind', worktree, worktree, '--bind', activeState, activeState, ...masks, '--chdir', worktree, '--', process.execPath, '--input-type=module', '-e', probeScript],
    { encoding: 'utf8' },
  );
  assert.equal(run.status, 0, run.stderr || run.stdout);
  assert.match(run.stdout, /KERNEL_MASKS_OK/);
});
