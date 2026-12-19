import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { AcpClient } from '../src/adapter/acp/client.ts';
import { MultiAccountPool } from '../src/adapter/engines/agy/runtime/account-pool.ts';
import { resolveAccountStorePath } from '../src/adapter/engines/agy/runtime/account-store.ts';
import { resolveConfigStorePath } from '../src/adapter/engines/agy/runtime/config-store.ts';
import { resolveSessionIndexPath } from '../src/adapter/engines/agy/runtime/session-index.ts';
import { AcpSessionPool } from '../src/adapter/engines/agy/runtime/session-pool.ts';
import { resolveUsageStorePath } from '../src/adapter/engines/agy/runtime/usage-store.ts';
import { buildCoordinatorBwrapMaskArgs, buildDelegatedBwrapMaskArgs } from '../src/adapter/sandbox/bwrap-masks.ts';
import { isAncestorOfProtectedRoot, isInsideProtectedRoot, isProtectedExternalReadPath } from '../src/adapter/sandbox/path-policy.ts';
import { resolveConfig } from '../src/core/agy-config.ts';

const stores = {
  ACCOUNTS_PATH: resolveAccountStorePath,
  CONFIG_PATH: resolveConfigStorePath,
  SESSIONS_PATH: resolveSessionIndexPath,
  USAGE_PATH: resolveUsageStorePath,
};

function isolateAgyEnv(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'octopus-agy-env-'));
  const keys = ['TMPDIR', ...[...Object.keys(stores), 'TRACE_SESSION'].flatMap(key =>
    [`DSH_OCTOPUS_AGY_${key}`, `DSH_AGY_ACP_${key}`])];
  const original = new Map(keys.map(key => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of original) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });
  for (const key of keys) delete process.env[key];
  process.env.TMPDIR = root;
  return root;
}

test('AGY stores prioritize explicit paths, Octopus overrides, legacy overrides and existing defaults', t => {
  isolateAgyEnv(t);
  for (const [key, resolvePath] of Object.entries(stores)) {
    const file = key.replace('_PATH', '').toLowerCase() + '.json';
    assert.equal(resolvePath(), join(homedir(), '.dsh', 'agy-acp', file));
    process.env[`DSH_AGY_ACP_${key}`] = ' legacy.json ';
    assert.equal(resolvePath(), resolve('legacy.json'));
    const current = `DSH_OCTOPUS_AGY_${key}`;
    process.env[current] = ' current.json ';
    assert.equal(resolvePath(), resolve('current.json'));
    assert.equal(resolvePath(' explicit.json '), resolve('explicit.json'));
    process.env[current] = 'bad\npath';
    assert.throws(() => resolvePath(), /Invalid/);
    process.env[current] = ' ';
    if (key === 'USAGE_PATH') assert.throws(() => resolvePath(), /Invalid usage store path/);
    else assert.equal(resolvePath(), resolve('legacy.json'));
  }
});

test('both AGY stores remain masked and protected when the Octopus path wins', t => {
  const root = isolateAgyEnv(t);
  const current = join(root, 'current');
  const legacy = join(root, 'legacy');
  const workspaceRoot = join(root, 'workspace');
  mkdirSync(workspaceRoot);
  process.env.DSH_OCTOPUS_AGY_ACCOUNTS_PATH = join(current, 'custom.json');
  process.env.DSH_AGY_ACP_ACCOUNTS_PATH = join(legacy, 'custom.json');
  assert.equal(resolveAccountStorePath(), join(current, 'custom.json'));
  for (const dir of [current, legacy]) {
    const account = join(dir, 'accounts', 'user');
    mkdirSync(account, { recursive: true });
    const file = join(dir, 'custom.json');
    writeFileSync(file, '{}');
    assert.equal(isInsideProtectedRoot(account), true);
    assert.equal(isProtectedExternalReadPath(file, { hostFullAccess: true }), true);
  }
  const delegated = buildDelegatedBwrapMaskArgs({ workspaceRoot, mode: 'read-only', hostHome: root,
    activeAccountHome: join(current, 'accounts', 'user') });
  assert.ok(delegated.includes(join(current, 'custom.json')));
  assert.ok(delegated.includes(join(current, 'accounts')));
  assert.ok(delegated.includes(legacy));
  const coordinator = buildCoordinatorBwrapMaskArgs({ privateRoot: workspaceRoot, executablePath: process.execPath,
    hostHome: root, accountHome: join(current, 'accounts', 'user') });
  for (const dir of [current, legacy]) assert.ok(coordinator.includes(dir));
  assert.equal(isInsideProtectedRoot(workspaceRoot), false);
  assert.equal(isProtectedExternalReadPath(join(root, '.ssh', 'config')), true);
});

