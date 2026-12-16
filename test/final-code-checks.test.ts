import assert from 'node:assert/strict';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fixture } from './fixtures/agent-merge.ts';

test('preflight and commit never run manifest scripts, even if the worker replaces them', async t => {
  const f = fixture(t);
  const marker = join(f.stateDir, 'executed');
  const scripts = Object.fromEntries(['typecheck', 'test', 'build', 'preinstall', 'postinstall'].map(name =>
    [name, 'touch "' + marker + '" && exit 1']));
  writeFileSync(join(f.repo, 'package.json'), JSON.stringify({ scripts }));
  f.git(f.repo, 'add', '.');
  f.git(f.repo, 'commit', '-qm', 'scripts');
  const { id, wt, member } = await f.start();
  writeFileSync(join(wt.path, 'package.json'), JSON.stringify({ scripts, name: 'replacement' }) + '\n');
  f.finish(id);
  const result = await f.publish([member]);
  assert.ok(result.ok, JSON.stringify(result));
  assert.equal(existsSync(marker), false);
  assert.equal(f.calls(), 0);
  assert.deepEqual(f.notices, []);
});

for (const setting of ['filter.example.clean', 'merge.example.driver', 'diff.external', 'core.fsmonitor', 'pre-commit'])
  test('refuse executable Git configuration without running it: ' + setting, async t => {
    const f = fixture(t);
    const { id, member } = await f.start();
    f.finish(id);
    const marker = join(f.stateDir, 'executed');
    mkdirSync(join(f.repo, '.git/hooks'), { recursive: true });
    const command = 'touch "' + marker + '"';
    if (setting === 'pre-commit') writeFileSync(join(f.repo, '.git/hooks/pre-commit'), '#!/bin/sh\n' + command, { mode: 0o755 });
    else f.git(f.repo, 'config', setting, command);
    const ready = await f.preflight([member]);
    assert.equal(ready.error, setting === 'pre-commit' ? 'repository_checks_required' : 'resolution_requires_builtin_git');
    assert.equal(existsSync(marker), false);
    assert.equal(f.git(f.repo, 'rev-parse', 'main'), f.base);
  });
