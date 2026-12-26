import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildSafeWorktreeGitBindArgs, createAgentConfinement, resolveLinkedWorktreeGit, resolveSafeWorktreeGitWritableDirs } from '../src/adapter/sandbox/index.ts';
import type { HostSandboxConfine } from '../src/adapter/sandbox/types.ts';
import { isCompatibleDshVersion } from '../src/adapter/dsh/reviewed-coverage.ts';

const bwrapUsable =
  process.platform === 'linux' &&
  spawnSync('bwrap', ['--ro-bind', '/', '/', '--dev', '/dev', '--tmpfs', '/tmp', '--', 'true'], { stdio: 'ignore' })
    .status === 0;

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

test('AgentConfinement Option A: allows safe git commit in linked octopus/* worktree while kernel-locking hooks, config, main, pointer, and credentials', { skip: !bwrapUsable }, async t => {
  const base = mkdtempSync(join(process.cwd(), '.confinement-test-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const fakeHome = join(base, 'home');
  const mainRepo = join(base, 'repo');
  const worktree = join(base, 'wt-run-1');
  const stateDir = join(base, 'state');
  const codexStore = join(stateDir, 'codex-accounts');
  mkdirSync(join(fakeHome, '.ssh'), { recursive: true });
  mkdirSync(mainRepo, { recursive: true });
  mkdirSync(codexStore, { recursive: true });
  writeFileSync(join(fakeHome, '.ssh', 'id_ed25519'), 'SSH_PRIVATE_KEY');
  writeFileSync(join(codexStore, 'auth.json'), '{"token":"CODEX_SECRET"}');

  git(mainRepo, 'init', '-b', 'main');
  writeFileSync(join(mainRepo, 'README.md'), 'hello\n');
  git(mainRepo, 'add', 'README.md');
  git(mainRepo, 'commit', '-m', 'init');
  const initialMainHead = git(mainRepo, 'rev-parse', 'refs/heads/main');

  git(mainRepo, 'worktree', 'add', '-b', 'octopus/run-1', worktree);
  writeFileSync(join(worktree, '.env'), 'SECRET=1\n');
  writeFileSync(join(worktree, '.env.example'), 'EXAMPLE=1\n');

  const layout = resolveLinkedWorktreeGit(worktree);
  assert.ok(layout);
  assert.equal(layout.branch, 'octopus/run-1');

  const confinement = createAgentConfinement({ stateDir });
  assert.equal(confinement.canConfine(), true);

  const probeScript = `
    import fs from 'node:fs';
    import { execFileSync } from 'node:child_process';
    import assert from 'node:assert/strict';

    const expectReadOnly = (fn, label) => {
      assert.throws(fn, err => ['EROFS', 'EACCES', 'EPERM', 'EBUSY'].includes(err.code), label);
    };

    const expectHiddenFile = p => {
      try { assert.equal(fs.readFileSync(p, 'utf8'), ''); }
      catch (err) { assert.ok(['EACCES', 'EPERM', 'ENOENT'].includes(err.code), p + ': ' + err.code); }
    };

    // 1. Developer toolchain is preserved (--ro-bind / /).
    assert.match(execFileSync('git', ['--version'], { encoding: 'utf8' }), /git version/);

    // 2. Host credentials, Codex accounts, and workspace .env are masked.
    assert.deepEqual(fs.readdirSync(${JSON.stringify(join(fakeHome, '.ssh'))}), []);
    assert.deepEqual(fs.readdirSync(${JSON.stringify(codexStore)}), []);
    assert.equal(fs.readFileSync(${JSON.stringify(join(worktree, '.env'))}, 'utf8'), 'SECRET=1\\n');
    expectReadOnly(() => fs.writeFileSync(${JSON.stringify(join(worktree, '.env'))}, 'TAMPERED=1\\n'), 'worktree .env read-only protection');
    assert.equal(fs.readFileSync(${JSON.stringify(join(worktree, '.env.example'))}, 'utf8'), 'EXAMPLE=1\\n');

    // 3. Main repo working tree, .git pointer, config, hooks, and main ref are strictly read-only.
    expectReadOnly(() => fs.writeFileSync(${JSON.stringify(join(mainRepo, 'pwn.txt'))}, 'x'), 'main repo write');
    expectReadOnly(() => fs.writeFileSync(${JSON.stringify(join(worktree, '.git'))}, 'gitdir: /tmp\\n'), 'worktree .git pointer');
    expectReadOnly(() => fs.appendFileSync(${JSON.stringify(join(mainRepo, '.git', 'config'))}, '\\n[core]\\n'), 'main .git/config');
    expectReadOnly(() => fs.writeFileSync(${JSON.stringify(join(mainRepo, '.git', 'hooks', 'pre-commit'))}, '#!/bin/sh\\n'), 'main .git/hooks');
    expectReadOnly(() => fs.writeFileSync(${JSON.stringify(join(mainRepo, '.git', 'refs', 'heads', 'main'))}, '0'.repeat(40) + '\\n'), 'refs/heads/main');

    // 4. Local edits + git add + git commit succeed on octopus/run-1.
    fs.writeFileSync(${JSON.stringify(join(worktree, 'feature.ts'))}, 'export const ok = true;\\n');
    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: 'Agent',
      GIT_AUTHOR_EMAIL: 'agent@example.com',
      GIT_COMMITTER_NAME: 'Agent',
      GIT_COMMITTER_EMAIL: 'agent@example.com',
    };
    execFileSync('git', ['add', 'feature.ts'], { cwd: ${JSON.stringify(worktree)}, env: gitEnv });
    execFileSync('git', ['commit', '-m', 'agent worktree commit'], { cwd: ${JSON.stringify(worktree)}, env: gitEnv });
    console.log('SAFE_COMMIT_OK');
  `;

  const launch = await confinement.prepare(
    [process.execPath, '--input-type=module', '-e', probeScript],
    {
      sessionId: 'test-safe-commit',
      mode: 'workspace-write',
      workspaceRoot: worktree,
      hostHome: fakeHome,
      executablePath: process.execPath,
      gitWritePolicy: 'safe-commit',
    },
  );
  assert.equal(launch.backend, 'bwrap');

  const res = spawnSync(launch.argv[0]!, launch.argv.slice(1), { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.match(res.stdout, /SAFE_COMMIT_OK/);

  // Verify the commit landed ONLY on octopus/run-1 and main was untouched.
  assert.equal(git(mainRepo, 'rev-parse', 'refs/heads/main'), initialMainHead);
  assert.notEqual(git(worktree, 'rev-parse', 'HEAD'), initialMainHead);
  assert.equal(git(worktree, 'log', '-1', '--pretty=%s'), 'agent worktree commit');
  assert.equal(readFileSync(join(worktree, 'feature.ts'), 'utf8'), 'export const ok = true;\n');
});

test('AgentConfinement read-only mode blocks workspace writes and preserves read/tool access', { skip: !bwrapUsable }, async t => {
  const base = mkdtempSync(join(process.cwd(), '.confinement-ro-test-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  writeFileSync(join(base, 'package.json'), '{"name":"demo"}\n');
  writeFileSync(join(base, '.env'), 'SECRET=1\n');

  const confinement = createAgentConfinement();
  const probeScript = `
    import fs from 'node:fs';
    import assert from 'node:assert/strict';
    assert.equal(JSON.parse(fs.readFileSync(${JSON.stringify(join(base, 'package.json'))}, 'utf8')).name, 'demo');
    assert.equal(fs.readFileSync(${JSON.stringify(join(base, '.env'))}, 'utf8'), 'SECRET=1\\n');
    assert.throws(() => fs.writeFileSync(${JSON.stringify(join(base, '.env'))}, 'x'), err => ['EROFS', 'EACCES', 'EPERM'].includes(err.code));
    assert.throws(() => fs.writeFileSync(${JSON.stringify(join(base, 'new.txt'))}, 'x'), err => ['EROFS', 'EACCES', 'EPERM'].includes(err.code));
    console.log('RO_CONFINEMENT_OK');
  `;
  const launch = await confinement.prepare(
    [process.execPath, '--input-type=module', '-e', probeScript],
    {
      sessionId: 'test-ro',
      mode: 'read-only',
      workspaceRoot: base,
      executablePath: process.execPath,
    },
  );
  const res = spawnSync(launch.argv[0]!, launch.argv.slice(1), { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.match(res.stdout, /RO_CONFINEMENT_OK/);
});

test('buildSafeWorktreeGitBindArgs only binds worktree admin, objects, and octopus/* ref namespaces', t => {
  const base = mkdtempSync(join(process.cwd(), '.confinement-git-unit-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const mainRepo = join(base, 'repo');
  const octopusWt = join(base, 'wt-octo');
  const mainBranchWt = join(base, 'wt-feature');
  mkdirSync(mainRepo, { recursive: true });
  git(mainRepo, 'init', '-b', 'main');
  writeFileSync(join(mainRepo, 'README.md'), 'hello\n');
  git(mainRepo, 'add', 'README.md');
  git(mainRepo, 'commit', '-m', 'init');
  git(mainRepo, 'worktree', 'add', '-b', 'octopus/run-42', octopusWt);
  git(mainRepo, 'worktree', 'add', '-b', 'feature-outside', mainBranchWt);

  // Main repo (non-linked worktree) gets no writable git binds.
  assert.deepEqual(buildSafeWorktreeGitBindArgs(mainRepo), []);

  // octopus/* linked worktree gets ro commonDir + writable adminDir, objects, and octopus ref/log namespaces.
  const octoArgs = buildSafeWorktreeGitBindArgs(octopusWt);
  const octoLayout = resolveLinkedWorktreeGit(octopusWt)!;
  assert.equal(octoArgs[0], '--ro-bind');
  assert.equal(octoArgs[1], octoLayout.commonDir);
  assert.ok(octoArgs.includes(octoLayout.adminDir));
  assert.ok(octoArgs.includes(join(octoLayout.commonDir, 'objects')));
  assert.ok(octoArgs.includes(join(octoLayout.commonDir, 'refs', 'heads', 'octopus')));
  assert.ok(!octoArgs.includes(join(octoLayout.commonDir, 'hooks')));
  assert.ok(!octoArgs.includes(join(octoLayout.commonDir, 'config')));
  assert.ok(!octoArgs.includes(join(octoLayout.commonDir, 'refs', 'heads')));

  // Non-octopus/* top-level branch NEVER opens refs/heads/ (which would expose refs/heads/main).
  const featArgs = buildSafeWorktreeGitBindArgs(mainBranchWt);
  const featLayout = resolveLinkedWorktreeGit(mainBranchWt)!;
  assert.ok(featArgs.includes(featLayout.adminDir));
  assert.ok(featArgs.includes(join(featLayout.commonDir, 'objects')));
  assert.ok(!featArgs.includes(join(featLayout.commonDir, 'refs', 'heads')));

  // Shared writable dirs helper (reused by Codex workspaceWrite writableRoots) stays strictly Option A.
  const codexDirs = resolveSafeWorktreeGitWritableDirs(octopusWt);
  assert.ok(codexDirs.includes(octoLayout.adminDir));
  assert.ok(codexDirs.includes(join(octoLayout.commonDir, 'objects')));
  assert.ok(codexDirs.includes(join(octoLayout.commonDir, 'refs', 'heads', 'octopus')));
  assert.ok(!codexDirs.includes(octoLayout.commonDir));
  assert.ok(!codexDirs.includes(join(octoLayout.commonDir, 'hooks')));
  assert.ok(!codexDirs.includes(join(octoLayout.commonDir, 'config')));
});

test('Linux read-only confinement refuses non-bwrap backends and DSH version guard accepts 0.4.x upgrades', async () => {
  if (process.platform === 'linux') {
    const confinement = createAgentConfinement({
      hostSandbox: {
        confine: async (argv) => ({ argv: ['/usr/bin/dsh-landlock', '--', ...argv], enforcement: 'full' }),
      },
    });
    await assert.rejects(
      confinement.prepare(['/usr/bin/true'], {
        sessionId: 's-ro',
        mode: 'read-only',
        workspaceRoot: process.cwd(),
      }),
      /requires Linux bwrap for credential masking/,
    );
  }
  assert.equal(isCompatibleDshVersion('0.4.0-alpha.1'), true);
  assert.equal(isCompatibleDshVersion('0.4.0-alpha.2-invalid'), false);
  assert.equal(isCompatibleDshVersion('0.4.0-alpha.2'), true);
  assert.equal(isCompatibleDshVersion('0.4.0-beta.1'), true);
  assert.equal(isCompatibleDshVersion('0.4.0-rc.1'), true);
  assert.equal(isCompatibleDshVersion('0.4.0'), true);
  assert.equal(isCompatibleDshVersion('0.4.3'), true);
  assert.equal(isCompatibleDshVersion('0.4.0-alpha.0'), false);
  assert.equal(isCompatibleDshVersion('0.3.0-rc.4'), false);
  assert.equal(isCompatibleDshVersion('0.3.0'), false);
  assert.equal(isCompatibleDshVersion('0.5.0'), false);
  assert.equal(isCompatibleDshVersion('0.2.9'), false);
});

test('Seatbelt confinement rejects workspaces inside protected account storage', async t => {
  t.mock.property(process, 'platform', 'darwin');
  const stateDir = mkdtempSync(join(process.cwd(), '.seatbelt-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const workspaceRoot = join(stateDir, 'isolated-homes', 'codex');
  mkdirSync(workspaceRoot, { recursive: true });
  const confinement = createAgentConfinement({
    stateDir,
    hostSandbox: {
      confine: async argv => ({ argv: ['/usr/bin/sandbox-exec', ...argv], enforcement: 'full' }),
    },
  });
  for (const mode of ['read-only', 'workspace-write'] as const) {
    await assert.rejects(confinement.prepare(['agent'], { sessionId: 'child', mode, workspaceRoot }),
      /overlaps protected Codex account storage/);
  }
});

test('confinement resolves the live sandbox on registration, replacement and removal', async t => {
  t.mock.property(process, 'platform', 'darwin');
  let sandbox: HostSandboxConfine | undefined;
  const confinement = createAgentConfinement({ hostSandbox: () => sandbox });
  const spec = { sessionId: 'child', mode: 'read-only' as const, workspaceRoot: process.cwd() };
  assert.equal(confinement.canConfine(), false);
  for (const profile of ['first', 'replacement']) {
    sandbox = {
      confine: async argv => ({ argv: ['/usr/bin/sandbox-exec', '-p', profile, ...argv], enforcement: 'full' }),
    };
    assert.equal(confinement.canConfine(), true);
    const launch = await confinement.prepare(['agent'], spec);
    assert.equal(launch.backend, 'seatbelt');
    assert.deepEqual(launch.argv, ['/usr/bin/sandbox-exec', '-p', profile, 'agent']);
  }
  sandbox = undefined;
  assert.equal(confinement.canConfine(), false);
  await assert.rejects(confinement.prepare(['agent'], spec), /OS confinement unavailable/);
});

test('delegated masks hide inactive isolated homes and standard system credentials without masking host CLI dirs (Plan B) or host files under hostFullAccess', async t => {
  const { buildDelegatedBwrapMaskArgs } = await import('../src/adapter/sandbox/bwrap-masks.ts');
  const { isProtectedExternalReadPath } = await import('../src/adapter/sandbox/path-policy.ts');
  const base = mkdtempSync(join(process.cwd(), '.masks-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const stateDir = join(base, 'state');
  const hostHome = join(base, 'home');
  const workspaceRoot = join(base, 'project');
  const isolated = join(stateDir, 'isolated-homes');
  const sharedOpenCode = join(hostHome, '.local', 'share', 'opencode');
  const hostCodex = join(hostHome, '.codex');
  const hostGemini = join(hostHome, '.gemini');
  const hostClaude = join(hostHome, '.claude');
  const hostSsh = join(hostHome, '.ssh');
  const active = join(isolated, 'opencode', 'data', 'opencode');
  const codex = join(isolated, 'codex');
  for (const dir of [workspaceRoot, active, sharedOpenCode, hostCodex, hostGemini, hostClaude, hostSsh, codex]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(join(workspaceRoot, '.env'), 'SECRET=1\n');
  const options = { stateDir, hostHome, workspaceRoot, mode: 'read-only' as const };
  for (const activeAccountHome of [undefined, sharedOpenCode]) {
    const masks = buildDelegatedBwrapMaskArgs({ ...options, activeAccountHome });
    assert.ok(masks.includes(isolated));
    if (activeAccountHome) assert.ok(!masks.includes(activeAccountHome));
  }
  // Restricted mode (moderate protection): masks plugin-managed isolated homes and ~/.ssh,
  // leaves workspace .env readable by default in read-only mode (and ro-bound in workspace-write mode, unless maskWorkspaceEnv: true),
  // and leaves host CLI directories (~/.codex, ~/.gemini, ~/.claude, ~/.local/share/opencode) unmasked.
  const restrictedMasks = buildDelegatedBwrapMaskArgs({
    ...options,
    activeAccountHome: active,
    additionalWritableRoots: [active],
  });
  assert.ok(restrictedMasks.includes(codex));
  assert.ok(restrictedMasks.includes(hostSsh));
  assert.ok(!restrictedMasks.includes(join(workspaceRoot, '.env')));
  const writableRestrictedMasks = buildDelegatedBwrapMaskArgs({
    ...options,
    mode: 'workspace-write',
    activeAccountHome: active,
    additionalWritableRoots: [active],
  });
  assert.ok(writableRestrictedMasks.includes(join(workspaceRoot, '.env')), 'workspace .env is ro-bound in workspace-write mode');
  const explicitEnvMasks = buildDelegatedBwrapMaskArgs({
    ...options,
    maskWorkspaceEnv: true,
    activeAccountHome: active,
    additionalWritableRoots: [active],
  });
  assert.ok(explicitEnvMasks.includes(join(workspaceRoot, '.env')), 'maskWorkspaceEnv: true explicitly masks workspace .env');
  assert.ok(!restrictedMasks.includes(sharedOpenCode));
  assert.ok(!restrictedMasks.includes(hostCodex));
  assert.ok(!restrictedMasks.includes(hostGemini));
  assert.ok(!restrictedMasks.includes(hostClaude));
  assert.ok(!restrictedMasks.includes(active) && !restrictedMasks.includes(isolated));
  assert.equal(isProtectedExternalReadPath(hostCodex, { stateDir, hostHome }), false);
  assert.equal(isProtectedExternalReadPath(hostGemini, { stateDir, hostHome }), false);
  assert.equal(isProtectedExternalReadPath(hostClaude, { stateDir, hostHome }), false);
  assert.equal(isProtectedExternalReadPath(hostSsh, { stateDir, hostHome }), true);
  assert.equal(isProtectedExternalReadPath(active, stateDir), true);
  assert.equal(isProtectedExternalReadPath(stateDir, stateDir), true);
  assert.throws(() => buildDelegatedBwrapMaskArgs({ ...options, workspaceRoot: codex }));

  // Full-access mode: drops host credential & workspace .env masks while preserving plugin-managed multi-account isolation.
  const fullAccessMasks = buildDelegatedBwrapMaskArgs({
    ...options,
    activeAccountHome: active,
    additionalWritableRoots: [active],
    hostFullAccess: true,
  });
  assert.ok(fullAccessMasks.includes(codex), 'sibling plugin-managed isolated home stays masked under hostFullAccess');
  assert.ok(!fullAccessMasks.includes(hostSsh), 'host ~/.ssh is unmasked under hostFullAccess');
  assert.ok(!fullAccessMasks.includes(join(workspaceRoot, '.env')), 'workspace .env is unmasked under hostFullAccess');
  assert.equal(isProtectedExternalReadPath(hostSsh, { stateDir, hostHome, hostFullAccess: true }), false);
  assert.equal(isProtectedExternalReadPath(active, { stateDir, hostHome, hostFullAccess: true }), true);
  assert.equal(isProtectedExternalReadPath(stateDir, { stateDir, hostHome, hostFullAccess: true }), true);
});

test('ACP worktrees can persist their own sessions while sibling agent databases stay masked', { skip: !bwrapUsable }, async t => {
  const stateDir = mkdtempSync(join(process.cwd(), '.acp-state-'));
  t.after(() => rmSync(stateDir, { recursive: true, force: true }));
  const workspaceRoot = join(stateDir, 'worktrees', 'task');
  const active = join(stateDir, 'acp-agents', 'opencode');
  const sibling = join(stateDir, 'acp-agents', 'goose');
  for (const dir of [workspaceRoot, active, sibling]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(sibling, 'session'), 'private');
  const confinement = createAgentConfinement({ stateDir });
  for (const hostFullAccess of [false, true]) {
    const sandbox = await confinement.prepare(
      ['/bin/sh', '-ec', 'test ! -e "$1/session" && echo ok > "$2/session"', 'fixture', sibling, active],
      { workspaceRoot, mode: 'read-only', activeAccountHome: active, engineWritableRoots: [active],
        sessionId: 'test', hostFullAccess },
      new AbortController().signal,
    );
    execFileSync(sandbox.argv[0]!, sandbox.argv.slice(1), { cwd: sandbox.cwd });
    assert.equal(readFileSync(join(active, 'session'), 'utf8'), 'ok\n');
    assert.equal(readFileSync(join(sibling, 'session'), 'utf8'), 'private');
  }
});
