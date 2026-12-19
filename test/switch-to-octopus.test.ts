import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { applyEntryPatches, parseEntryYaml, type PatchOptions } from '@deepseek-ai/cordis-plugin-include';

const router = 'dsh-team-router';
const agy = '@morsewayne/dsh-agy-acp';
const octopus = 'dsh-octopus';

function fixture(t: TestContext, yaml: string, bundles = [router, agy]) {
  // Keep even the switcher's repository, build artifacts and link targets private.
  const root = mkdtempSync(join(import.meta.dirname, '.switch-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const script = join(repo, 'scripts/switch-to-octopus.mjs');
  mkdirSync(dirname(script), { recursive: true });
  copyFileSync(new URL('../scripts/switch-to-octopus.mjs', import.meta.url), script);
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ name: octopus, version: '1.0.0' }));
  for (const file of ['lib/index.js', 'lib/client.js', 'lib/adapter/engines/agy/mcp/bridge.mjs']) {
    mkdirSync(dirname(join(repo, file)), { recursive: true });
    writeFileSync(join(repo, file), '');
  }
  const profile = join(root, 'profiles/web');
  const backups = join(root, 'backups');
  const patch = join(profile, 'cordis.patch.yml');
  const manifest = join(profile, 'package.json');
  const link = join(profile, 'node_modules', octopus);
  const json = JSON.stringify({
    dependencies: { unrelated: '1', [router]: 'link:../../old', [agy]: 'link:../../agy' },
    dsh: { profile: { bundles } },
  });
  mkdirSync(profile, { recursive: true });
  writeFileSync(manifest, json);
  writeFileSync(patch, yaml);

  function run(...args: string[]) {
    return spawnSync(process.execPath, [script, ...args], {
      cwd: root, encoding: 'utf8', env: { HOME: root, DSH_HOME: root, PATH: root + ':' + dirname(process.execPath) },
    });
  }
  function apply(...args: string[]) {
    const result = run('--skip-pnpm', ...args);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }
  function unchanged() {
    assert.equal(readFileSync(manifest, 'utf8'), json);
    assert.equal(readFileSync(patch, 'utf8'), yaml);
    assert.equal(existsSync(backups), false);
    assert.equal(existsSync(join(profile, 'node_modules')), false);
  }
  return { run, apply, unchanged, root, repo, link, backups, manifest, patch, json };
}

test('switch migrates overrides to the shipped Octopus settings ID, previews, repeats and rolls back', t => {
  const yaml = `# team-router
- id: "team-router" # keep
  name: 'dsh-octopus'
  config: { label: team-router }
- id: team-router
  disabled: false
- id: agy-acp
  disabled: false # retire
  name: '${agy}'
  config: { disabled: true }`.replaceAll('\n', '\r\n');
  const f = fixture(t, yaml, ['other', router, agy, 'other']);
  assert.match(f.apply('--dry-run'), /id: octopus/);
  f.unchanged();
  f.apply();
  const migrated = readFileSync(f.patch, 'utf8');
  assert.equal(migrated, yaml.replace('"team-router"', '"octopus"').replace('- id: team-router', '- id: octopus')
    .replace('false # retire', 'true # retire'));
  assert.equal(realpathSync(f.link), f.repo);
  const pkg = JSON.parse(readFileSync(f.manifest, 'utf8'));
  assert.deepEqual(pkg.dependencies, { unrelated: '1', [octopus]: 'link:' + f.repo });
  assert.deepEqual(pkg.dsh.profile.bundles, ['other', octopus, 'other']);

  const bundle = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8');
  const { data } = applyEntryPatches([], parseEntryYaml(bundle + '\n' + migrated) as PatchOptions[]);
  const entry = data.find(row => row.name === octopus);
  assert.equal(entry?.id, 'octopus');
  assert.deepEqual(entry.config, { label: 'team-router' });
  assert.equal(entry.disabled, false);

  assert.match(f.apply(), /already switched/);
  assert.equal(readdirSync(f.backups).length, 1);
  f.apply('--rollback', join(f.backups, readdirSync(f.backups)[0]!));
  assert.equal(readFileSync(f.patch, 'utf8'), yaml);
  assert.equal(readFileSync(f.manifest, 'utf8'), f.json);
  assert.equal(existsSync(f.link), false);
});

