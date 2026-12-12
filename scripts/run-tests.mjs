import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Suites that exercise a real host, Git repository, subprocess, or long-running
// fixture. New suites join the fast tier unless listed here.
const integration = new Set([
  'agy-terminal-permission.test.ts',
  'codex-accounts.test.ts',
  'integration.test.ts',
  'local-agent-bridge.test.ts',
  'local-agent-bridge-revocation.test.ts',
  'local-agent-codex-rpc.test.ts',
  'local-agent-executor-result.test.ts',
  'local-agent-images.test.ts',
  'local-agent-phase1.test.ts',
  'local-agent-phase2.test.ts',
  'local-agent-structured-integration.test.ts',
  'local-agent-turn-driver.test.ts',
  'local-agent-worktree.test.ts',
  'local-agents.test.ts',
  'local-first-recovery.test.ts',
  'native-auto-review.test.ts',
  'native-subagent.test.ts',
  'octopus-adapter-spi.test.ts',
  'opencode.test.ts',
  'opencode-identities.test.ts',
  'opencode-mcp.test.ts',
  'opencode-skill.test.ts',
  'opencode-offline-witness.test.ts',
  'opencode-pinned-cli.test.ts',
  'opencode-provider-tunnel.test.ts',
  'opencode-zen-offline.test.ts',
  'octopus-agy-credentials-host.test.ts',
  'octopus-agy-credentials-managed.test.ts',
  'octopus-agy-engine.test.ts',
  'octopus-phase3-worktree.test.ts',
  'octopus-phase4-workbench.test.ts',
  'provider-accounts.test.ts',
  'reviewed-dispatch.test.ts',
  'reviewer-probe-launch.test.ts',
  'reviewer-probe.test.ts',
  'routing-runtime.test.ts',
  'run-crash-recovery.test.ts',
  'settings.test.ts',
  'smart-dispatch.test.ts',
  'storage-migration.test.ts',
  'team-task-routing.test.ts',
  'workbench-delete.test.ts',
  'worktree-diff-on-demand.test.ts',
  'worktree-lifecycle.test.ts',
]);

const [tier, ...options] = process.argv.slice(2);
if (tier !== 'fast' && tier !== 'integration') {
  throw new Error('Usage: node scripts/run-tests.mjs <fast|integration> [node test options]');
}
const root = new URL('../', import.meta.url);
const all = readdirSync(new URL('test/', root)).filter(name => name.endsWith('.test.ts')).sort();
for (const name of integration) {
  if (!all.includes(name)) throw new Error(`Missing test suite in integration list: ${name}`);
}
const selected = all.filter(name => integration.has(name) === (tier === 'integration'));
if (!selected.length) throw new Error(`No test suites selected for the ${tier} tier`);
const result = spawnSync(process.execPath,
  ['--experimental-strip-types', '--test', ...options, ...selected.map(name => `test/${name}`)],
  { cwd: fileURLToPath(root), stdio: 'inherit' });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
