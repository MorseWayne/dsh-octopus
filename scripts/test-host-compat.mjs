// Test the shipped bytes, not a rebuild or a workspace link. Usage:
// node scripts/test-host-compat.mjs 0.4.1-alpha.1 /path/to/dsh-octopus.tgz
// node scripts/test-host-compat.mjs --canary 0.4.0-rc.2 /path/to/dsh-octopus.tgz
// Canary mode re-pins only the packed manifest to an undeclared host so the same
// built code can be probed early. Its result is a warning, never a release gate.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { devNull, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { declaredHosts, exactVersion } from './host-versions.mjs';

const argv = process.argv.slice(2);
const canary = argv[0] === '--canary';
if (canary) argv.shift();
const [host, input, ...extra] = argv;
if (!exactVersion.test(host ?? '') || !input || extra.length) {
  throw new Error('Usage: node scripts/test-host-compat.mjs [--canary] <exact-host-version> <built.tgz>');
}
const repo = fileURLToPath(new URL('../', import.meta.url));
const artifact = realpathSync(input);
const pkg = 'dsh-octopus';
const isDsh = name => name.startsWith('@deepseek-ai/dsh-');
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const tempParent = realpathSync(tmpdir());
const dir = mkdtempSync(join(tempParent, 'octopus-compat-'));
let stageName = 'manifest';
try {
  const packed = join(dir, 'bundle.tgz');
  copyFileSync(artifact, packed);
  const readPackedManifest = () => JSON.parse(execFileSync('tar', ['-xOzf', packed, 'package/package.json'], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }));
  let manifest = readPackedManifest();
  assert.equal(manifest.name, pkg);
  let supported = declaredHosts(manifest);
  if (canary) {
    const stage = join(dir, 'canary');
    mkdirSync(stage);
    execFileSync('tar', ['-xzf', packed, '-C', stage], { stdio: ['ignore', 'inherit', 'inherit'] });
    const file = join(stage, 'package', 'package.json');
    const repinned = json(file);
    repinned.engines.dsh = host;
    for (const name of Object.keys(repinned.peerDependencies)) if (isDsh(name)) repinned.peerDependencies[name] = host;
    writeFileSync(file, JSON.stringify(repinned, null, 2) + '\n');
    execFileSync('tar', ['-czf', packed, '-C', stage, 'package'], { stdio: ['ignore', 'inherit', 'inherit'] });
    manifest = readPackedManifest();
    supported = [host];
    console.log(`Canary: probing DSH ${host} with the built code; manifest re-pinned locally only.`);
  }
  assert.ok(supported.includes(host), `Host ${host} is not declared in ${manifest.engines.dsh}`);
  const deps = { ...manifest.devDependencies, ...manifest.peerDependencies };
  const pinned = Object.keys(deps).filter(isDsh);
  assert.ok(pinned.includes('@deepseek-ai/dsh-app-boot') && pinned.includes('@deepseek-ai/dsh-tools'));
  for (const name of ['@deepseek-ai/dsh-agent-team', '@deepseek-ai/dsh-subagent'])
    assert.ok(!Object.hasOwn(manifest.peerDependencies, name), 'Plugin must work without ' + name);
  for (const name of pinned) deps[name] = host;
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'octopus-compat-test', private: true, type: 'module',
    dependencies: { ...deps, '@deepseek-ai/dsh': host, [pkg]: 'file:./bundle.tgz' } }));

  const registry = 'https://registry.npmjs.org/';
  const userConfig = join(dir, 'user.npmrc');
  writeFileSync(userConfig, `registry=${registry}\n@deepseek-ai:registry=${registry}\nstrict-peer-deps=true\nlegacy-peer-deps=false\nforce=false\n`);
  stageName = 'strict dependency resolution';
  console.log('Host peers:', { host, cordis: deps['@deepseek-ai/cordis'], schemastery: deps['@deepseek-ai/schemastery'] });
  execFileSync('npm', ['install', '--ignore-scripts', '--strict-peer-deps', '--no-audit', '--no-fund', `--userconfig=${userConfig}`, `--registry=${registry}`],
    { cwd: dir, stdio: 'inherit' });
  stageName = 'package integrity and service identity';
  const lock = json(join(dir, 'package-lock.json')).packages;
  const integrity = 'sha512-' + createHash('sha512').update(readFileSync(packed)).digest('base64');
  assert.equal(lock[`node_modules/${pkg}`].integrity, integrity, 'Must install the supplied tarball unchanged');
  const installed = join(dir, 'node_modules', pkg);
  assert.deepEqual(json(join(installed, 'package.json')), manifest);
  const localRequire = createRequire(join(dir, 'package.json'));
  const pluginRequire = createRequire(join(installed, 'package.json'));
  for (const [entry, metadata] of Object.entries(lock)) {
    if (!/(?:^|\/)node_modules\/@deepseek-ai\/dsh-[^/]+$/.test(entry)) continue;
    assert.equal(metadata.version, host, `Wrong locked host: ${entry}`);
    const packageFile = join(dir, entry, 'package.json');
    // The full CLI locks optional native plugins for every OS; npm installs only the matching ones.
    if (!existsSync(packageFile) && metadata.optional && metadata.os?.some(os => !os.startsWith('!')) && !metadata.os.includes(process.platform)) continue;
    assert.equal(json(packageFile).version, host, `Wrong installed host: ${entry}`);
  }
  for (const name of pinned) {
    assert.equal(lock[`node_modules/${name}`]?.version, host, `Missing root Host dependency: ${name}`);
    assert.equal(pluginRequire.resolve(name), localRequire.resolve(name), `Split Host service resolution: ${name}`);
  }
  stageName = 'host compatibility gate';
  const { getDshRuntimeVersion, evaluatePluginCompatibility } = await import(pathToFileURL(localRequire.resolve('@deepseek-ai/dsh-app-boot')).href);
  assert.equal(getDshRuntimeVersion(), host);
  assert.equal(evaluatePluginCompatibility(manifest), undefined, 'The actual Host gate must accept without an exemption');
  const semver = createRequire(localRequire.resolve('@deepseek-ai/dsh-app-boot'))('semver');
  const highest = semver.rsort([...supported])[0];
  const next = semver.inc(highest, semver.prerelease(highest) ? 'prerelease' : 'patch');
  const future = evaluatePluginCompatibility(manifest, {}, next);
  assert.ok(future && !future.exempted && Object.hasOwn(future.requirements, 'engines.dsh'), `Unexpected support for untested ${next}`);

  // The client is a DSH loader module, not a standalone page. Smoke-test both
  // registration keys and cleanup; this does not claim to render the browser UI.
  stageName = 'client registration';
  let client;
  globalThis.window = { __ModuleLoader__: { load({ id, factory }) {
    assert.equal(id, pkg); client = factory(localRequire);
  } } };
  try { await import(pathToFileURL(localRequire.resolve(`${pkg}/client`)).href); }
  finally { delete globalThis.window; }
  const slots = new Map(), stops = [], requestedForms = [], optionalServices = [];
  assert.ok(!client.inject.includes('remote.models') && !client.inject.includes('remote:models'));
  const optional = new Map();
  client.apply({
    on: () => () => {}, effect: fn => stops.push(fn()), locale: { register: () => () => {}, bind: () => key => key },
    // A Host without the optional diagnostic remotes must still mount both editor slots.
    inject: (names, activate) => {
      optionalServices.push(names.join(','));
      optional.set(names.join(','), activate);
    },
    configForms: { get: ns => { requestedForms.push(ns); return { getSnapshot: () => ({ status: 'ready', value: {}, revision: 1, writable: true }), subscribe: () => () => {} }; }, whileServed: (ns, fn) => { assert.deepEqual(ns, ['octopus']); return fn(); } },
    slots: { inject: (_, fn) => fn(), register: (options, component) => { const key = options.name + '/' + (options.key ?? options.id);
      slots.set(key, { options, component }); return () => slots.delete(key); } },
  });
  assert.deepEqual(requestedForms.sort(), ['octopus']);
  // Verify each optional injection as a group, including the new preset controls.
  assert.deepEqual(optionalServices.sort(), [
    'connection',
    'remote:agentPresets,remote:settings',
    'remote:settings',
    'resources,sidebarRight,sidebarRightTabs',
    'sessionPanelActivities',
    'sessions',
    'sessions,remote:agentPresets',
    'settingsNavigation',
    'sidebarRight,sidebarRightTabs',
    'uiConversation',
    'uiWorkspace,workspaces',
  ]);
  const detail = slots.get('plugins.bundle.config/' + pkg), settings = slots.get('settings.section/octopus');
  assert.equal(detail.options.key, pkg); assert.equal(settings.options.id, 'octopus');
  assert.equal(typeof detail.component, 'function'); assert.equal(detail.component, settings.component);
  const dock = slots.get('conversation.input.dock/local-agent-worktrees').options;
  assert.equal(slots.has('conversation.session.panel.section/local-agents'), false);
  const binding = {};
  const effect = fn => stops.push(fn());
  optional.get('sessions')({ effect, sessions: { binding: () => binding } });
  let notice;
  optional.get('uiConversation')({ effect, uiConversation: { events: { register(def) {
    assert.ok(slots.has('conversation.chat.node/' + def.kind));
    notice = def;
    return () => { assert.ok(slots.has('conversation.chat.node/' + def.kind)); notice = undefined; };
  } } } });
  assert.equal(notice.kind, 'octopus-local-notice');
  assert.equal(notice.target, 'chat');
  const panel = slots.get('conversation.session.panel.section/local-agents').options;
  const state = dock.inject('main').store;
  assert.ok(state);
  assert.equal(panel.inject('main').store, state);
  const opened = [];
  optional.get('sidebarRight,sidebarRightTabs')({
    effect,
    sidebarRight: { mounted: { getSnapshot: () => 'main' }, openContent: (...args) => opened.push(args) },
    sidebarRightTabs: { register: ({ kind }) => { assert.equal(kind, 'octopus-task-inspector'); return () => {}; } },
  });
  assert.ok(slots.has('sidebar.right.pane.tab/octopus-task-inspector'));
  assert.ok(state.show('task'));
  assert.equal(opened.length, 1);
  assert.equal(opened[0][0], 'octopus-task-inspector');
  assert.equal(opened[0][1].sessionId, 'main');
  for (const stop of stops.reverse()) stop?.();
  assert.equal(slots.size, 0);
  assert.equal(notice, undefined);

  const metrics = await import(pathToFileURL(join(installed, 'scripts', 'agy-readonly-metrics.mjs')).href);
  assert.equal(typeof metrics.readMetrics, 'function');

  const tests = [
    'integration.test.ts',
    'tool-usage.test.ts',
    'workspace-session-stop.test.ts',
    'host-job-contract.test.ts',
    'session-search.test.ts',
    'local-route-admission.test.ts',
    'settings.test.ts',
    'local-agent-structured-integration.test.ts',
    'worktree-lifecycle.test.ts',
    'octopus-phase4-workbench.test.ts',
  ];
  if (!canary) {
    const coverage = await import(pathToFileURL(join(installed, 'lib/adapter/dsh/reviewed-coverage.js')).href);
    assert.equal(coverage.VERIFIED_DSH, host);
  }
  stageName = 'host integration tests';
  mkdirSync(join(dir, 'test', 'fixtures'), { recursive: true });
  for (const file of ['helpers.ts', 'fixtures/bridge-network.ts', ...tests]) copyFileSync(join(repo, 'test', file), join(dir, 'test', file));
  copyFileSync(join(repo, 'scripts', 'packed-test-imports.mjs'), join(dir, 'packed-test-imports.mjs'));
  console.log(`Testing ${pkg}@${manifest.version} (${integrity}) against real DSH ${host}: ${tests.length} suites`);
  execFileSync(process.execPath, ['--experimental-strip-types', '--import', './packed-test-imports.mjs', '--test', ...tests.map(file => `test/${file}`)], {
    cwd: dir,
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull,
      DSH_INSTALL_DIR: dirname(localRequire.resolve('@deepseek-ai/dsh/package.json')), DSH_HOME: join(dir, 'test-home') },
    stdio: 'inherit',
  });
} catch (error) {
  console.error(`DSH ${host} ${canary ? 'canary' : 'release'} failed during ${stageName}`);
  throw error;
} finally {
  assert.equal(dirname(realpathSync(dir)), tempParent);
  assert.ok(basename(dir).startsWith('octopus-compat-'));
  rmSync(dir, { recursive: true, force: true });
}