test('manual inserts migrate once without also activating the bundle or editing nested data', t => {
  const yaml = `- insert:
    - name: 'dsh-team-router' # package
      id: team-router
      config:
        id: team-router
        name: dsh-team-router
        plugins: [{ id: octopus, name: dsh-octopus }]
    - id: agy-acp
      name: "${agy}"
      config:
        disabled: true
    - id: another
      disabled: !!js process.platform === 'win32'
      config: |
        - id: team-router
          name: dsh-team-router
- id: team-router
  name: unrelated
- {id: agy-acp, name: '${agy}', disabled: true}
`.replaceAll('\n', '\r\n');
  const f = fixture(t, yaml, ['other', agy]);
  f.apply();
  const result = readFileSync(f.patch, 'utf8');
  assert.equal(result, yaml.replace("'dsh-team-router'", "'dsh-octopus'").replace('id: team-router', 'id: octopus')
    .replace('- id: agy-acp', '- disabled: true\r\n      id: agy-acp'));
  assert.deepEqual(JSON.parse(readFileSync(f.manifest, 'utf8')).dsh.profile.bundles, ['other']);
  const { data } = applyEntryPatches([], parseEntryYaml(result) as PatchOptions[]);
  assert.equal(data[0]?.id, 'octopus');
  assert.equal(data[1]?.disabled, true);
  assert.match(f.apply(), /already switched/);
});

test('updates an old package on an already renamed ID and handles flow mappings', t => {
  const f = fixture(t, `- {id: octopus, name: dsh-team-router}
- {id: agy-acp, name: '${agy}'}`);
  f.apply();
  assert.equal(readFileSync(f.patch, 'utf8'), `- {id: octopus, name: dsh-octopus}
- {disabled: true, id: agy-acp, name: '${agy}'}`);
  assert.match(f.apply(), /already switched/);
});

test('conflicts and invalid YAML fail before building, backup, writes or links', t => {
  const cases: [string, string[]?][] = [
    ['- id: team-router\n  name: dsh-octopus\n- insert:\n    - id: octopus\n      name: dsh-octopus'],
    ['- id: octopus\n- id: team-router\n  name: dsh-team-router'],
    ['- id: team-router\n  name: dsh-team-router\n  name: other'],
    ['- insert: [{id: team-router, name: dsh-octopus}]', [octopus]],
    ['[]', [router, octopus]],
    ['- insert: [{id: octopus, name: unrelated}]'],
    ['- id: unrelated\n  config: &old team-router\n- id: *old\n  name: dsh-team-router'],
  ];
  for (const [yaml, bundles] of cases) {
    const f = fixture(t, yaml, bundles);
    const result = f.run('--build');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /(Conflicting|Invalid|Cannot safely).*cordis\.patch\.yml/);
    assert.doesNotMatch(result.stdout, /Building/);
    f.unchanged();
  }
});

test('an already linked package keeps its link on rollback and reports the current AGY file', t => {
  const yaml = '- id: team-router\n  name: dsh-octopus\n';
  const f = fixture(t, yaml, [octopus]);
  const json = JSON.stringify({ dependencies: { [octopus]: 'link:' + f.repo }, dsh: { profile: { bundles: [octopus] } } });
  writeFileSync(f.manifest, json);
  writeFileSync(join(dirname(f.manifest), 'pnpm-lock.yaml'), '');
  const accounts = join(f.root, 'storages/octopus/agy-acp/accounts.json');
  mkdirSync(dirname(accounts), { recursive: true });
  writeFileSync(accounts, 'private fixture');
  const output = f.apply();
  assert.ok(output.includes(accounts));
  assert.doesNotMatch(output, /private fixture|not created|zero re-login/);
  assert.equal(readFileSync(accounts, 'utf8'), 'private fixture');
  assert.equal(readFileSync(f.manifest, 'utf8'), json);
  assert.equal(readFileSync(f.patch, 'utf8'), yaml.replace('team-router', 'octopus'));

  // Stand in for a successful install which already has the correct link.
  writeFileSync(join(f.root, 'pnpm'), '#!/bin/sh\necho fixture-install\n', { mode: 0o700 });
  const rollback = f.run('--rollback', join(f.backups, readdirSync(f.backups)[0]!));
  assert.equal(rollback.status, 0, rollback.stderr);
  assert.match(rollback.stdout, /fixture-install/);
  assert.equal(readFileSync(f.patch, 'utf8'), yaml);
  assert.equal(realpathSync(f.link), f.repo);
});
