import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { availableParallelism, devNull } from 'node:os';
import { fileURLToPath } from 'node:url';

// Only promote measured, self-contained tests. New suites automatically run in integration.
const fast = new Set([
  'account-management-ui', 'acp-delegated-policy', 'active-registry', 'agy-egress-guard', 'config', 'delegated-permission', 'delegation',
  'diff-load-scheduler', 'diff-reviewer-model', 'host-tool-policy', 'local-agent-phase3',
  'local-agent-run-routes', 'local-task-capabilities', 'model-evidence', 'octopus-ui-labels',
  'opencode-billing-ui', 'opencode-offline-witness', 'reviewed-routing', 'revision-guard',
  'routing-editor', 'routing-policy', 'run-drafts', 'scenario-routing', 'smart-evidence',
  'workbench-delete-client', 'workbench-grouping', 'worktree-ui',
]);

const root = new URL('../', import.meta.url);
const suffix = '.test.ts';
const suites = readdirSync(new URL('test/', root)).filter(name => name.endsWith(suffix))
  .map(name => name.slice(0, -suffix.length));
for (const name of fast) {
  if (!suites.includes(name)) throw new Error('Missing fast suite: ' + name);
}

const [tier, ...args] = process.argv.slice(2);
const options = args.filter(arg => arg !== '--list');
let selected;
if (tier === 'all') {
  selected = suites;
} else if (tier === 'focus') {
  const matches = new Set();
  while (options.length && !options[0].startsWith('-')) {
    const pattern = options.shift().replace(/^test\//, '');
    const names = suites.filter(name => pattern.endsWith(suffix) ? name + suffix === pattern : name.includes(pattern));
    if (!pattern || !names.length) throw new Error('Unmatched suite: ' + pattern);
    for (const name of names) matches.add(name);
  }
  selected = [...matches];
} else if (tier === 'fast' || tier === 'integration') {
  selected = suites.filter(name => fast.has(name) === (tier === 'fast'));
}
if (!selected?.length) throw new Error('Usage: run-tests.mjs all|fast|integration|focus <patterns...> [--list] [node test options]');
const files = selected.map(name => 'test/' + name + suffix).sort();
if (args.includes('--list')) {
  console.log(files.join('\n'));
} else {
  // The fast allowlist uses scoped mocks and can share the TypeScript module cache.
  if (tier === 'fast') options.unshift('--test-isolation=none');
  // Real CLI catalog probes use production deadlines. Leave CPU for the
  // sandbox processes unless the caller specified how to schedule tests.
  const realCli = process.env.OPENCODE_SMOKE_BIN || process.env.OCTOPUS_NATIVE_REAL_OFFLINE === '1';
  if (realCli && tier !== 'fast' && availableParallelism() > 4 &&
      !options.some(arg => /^--test-(concurrency|isolation)(=|$)/.test(arg))) {
    options.unshift('--test-concurrency=3');
  }
  // Fixtures own their Git config. Runner-installed filters (notably Git LFS)
  // must not change the behavior of an otherwise clean test repository.
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull };
  // Node keys compiled code by source and runtime version. Keep each suite's
  // process state isolated, and let npm ci clear this cache with node_modules.
  env.NODE_COMPILE_CACHE ??= fileURLToPath(new URL('node_modules/.cache/octopus-tests/', root));
  const result = spawnSync(process.execPath, ['--experimental-strip-types', '--test', ...options, ...files],
    { cwd: fileURLToPath(root), stdio: 'inherit', env });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