test('account file protections follow both symlinks outside their store directories', t => {
  const root = isolateAgyEnv(t);
  const links = join(root, 'links');
  const prefixes = ['DSH_OCTOPUS_AGY', 'DSH_AGY_ACP'];
  mkdirSync(links);
  for (const prefix of prefixes) {
    const dir = join(root, prefix);
    mkdirSync(dir);
    const target = join(dir, 'data.json');
    writeFileSync(target, '{}');
    const link = join(links, prefix);
    symlinkSync(target, link);
    process.env[`${prefix}_ACCOUNTS_PATH`] = link;
  }
  const delegated = buildDelegatedBwrapMaskArgs({ workspaceRoot: root, mode: 'read-only', hostHome: root });
  const coordinator = buildCoordinatorBwrapMaskArgs({ privateRoot: root, executablePath: process.execPath,
    hostHome: root, accountHome: links });
  for (const prefix of prefixes) {
    const dir = join(root, prefix);
    const target = join(dir, 'data.json');
    assert.equal(isInsideProtectedRoot(target), true);
    assert.equal(isProtectedExternalReadPath(target, { hostFullAccess: true }), true);
    assert.equal(isAncestorOfProtectedRoot(dir), true);
    assert.ok(delegated.includes(target));
    assert.ok(coordinator.includes(target));
  }
});

test('embedded AGY traces only the selected launch once and retains the legacy switch', async t => {
  t.mock.method(AcpClient.prototype, 'start', () => { throw new Error('stop before spawn'); });
  const root = isolateAgyEnv(t);
  const logs: string[] = [];
  process.env.DSH_AGY_ACP_TRACE_SESSION = 'legacy';
  process.env.DSH_OCTOPUS_AGY_TRACE_SESSION = 'current';
  for (const selected of ['current', 'legacy']) {
    const config = resolveConfig({ enabled: false });
    const pool = new AcpSessionPool({
      accountProvider: new MultiAccountPool({ accounts: [{ id: 'test' }], inspectAuthStatus: () => 'logged_in' }),
      getConfig: () => config,
      resolveBin: () => process.execPath,
      prepareArgv: async argv => argv,
      readPolicy: sessionId => ({ sessionId, workspaceRoot: root, mode: 'read-only', approval: 'never', preset: 'custom' }),
      log: msg => logs.push(msg),
    });
    t.after(() => pool.dispose());
    assert.equal(pool.getAccountHealthSnapshots()[0]?.quotaRefreshUnavailable, 'Octopus 内置 AGY 未启用');
    await assert.rejects(pool.refreshAccountQuota('test'), { status: 409, message: 'Octopus 内置 AGY 未启用' });
    config.enabled = true;
    for (const id of [selected === 'current' ? 'legacy' : 'other', selected, selected]) {
      await assert.rejects(pool.getOrCreateSession(id, root), /stop before spawn/);
    }
    delete process.env.DSH_OCTOPUS_AGY_TRACE_SESSION;
  }
  const traces = logs.filter(msg => msg.includes('signal trace'));
  assert.equal(traces.length, 2);
  assert.match(traces[0]!, /^embedded AGY signal trace for "current"/);
  assert.match(traces[1]!, /^embedded AGY signal trace for "legacy"/);
  const dirs = readdirSync(root).filter(name => name.startsWith('dsh-octopus-agy-signal-'));
  assert.equal(dirs.length, 2);
  for (const dir of dirs) assert.ok(traces.some(msg => msg.endsWith(join(root, dir, 'signals.log'))));
});
