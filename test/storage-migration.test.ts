import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { migrateLegacyAgyStorage, migrateLegacyOctopusState } from '../src/adapter/dsh/storage-migration.ts';
import { buildDelegatedBwrapMaskArgs } from '../src/adapter/engines/agy/runtime/session-cleanup.ts';
import { isProtectedExternalReadPath } from '../src/adapter/engines/agy/runtime/permission-manager.ts';

test('migrateLegacyOctopusState moves directory, rewrites v1/v2 and v3 shard paths, and repairs git worktrees', t => {
  const root = mkdtempSync(join(tmpdir(), 'octopus-migrate-state-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const dshHome = join(root, 'dsh');
  const legacyDir = join(dshHome, 'storages', 'team-router');
  const targetDir = join(dshHome, 'storages', 'octopus');
  const repo = join(root, 'repo');
  const oldWt = join(legacyDir, 'worktrees', 'lar-1');
  const newWt = join(targetDir, 'worktrees', 'lar-1');

  mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
  writeFileSync(join(repo, 'README.md'), 'hello\n');
  execFileSync('git', ['add', '.'], { cwd: repo });
  execFileSync('git', ['commit', '-q', '-m', 'init'], { cwd: repo });
  mkdirSync(join(legacyDir, 'worktrees'), { recursive: true });
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'octopus/lar-1', oldWt], { cwd: repo });

  const runsFile = join(legacyDir, 'local-agent-runs.json');
  writeFileSync(runsFile, JSON.stringify({
    version: 2,
    runs: [{ runId: 'lar-1', worktree: { path: oldWt, repoRoot: repo, branch: 'octopus/lar-1' } }],
    turnIndex: { 'lar-1': [{ file: join(legacyDir, 'local-agent-runs.json.turns', 'lar-1', '1.json') }] },
  }));
  const shardsDir = `${runsFile}.runs`;
  mkdirSync(shardsDir, { recursive: true });
  writeFileSync(join(shardsDir, 'shard.json'), JSON.stringify({
    snapshot: { runId: 'lar-1', worktree: { path: oldWt, repoRoot: repo } },
  }));

  assert.equal(migrateLegacyOctopusState(dshHome, targetDir), true);
  assert.equal(existsSync(legacyDir), false);
  assert.equal(existsSync(newWt), true);

  const migratedRuns = JSON.parse(readFileSync(join(targetDir, 'local-agent-runs.json'), 'utf8'));
  assert.equal(migratedRuns.runs[0].worktree.path, newWt);
  assert.equal(migratedRuns.turnIndex['lar-1'][0].file, join(targetDir, 'local-agent-runs.json.turns', 'lar-1', '1.json'));

  const migratedShard = JSON.parse(readFileSync(join(targetDir, 'local-agent-runs.json.runs', 'shard.json'), 'utf8'));
  assert.equal(migratedShard.snapshot.worktree.path, newWt);

  const wtList = execFileSync('git', ['-C', repo, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' });
  assert.ok(wtList.includes(`worktree ${newWt}`));
  assert.equal(execFileSync('git', ['-C', newWt, 'status', '--short'], { encoding: 'utf8' }), '');

  // Second call is a no-op once migrated.
  assert.equal(migrateLegacyOctopusState(dshHome, targetDir), false);
});

test('migrateLegacyAgyStorage moves once, never overwrites existing target, and skips symlinks', t => {
  const root = mkdtempSync(join(tmpdir(), 'octopus-migrate-agy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const legacy = join(root, 'dsh', 'agy-acp');
  const target = join(root, 'dsh', 'storages', 'octopus', 'agy-acp');
  mkdirSync(join(legacy, 'accounts', 'a1'), { recursive: true });
  writeFileSync(join(legacy, 'accounts.json'), '{"accounts":[]}\n');
  writeFileSync(join(legacy, 'accounts', 'a1', 'state.json'), 'ok\n');

  assert.equal(migrateLegacyAgyStorage(legacy, target), true);
  assert.equal(existsSync(legacy), false);
  assert.equal(readFileSync(join(target, 'accounts', 'a1', 'state.json'), 'utf8'), 'ok\n');

  // Never overwrite an already populated target directory.
  mkdirSync(legacy, { recursive: true });
  writeFileSync(join(legacy, 'accounts.json'), '{"stale":true}\n');
  assert.equal(migrateLegacyAgyStorage(legacy, target), false);
  assert.equal(readFileSync(join(target, 'accounts.json'), 'utf8'), '{"accounts":[]}\n');

  // Never follow a symlinked source directory.
  const realDir = join(root, 'real');
  const linkDir = join(root, 'link');
  const linkTarget = join(root, 'link-target');
  mkdirSync(realDir, { recursive: true });
  symlinkSync(realDir, linkDir);
  assert.equal(migrateLegacyAgyStorage(linkDir, linkTarget), false);
  assert.equal(existsSync(linkTarget), false);
});

test('bwrap masks and external read fence cover storages/octopus/agy-acp and custom account storage roots', t => {
  const root = mkdtempSync('/var/tmp/octopus-agy-mask-');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const fakeHome = join(root, 'home');
  const octopusAgy = join(fakeHome, '.dsh', 'storages', 'octopus', 'agy-acp');
  const activeAcct = join(octopusAgy, 'accounts', 'active');
  const siblingAcct = join(octopusAgy, 'accounts', 'sibling');
  const ws = join(root, 'ws');
  mkdirSync(activeAcct, { recursive: true });
  mkdirSync(siblingAcct, { recursive: true });
  mkdirSync(ws, { recursive: true });
  writeFileSync(join(octopusAgy, 'accounts.json'), '{}\n');

  const masks = buildDelegatedBwrapMaskArgs({
    workspaceRoot: ws,
    mode: 'read-only',
    hostHome: fakeHome,
    activeAccountHome: activeAcct,
  });
  assert.ok(masks.includes(join(octopusAgy, 'accounts')));
  assert.ok(masks.includes(activeAcct));
  assert.ok(!masks.includes(siblingAcct));
  assert.ok(masks.includes(join(octopusAgy, 'accounts.json')));

  assert.equal(isProtectedExternalReadPath(join(octopusAgy, 'accounts.json')), true);
  assert.equal(isProtectedExternalReadPath(join(fakeHome, '.dsh', 'agy-acp', 'accounts.json')), true);

  // Explicit non-default agyStorageDir also atomically masks accounts container while re-exposing only activeAcct.
  const customAgy = join(root, 'custom-store');
  const customActive = join(customAgy, 'accounts', 'active');
  const customSibling = join(customAgy, 'accounts', 'sibling');
  mkdirSync(customActive, { recursive: true });
  mkdirSync(customSibling, { recursive: true });
  writeFileSync(join(customAgy, 'config.json'), '{}\n');
  const customMasks = buildDelegatedBwrapMaskArgs({
    workspaceRoot: ws,
    mode: 'read-only',
    hostHome: fakeHome,
    agyStorageDir: customAgy,
    activeAccountHome: customActive,
  });
  assert.ok(customMasks.includes(join(customAgy, 'accounts')));
  assert.ok(customMasks.includes(customActive));
  assert.ok(!customMasks.includes(customSibling));
  assert.ok(customMasks.includes(join(customAgy, 'config.json')));
});
