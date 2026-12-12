import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test, { type TestContext } from 'node:test';
import { checkFinalDirectory, failedTestName, finalSandboxArgs, type BaselineCache, type CheckRunner } from '../src/adapter/dsh/final-code-checks.ts';
import { parseLocalAgentsConfig, WORKTREE_CHECK_DEFAULTS } from '../src/core/local-agents.ts';

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'final-checks-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const candidate = join(root, 'candidate'), baseline = join(root, 'baseline'), repo = join(root, 'repo');
  const manifest = JSON.stringify({ scripts: { test: 'node test.cjs', build: 'node build.cjs', typecheck: 'node typecheck.cjs' } });
  for (const path of [candidate, baseline, repo]) {
    mkdirSync(path);
    writeFileSync(join(path, 'package.json'), manifest);
  }
  mkdirSync(join(repo, 'node_modules'));
  return { candidate, baseline, repo, signal: new AbortController().signal };
}

test('script and total check limits fall back independently without persisting missing options', async t => {
  const { candidate, repo, signal } = fixture(t);
  const defaults = parseLocalAgentsConfig({});
  assert.deepEqual(WORKTREE_CHECK_DEFAULTS, { worktreeCheckTimeoutSeconds: 600, worktreeCheckBudgetSeconds: 3600 });
  for (const key of Object.keys(WORKTREE_CHECK_DEFAULTS)) assert.ok(!Object.hasOwn(defaults, key));
  t.mock.method(performance, 'now', () => 0);
  for (const [options, expectedMs] of [
    [{}, 600_000],
    [{ timeoutSeconds: 7200 }, 3_600_000],
    [{ budgetSeconds: 12 }, 12_000],
    [{ budgetSeconds: 12, timeoutSeconds: 7 }, 7_000],
  ] as const) {
    const limits: number[] = [];
    await checkFinalDirectory(candidate, repo, 'head', signal, async () => assert.fail(), {
      ...options,
      run: async (_path, _args, _name, _signal, limit) => {
        limits.push(limit);
        return { status: 'passed', output: '' };
      },
    });
    assert.deepEqual(limits, [expectedMs, expectedMs, expectedMs]);
  }
});

test('one mount plan survives all three npm scripts and recognizes an empty mount point on retry', async t => {
  const { candidate, repo, signal } = fixture(t);
  const plans: string[][] = [];
  const results = await checkFinalDirectory(candidate, repo, 'head', signal, async () => assert.fail(), {
    run: async (path, args, _name, _signal, limit) => {
      plans.push(args);
      assert.equal(limit, 600_000);
      if (plans.length === 1) mkdirSync(join(path, 'node_modules'));
      return { status: 'passed', output: '' };
    },
  });
  assert.deepEqual(results.map(r => r.script), ['typecheck', 'build', 'test']);
  assert.ok(plans.every(args => args === plans[0] && args.includes('/project/node_modules')));
  assert.ok(finalSandboxArgs(candidate, repo).includes('/project/node_modules'));
  assert.ok(plans[0]!.includes('/var/tmp') && plans[0]!.includes('TMPDIR'));
  writeFileSync(join(candidate, 'node_modules', 'own-module'), 'candidate dependency');
  assert.ok(!finalSandboxArgs(candidate, repo).includes('/project/node_modules'));
});

test('production sandbox shares read-only dependencies across commands and builds before testing', async t => {
  const { candidate, repo, signal } = fixture(t);
  writeFileSync(join(repo, 'node_modules', 'fixture.cjs'), 'module.exports = 42');
  const common = "require('node:assert/strict').equal(require('./node_modules/fixture.cjs'),42);\n";
  writeFileSync(join(candidate, 'typecheck.cjs'), common + "require('node:assert/strict').equal(process.env.TMPDIR,'/tmp')");
  writeFileSync(join(candidate, 'build.cjs'), common + "require('node:fs').writeFileSync('built','yes')");
  writeFileSync(join(candidate, 'test.cjs'), common + "require('node:fs').mkdtempSync('/var/tmp/check-');require('node:fs').accessSync('built')");
  const results = await checkFinalDirectory(candidate, repo, 'head', signal, async () => {});
  if (results.every(r => r.reason === 'sandbox_unavailable') &&
      /No permissions to create new namespace|Creating new namespace failed|ENOENT/.test(results[0]!.output)) {
    t.skip(results[0]!.output);
    return;
  }
  assert.deepEqual(results.map(r => r.status), ['passed', 'passed', 'passed'], JSON.stringify(results));
});

