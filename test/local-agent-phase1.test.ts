import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import {
  buildConflictResolutionPrompt,
  formatDiffAnnotationsPrompt,
  parseUnifiedDiff,
} from '../src/core/diff-annotations.ts';
import {
  normalizeWorktreeRelativePath,
  parseLocalAgentsConfig,
} from '../src/core/local-agents.ts';
import { envForLocalAgent } from '../src/adapter/dsh/local-agent-discovery.ts';
import { localAgentMergeRoute } from '../src/adapter/dsh/local-agent-tracker.ts';
import {
  createLocalAgentWorktree,
  discardLocalAgentWorktree,
  getLocalAgentWorktreeDiff,
  mergeLocalAgentWorktree,
  type WorktreeMergeOptions,
} from '../src/adapter/dsh/local-agent-worktree.ts';

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function createTempRepo(): { dir: string; worktreeBase: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'dtr-phase1-'));
  const repo = join(root, 'repo');
  const worktreeBase = join(root, 'worktrees');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'main']);
  git(repo, ['config', 'user.name', 'Test User']);
  git(repo, ['config', 'user.email', 'test@example.com']);
  writeFileSync(join(repo, '.gitignore'), '.env\n.env.local\n.cache/\nsetup-marker.txt\n');
  writeFileSync(join(repo, 'app.txt'), 'line 1\nline 2\nline 3\n');
  git(repo, ['add', '.']);
  git(repo, ['commit', '-m', 'initial commit']);
  return {
    dir: repo,
    worktreeBase,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

describe('phase 1: diff annotations & conflict prompt', () => {
  test('parseUnifiedDiff tracks exact old/new line numbers across files and hunks', () => {
    const sample = [
      'diff --git a/src/foo.ts b/src/foo.ts',
      'index 1111111..2222222 100644',
      '--- a/src/foo.ts',
      '+++ b/src/foo.ts',
      '@@ -10,3 +10,4 @@',
      ' const a = 1;',
      '-const b = 2;',
      '+const b = 3;',
      '+const c = 4;',
      ' export { a, b };',
      'diff --git a/README.md b/README.md',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/README.md',
      '@@ -0,0 +1,2 @@',
      '+# Hello',
      '+World',
    ].join('\n');

    const files = parseUnifiedDiff(sample);
    assert.equal(files.length, 2);
    assert.equal(files[0]!.path, 'src/foo.ts');
    const fooAnnotatable = files[0]!.lines.filter(l => l.annotatable);
    assert.deepEqual(
      fooAnnotatable.map(l => ({ kind: l.kind, oldLine: l.oldLine, newLine: l.newLine })),
      [
        { kind: 'ctx', oldLine: 10, newLine: 10 },
        { kind: 'del', oldLine: 11, newLine: undefined },
        { kind: 'add', oldLine: undefined, newLine: 11 },
        { kind: 'add', oldLine: undefined, newLine: 12 },
        { kind: 'ctx', oldLine: 12, newLine: 13 },
      ],
    );

    assert.equal(files[1]!.path, 'README.md');
    const readmeAdds = files[1]!.lines.filter(l => l.kind === 'add');
    assert.deepEqual(readmeAdds.map(l => l.newLine), [1, 2]);
  });

  test('formatDiffAnnotationsPrompt groups line-anchored notes cleanly by file', () => {
    const prompt = formatDiffAnnotationsPrompt([
      { id: '1', file: 'src/a.ts', line: 12, side: 'new', code: 'const x = 1;', note: 'Rename x to count' },
      { id: '2', file: 'src/b.ts', line: 4, side: 'old', code: 'legacy()', note: 'Keep fallback behavior' },
      { id: '3', file: 'src/a.ts', line: 20, side: 'new', code: 'return x;', note: 'Handle zero case' },
      { id: '4', file: 'src/a.ts', line: 25, side: 'new', code: 'ignored', note: '   ' },
    ], 'team-router/run-1');

    assert.match(prompt, /team-router\/run-1/);
    assert.match(prompt, /### `src\/a\.ts`/);
    assert.match(prompt, /1\. \*\*line 12\*\* \(`const x = 1;`\): Rename x to count/);
    assert.match(prompt, /2\. \*\*line 20\*\* \(`return x;`\): Handle zero case/);
    assert.match(prompt, /### `src\/b\.ts`/);
    assert.match(prompt, /3\. \*\*old line 4\*\* \(`legacy\(\)`\): Keep fallback behavior/);
    assert.doesNotMatch(prompt, /ignored/);
  });

  test('host-prepared prompt describes file-only resolution and regeneration', () => {
    for (const source of [[], ['app.ts']]) {
      const prompt = buildConflictResolutionPrompt('agent', 'main', undefined, {
        conflicts: { source, generated: ['dist/bundle.js'], onlyGenerated: !source.length },
        conflictMessages: ['Git conflict detail'],
      });
      assert.match(prompt, /Host has already synced/);
      assert.match(prompt, /Do NOT run git merge, git rebase, git commit, or mutate .git metadata/);
      assert.match(prompt, source.length ? /source conflicts first[\s\S]*app.ts/ : /All source files merged cleanly/);
      assert.match(prompt, /project build command[\s\S]*dist\/bundle.js/);
      assert.match(prompt, /Git conflict detail/);
      assert.match(prompt, /no conflict markers remain[\s\S]*typecheck[\s\S]*Merge to main/);
    }
  });
  test('buildConflictResolutionPrompt names both branches and conflict detail', () => {
    const prompt = buildConflictResolutionPrompt('team-router/run-9', 'main', 'CONFLICT (content): Merge conflict in app.txt');
    assert.match(prompt, /team-router\/run-9/);
    assert.match(prompt, /`main`/);
    assert.match(prompt, /CONFLICT \(content\)/);
  });
});

describe('phase 1: config validation & AGY auto-update guard', () => {
  test('normalizeWorktreeRelativePath and parseLocalAgentsConfig validate worktree env options', () => {
    assert.equal(normalizeWorktreeRelativePath('./node_modules/'), 'node_modules');
    assert.equal(normalizeWorktreeRelativePath('apps\\web\\.cache'), 'apps/web/.cache');
    assert.equal(normalizeWorktreeRelativePath('../outside'), undefined);
    assert.equal(normalizeWorktreeRelativePath('/etc/passwd'), undefined);
    assert.equal(normalizeWorktreeRelativePath('.git/hooks'), undefined);
    assert.equal(normalizeWorktreeRelativePath('*.env'), undefined);

    const parsed = parseLocalAgentsConfig({
      priority: 'local-first',
      worktreeSharedDirs: ['./.cache/', 'node_modules', '.cache'],
      worktreeSetupCommand: '  npm ci  ',
    });
    assert.deepEqual(parsed.worktreeSharedDirs, ['.cache', 'node_modules']);
    assert.equal(parsed.worktreeSetupCommand, 'npm ci');

    assert.throws(() => parseLocalAgentsConfig({ worktreeSharedDirs: ['../secret'] }), /safe repository-relative path/);
  });

  test('envForLocalAgent disables AGY auto-update without altering Codex env', () => {
    const agyEnv = envForLocalAgent('agy', '/usr/local/bin/agy', { PATH: '/usr/bin' });
    assert.equal(agyEnv.AGY_CLI_DISABLE_AUTO_UPDATE, 'true');

    const codexEnv = envForLocalAgent('codex', '/usr/local/bin/codex', { PATH: '/usr/bin' });
    assert.equal(codexEnv.AGY_CLI_DISABLE_AUTO_UPDATE, undefined);
  });
});

describe('phase 1: worktree env prep, squash merge & conflict rollback', () => {
  test('copies .worktreeinclude gitignored files, links shared dirs, runs setup command, and keeps them out of diff', async () => {
    const { dir, worktreeBase, cleanup } = createTempRepo();
    try {
      writeFileSync(join(dir, '.env'), 'SECRET_KEY=topsecret\n');
      mkdirSync(join(dir, '.cache'), { recursive: true });
      writeFileSync(join(dir, '.cache', 'warm.bin'), 'cached-data');
      writeFileSync(join(dir, '.worktreeinclude'), [
        '# copy local env files',
        '.env',
        '.cache', // already linked via sharedDirs; should remain symlink and not error
        'app.txt', // tracked (not ignored), must be ignored by copy step
        '../escape.txt', // unsafe, must be ignored
      ].join('\n'));

      const wt = await createLocalAgentWorktree(dir, 'run-env', {
        worktreeBaseDir: worktreeBase,
        sharedDirs: ['.cache'],
        setupCommand: 'echo "$TEAM_ROUTER_ROOT_PATH|$TEAM_ROUTER_WORKTREE_BRANCH" > setup-marker.txt',
      });

      assert.equal(existsSync(join(wt.path, '.env')), true);
      assert.equal(readFileSync(join(wt.path, '.env'), 'utf8'), 'SECRET_KEY=topsecret\n');
      assert.equal(lstatSync(join(wt.path, '.env')).isSymbolicLink(), false);
      assert.equal(lstatSync(join(wt.path, '.cache')).isSymbolicLink(), true);
      assert.equal(readFileSync(join(wt.path, '.cache', 'warm.bin'), 'utf8'), 'cached-data');
      assert.match(readFileSync(join(wt.path, 'setup-marker.txt'), 'utf8'), /team-router\/run-env/);

      assert.deepEqual(wt.setup?.linked, ['.cache']);
      assert.deepEqual(wt.setup?.copied, ['.env']);
      assert.equal(wt.setup?.setupRan, true);
      assert.equal(wt.setup?.warnings, undefined);

      // None of the ignored env files should pollute the diff.
      const diff = await getLocalAgentWorktreeDiff('run-env', wt);
      assert.equal(diff.hasChanges, false);

      await discardLocalAgentWorktree(wt);
    } finally {
      cleanup();
    }
  });

  test('squash merge combines multiple worktree commits into one commit with custom message', async () => {
    const { dir, worktreeBase, cleanup } = createTempRepo();
    try {
      const wt = await createLocalAgentWorktree(dir, 'run-squash', { worktreeBaseDir: worktreeBase });
      writeFileSync(join(wt.path, 'app.txt'), 'line 1\nline 2 edited\nline 3\n');
      git(wt.path, ['add', 'app.txt']);
      git(wt.path, ['commit', '-m', 'wip 1']);
      writeFileSync(join(wt.path, 'extra.txt'), 'brand new file\n');

      const beforeCount = Number(git(dir, ['rev-list', '--count', 'HEAD']));
      const res = await mergeLocalAgentWorktree('run-squash', wt, {
        strategy: 'squash',
        commitMessage: 'feat: apply squashed worktree change',
      });

      assert.equal(res.ok, true);
      assert.equal(res.strategy, 'squash');
      assert.equal(res.filesChanged, 2);
      const afterCount = Number(git(dir, ['rev-list', '--count', 'HEAD']));
      assert.equal(afterCount, beforeCount + 1);
      assert.equal(git(dir, ['log', '-1', '--pretty=%s']), 'feat: apply squashed worktree change');
      assert.equal(readFileSync(join(dir, 'extra.txt'), 'utf8'), 'brand new file\n');
      assert.equal(existsSync(wt.path), false);
    } finally {
      cleanup();
    }
  });

  test('squash merge conflict rolls back cleanly and preserves worktree branch', async () => {
    const { dir, worktreeBase, cleanup } = createTempRepo();
    try {
      const wt = await createLocalAgentWorktree(dir, 'run-conflict', { worktreeBaseDir: worktreeBase });
      writeFileSync(join(wt.path, 'app.txt'), 'worktree change\nline 2\nline 3\n');
      writeFileSync(join(dir, 'app.txt'), 'main change\nline 2\nline 3\n');
      git(dir, ['add', 'app.txt']);
      git(dir, ['commit', '-m', 'conflicting main commit']);

      const res = await mergeLocalAgentWorktree('run-conflict', wt, { strategy: 'squash' });
      assert.equal(res.ok, false);
      assert.equal(res.conflict, true);
      // Main checkout must remain clean and on its own content.
      assert.equal(git(dir, ['status', '--porcelain']), '');
      assert.equal(readFileSync(join(dir, 'app.txt'), 'utf8'), 'main change\nline 2\nline 3\n');
      // Isolated worktree branch is preserved for conflict resolution.
      assert.equal(existsSync(wt.path), true);

      await discardLocalAgentWorktree(wt);
    } finally {
      cleanup();
    }
  });

  test('localAgentMergeRoute forwards strategy and commitMessage options', async () => {
    let seen: { runId: string; options?: WorktreeMergeOptions } | undefined;
    const route = localAgentMergeRoute({
      merge: async (runId, options) => {
        seen = { runId, options };
        return {
          ok: true,
          result: { ok: true, filesChanged: 1, strategy: options?.strategy ?? 'merge', message: 'Merged' },
        };
      },
    });
    const response = await route.fetch(new Request('http://local/api/team-router/local-agents/runs/merge', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ runId: 'r-42', strategy: 'squash', commitMessage: 'fix: tidy patch' }),
    }));
    assert.equal(response.status, 200);
    assert.deepEqual(seen, {
      runId: 'r-42',
      options: { strategy: 'squash', commitMessage: 'fix: tidy patch' },
    });
  });
});
