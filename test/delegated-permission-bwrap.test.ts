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
    assert.equal(fs.readFileSync(${JSON.stringify(join(worktree, '.env'))}, 'utf8'), 'ROOT_SECRET=1');
    assert.equal(fs.readFileSync(${JSON.stringify(join(worktree, 'packages', 'api', '.env.local'))}, 'utf8'), 'NESTED_SECRET=1');
    assert.equal(fs.readFileSync(${JSON.stringify(join(worktree, 'env-link'))}, 'utf8'), 'ROOT_SECRET=1');
    assertReadOnlyWrite(${JSON.stringify(join(worktree, 'packages', 'api', '.env.local'))});
    assertReadOnlyWrite(${JSON.stringify(join(worktree, 'env-link'))});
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

test('real bwrap leaves host ~/.codex visible in restricted mode (Plan B) and unmasks host credentials under hostFullAccess while keeping read-only write boundary and plugin account isolation', { skip: !bwrapUsable }, t => {
  const base = mkdtempSync(join(process.cwd(), '.bwrap-full-access-test-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const fakeHome = join(base, 'home');
  const stateDir = join(fakeHome, '.dsh', 'storages', 'octopus');
  const codexSessions = join(fakeHome, '.codex', 'sessions');
  const hostSsh = join(fakeHome, '.ssh');
  const managedCodexAcct = join(stateDir, 'codex-accounts', 'acct-1');
  const worktree = join(base, 'worktree');
  for (const dir of [codexSessions, hostSsh, managedCodexAcct, worktree]) {
    mkdirSync(dir, { recursive: true });
  }
  const sessionFile = join(codexSessions, 'rollout.jsonl');
  const sshFile = join(hostSsh, 'id_ed25519');
  const managedFile = join(managedCodexAcct, 'auth.json');
  const envFile = join(worktree, '.env');
  writeFileSync(sessionFile, 'SESSION_DATA');
  writeFileSync(sshFile, 'HOST_SSH_DATA');
  writeFileSync(managedFile, 'MANAGED_SECRET');
  writeFileSync(envFile, 'ENV_SECRET=1');

  // 1) Restricted mode (Plan B): ~/.codex is visible, while ~/.ssh, .env, and managed codex-accounts remain masked.
  const restrictedMasks = buildDelegatedBwrapMaskArgs({
    workspaceRoot: worktree,
    mode: 'read-only',
    stateDir,
    hostHome: fakeHome,
    executablePath: process.execPath,
    privateTmpRoot: '/tmp',
  });
  const restrictedScript = `
    import fs from 'node:fs';
    import assert from 'node:assert/strict';
    assert.equal(fs.readFileSync(${JSON.stringify(sessionFile)}, 'utf8'), 'SESSION_DATA');
    assert.deepEqual(fs.readdirSync(${JSON.stringify(hostSsh)}), []);
    assert.deepEqual(fs.readdirSync(${JSON.stringify(join(stateDir, 'codex-accounts'))}), []);
    assert.equal(fs.readFileSync(${JSON.stringify(envFile)}, 'utf8'), 'ENV_SECRET=1');
    assert.throws(() => fs.writeFileSync(${JSON.stringify(envFile)}, 'x'), err => ['EROFS', 'EACCES'].includes(err.code));
    assert.throws(() => fs.writeFileSync(${JSON.stringify(join(worktree, 'w.txt'))}, 'x'), err => ['EROFS', 'EACCES'].includes(err.code));
    console.log('RESTRICTED_PLAN_B_OK');
  `;
  const r1 = spawnSync(
    'bwrap',
    ['--ro-bind', '/', '/', '--dev', '/dev', '--tmpfs', '/tmp', ...restrictedMasks, '--chdir', worktree, '--', process.execPath, '--input-type=module', '-e', restrictedScript],
    { encoding: 'utf8' },
  );
  assert.equal(r1.status, 0, r1.stderr || r1.stdout);
  assert.match(r1.stdout, /RESTRICTED_PLAN_B_OK/);

  // 2) Full-access mode (hostFullAccess: true): host ~/.codex, ~/.ssh, and .env are all readable,
  // while the read-only write boundary and plugin-managed codex-accounts isolation stay kernel-enforced.
  const fullAccessMasks = buildDelegatedBwrapMaskArgs({
    workspaceRoot: worktree,
    mode: 'read-only',
    stateDir,
    hostHome: fakeHome,
    executablePath: process.execPath,
    privateTmpRoot: '/tmp',
    hostFullAccess: true,
  });
  const fullAccessScript = `
    import fs from 'node:fs';
    import assert from 'node:assert/strict';
    assert.equal(fs.readFileSync(${JSON.stringify(sessionFile)}, 'utf8'), 'SESSION_DATA');
    assert.equal(fs.readFileSync(${JSON.stringify(sshFile)}, 'utf8'), 'HOST_SSH_DATA');
    assert.equal(fs.readFileSync(${JSON.stringify(envFile)}, 'utf8'), 'ENV_SECRET=1');
    assert.deepEqual(fs.readdirSync(${JSON.stringify(join(stateDir, 'codex-accounts'))}), []);
    assert.throws(() => fs.writeFileSync(${JSON.stringify(join(worktree, 'w.txt'))}, 'x'), err => ['EROFS', 'EACCES'].includes(err.code));
    console.log('FULL_ACCESS_BWRAP_OK');
  `;
  const r2 = spawnSync(
    'bwrap',
    ['--ro-bind', '/', '/', '--dev', '/dev', '--tmpfs', '/tmp', ...fullAccessMasks, '--chdir', worktree, '--', process.execPath, '--input-type=module', '-e', fullAccessScript],
    { encoding: 'utf8' },
  );
  assert.equal(r2.status, 0, r2.stderr || r2.stdout);
  assert.match(r2.stdout, /FULL_ACCESS_BWRAP_OK/);
});