test('baseline uses its own build products and caches stable results by repository and pinned target', async t => {
  const { candidate, baseline, repo, signal } = fixture(t);
  const cache: BaselineCache = new Map();
  const history: string[] = [];
  const run: CheckRunner = async (path, args, name) => {
    assert.ok(args.includes('/project/node_modules'));
    if (path === baseline) history.push(name);
    if (name !== 'test') return { status: 'passed', output: name };
    return { status: 'failed', output: 'test output', failures: path === baseline ? ['old'] : ['old', 'new'] };
  };
  const baselineRun = (fn: (path: string) => Promise<void>) => fn(baseline);
  for (const head of ['abc', 'abc', 'def']) {
    const checks = await checkFinalDirectory(candidate, repo, head, signal, baselineRun, { run, cache });
    assert.deepEqual(checks[2]?.newFailures, ['new']);
    assert.equal(checks[2]?.status, 'regression');
  }
  assert.deepEqual(history, ['typecheck', 'build', 'test', 'typecheck', 'build', 'test']);
});

test('opaque failures on both checkouts request a spot check; cancellation still interrupts verification', async t => {
  const { candidate, baseline, repo, signal } = fixture(t);
  const checks = await checkFinalDirectory(candidate, repo, 'abc', signal, fn => fn(baseline), {
    run: async () => ({ status: 'failed', output: 'exit code 1' }),
  });
  assert.ok(checks.every(c => c.reason === 'inconclusive' && c.status === 'unverified'));
  await assert.rejects(checkFinalDirectory(candidate, repo, 'abc', AbortSignal.abort(), fn => fn(baseline)), /aborted/i);
});

test('the candidate and baseline share one deadline and configuration rejects unbounded timeouts', async t => {
  const { candidate, repo, signal } = fixture(t);
  let calls = 0;
  const results = await checkFinalDirectory(candidate, repo, 'head', signal, async () => assert.fail(), {
    budgetSeconds: 1, timeoutSeconds: 1, run: async (_path, _args, _name, _signal, limit) => {
      calls++;
      assert.ok(limit > 0 && limit <= 1000);
      await new Promise(resolve => setTimeout(resolve, limit + 20));
      return { status: 'timeout', output: '' };
    },
  });
  assert.equal(calls, 1);
  assert.deepEqual(results.map(c => c.reason), ['timeout', 'budget_exhausted', 'budget_exhausted']);
  for (const field of ['worktreeCheckBudgetSeconds', 'worktreeCheckTimeoutSeconds']) {
    assert.equal(parseLocalAgentsConfig({ [field]: 234 })[field as 'worktreeCheckBudgetSeconds'], 234);
    for (const bad of [0, 7201, 3.5, '600']) assert.throws(() => parseLocalAgentsConfig({ [field]: bad }));
  }
});

test('TAP and node spec failure identities exclude timing, color and skip directives', () => {
  assert.equal(failedTestName('  not ok 12 - should persist rows'), 'should persist rows');
  assert.equal(failedTestName('✖ test/io.test.ts (121.442ms)'), 'test/io.test.ts');
  assert.equal(failedTestName('\x1b[31m✖ should persist rows (0.01s)\x1b[39m'), 'should persist rows');
  for (const line of ['✖ failing tests:', 'not ok 1 - expected failure # TODO fix', 'ok 1 - fine', 'ℹ fail 2'])
    assert.equal(failedTestName(line), undefined);
});

test('a transient baseline timeout is unverified and is retried for the same pinned commit', async t => {
  const { candidate, baseline, repo, signal } = fixture(t);
  const cache: BaselineCache = new Map();
  let available = false;
  const run: CheckRunner = async (path, _args, script) => {
    if (script !== 'test') return { status: 'passed', output: '' };
    if (path === candidate) return { status: 'failed', output: 'candidate failed' };
    return { status: available ? 'passed' : 'timeout', output: 'baseline' };
  };
  const verify = () => checkFinalDirectory(candidate, repo, 'same-head', signal, fn => fn(baseline), { cache, run });
  assert.equal((await verify()).at(-1)?.reason, 'timeout');
  available = true;
  assert.equal((await verify()).at(-1)?.reason, 'baseline_passed');
});
