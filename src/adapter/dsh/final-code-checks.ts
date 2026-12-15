import { withNativeCheckWorkspace } from './opencode-native-worktree.ts';
import { spawn } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { safeTestPath, type TestLocation, type FinalCheck } from '../../core/local-agent-runs.ts';
import { WORKTREE_CHECK_DEFAULTS } from '../../core/local-agents.ts';

const order = ['typecheck', 'build', 'test'] as const;
type Script = typeof order[number];
export const {
  worktreeCheckTimeoutSeconds: defaultScriptSeconds,
  worktreeCheckBudgetSeconds: defaultCheckBudgetSeconds,
} = WORKTREE_CHECK_DEFAULTS;

function scriptsFromManifest(text: string): Record<string, unknown> {
  if (Buffer.byteLength(text) > 1_048_576) throw new Error('invalid_project_manifest');
  const scripts = JSON.parse(text)?.scripts;
  return scripts && typeof scripts === 'object' && !Array.isArray(scripts) ? scripts : {};
}

function checkoutScripts(path: string) {
  const manifest = join(path, 'package.json');
  const stat = lstatSync(manifest, { throwIfNoEntry: false });
  if (!stat) return {};
  if (!stat.isFile() || stat.size > 1_048_576) throw new Error('invalid_project_manifest');
  return scriptsFromManifest(readFileSync(manifest, 'utf8'));
}

export function finalScripts(path: string) {
  const scripts = checkoutScripts(path);
  return order.filter(name => typeof scripts[name] === 'string');
}

// A candidate cannot certify itself by deleting or replacing a check from
// the pinned target. npm run also invokes the corresponding pre/post hooks.
function changedChecks(required: Record<string, unknown>, current: Record<string, unknown>): FinalCheck[] {
  return order.filter(name => typeof required[name] === 'string' &&
    [name, 'pre' + name, 'post' + name].some(key => required[key] !== current[key]))
    .map(script => ({ script, durationMs: 0, status: 'unverified', reason: 'definition_changed', output: '' }));
}

// Snapshot the mount plan once for the whole checkout. A bind destination may
// remain as an empty directory after bwrap exits.
export function finalSandboxArgs(checkout: string, repo: string, native = false) {
  const runtime = dirname(dirname(realpathSync(process.execPath)));
  const args = ['--unshare-all', '--unshare-user', '--disable-userns', '--die-with-parent', '--new-session',
    '--clearenv', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', '--tmpfs', '/var/tmp',
    '--ro-bind', '/usr', '/usr'];
  for (const path of ['/bin', '/lib', '/lib64']) if (existsSync(path)) args.push('--ro-bind', path, path);
  if (native) {
    args.push('--unshare-net', '--cap-drop', 'ALL', '--tmpfs', '/usr/local', '--bind', checkout, '/project');
    // NVM and other self-contained Node installs may have no system npm. Do not
    // mount the full prefix (which can contain the DSH installation or config).
    const npm = join(runtime, 'lib/node_modules/npm');
    const cli = join(npm, 'bin/npm-cli.js');
    if (process.release.name === 'node' && !process.versions.electron && existsSync(cli) &&
        realpathSync(cli) === cli && lstatSync(cli).isFile()) {
      args.push('--ro-bind', realpathSync(process.execPath), '/runtime/bin/node',
        '--ro-bind', npm, '/runtime/npm', '--symlink', '/runtime/npm/bin/npm-cli.js', '/runtime/bin/npm');
    }
    for (const path of ['/usr/bin/git', '/bin/git']) if (existsSync(path))
      args.push('--ro-bind', '/dev/null', path);
    for (const path of ['/usr/lib/git-core', '/usr/libexec/git-core']) if (existsSync(path))
      args.push('--tmpfs', path, '--remount-ro', path);
    return [...args, '--remount-ro', '/', '--setenv', 'PATH', '/runtime/bin:/usr/bin:/bin',
      '--setenv', 'npm_config_offline', 'true', '--setenv', 'npm_config_update_notifier', 'false',
      '--setenv', 'HOME', '/tmp', '--setenv', 'TMPDIR', '/tmp', '--setenv', 'CI', 'true', '--chdir', '/project'];
  }
  args.push('--ro-bind', runtime, '/runtime', '--bind', checkout, '/project', '--ro-bind', '/dev/null', '/project/.git');
  const dependencies = join(repo, 'node_modules');
  const local = join(checkout, 'node_modules');
  const stat = lstatSync(local, { throwIfNoEntry: false });
  if ((!stat || (stat.isDirectory() && !readdirSync(local).length)) &&
      lstatSync(dependencies, { throwIfNoEntry: false })?.isDirectory())
    args.push('--ro-bind', dependencies, '/project/node_modules');
  return [...args, '--setenv', 'PATH', '/runtime/bin:/usr/bin:/bin', '--setenv', 'HOME', '/tmp',
    '--setenv', 'TMPDIR', '/tmp', '--setenv', 'CI', 'true', '--chdir', '/project'];
}

export type ScriptResult = {
  status: 'passed' | 'failed' | 'sandbox_unavailable' | 'timeout' | 'budget_exhausted';
  output: string;
  failures?: string[];
  locations?: TestLocation[];
};
type TimedResult = ScriptResult & { durationMs: number };
export type CheckRunner = (checkout: string, args: string[], script: string, signal: AbortSignal, timeoutMs: number) => Promise<ScriptResult>;

export function failedTestName(raw: string) {
  const line = stripVTControlCharacters(raw).trim();
  if (/^not ok\b/.test(line)) {
    const name = line.slice(6).trim().replace(/^\d+(?:\s+|$)/, '').replace(/^-\s*/, '');
    if (name && !/^#/.test(name) && !/\s+#\s*(?:TODO|SKIP)\b/i.test(name)) return name.replace(/\s+#\s*time=.*$/, '').trim();
  }
  const name = /^[✖×]\s+(.+)/.exec(line)?.[1];
  if (name && name !== 'failing tests:') return name.replace(/\s+\([\d.]+\s*(?:ms|s)\)$/, '').trim();
}

// Only accept a whole reporter location, never a substring of a test title.
// These are untrusted until checked against the immutable candidate tree.
function collectLocation(line: string, locations: TestLocation[]) {
  if (locations.length >= 3) return;
  const match = /^(?:test at |location: ['"]?)(?:file:\/\/\/project\/|\/project\/|\.\/)?([^:\s]+):([1-9]\d{0,5})(?::\d{1,6})?['"]?$/.exec(stripVTControlCharacters(line).trim());
  if (!match || !safeTestPath(match[1]!)) return;
  const path = match[1]!, number = Number(match[2]);
  if (!locations.some(loc => loc.path === path && loc.line === number)) locations.push({ path, line: number });
}

// Collect test identities throughout the stream, while retaining only a bounded
// output tail. A verbose passing build must not fail because a buffer filled.
export const runFinalScript: CheckRunner = async (_checkout, args, script, signal, timeoutMs) => {
  signal.throwIfAborted();
  const marker = 'octopus-check-started';
  const child = spawn('/usr/bin/bwrap', [...args, '--', '/bin/sh', '-c',
    'command -v node >/dev/null && command -v npm >/dev/null || { echo "Missing Node or npm in sandbox" >&2; exit 127; }; echo octopus-check-started >&2; exec npm run "$1"', 'check', script],
    { env: {}, signal, killSignal: 'SIGKILL', stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '', started = false, timedOut = false, complete = true;
  const names = new Set<string>();
  const locations: TestLocation[] = [];
  function observe(line: string) {
    if (line.trim() === marker) started = true;
    if (script === 'test') collectLocation(line, locations);
    const name = failedTestName(line);
    if (name && name.length <= 512 && names.size < 1024) names.add(name);
    else if (name) complete = false;
  }
  for (const stream of [child.stdout, child.stderr]) {
    let pending = '';
    stream.setEncoding('utf8').on('data', (chunk: string) => {
      output = (output + chunk).slice(-2000);
      const lines = (pending + chunk).split('\n');
      pending = lines.pop()!.slice(-16_384);
      for (const line of lines) observe(line);
    }).on('end', () => observe(pending));
  }
  const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
  try {
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    signal.throwIfAborted();
    output = stripVTControlCharacters(output).replace(/^octopus-check-started\r?\n/m, '').trim();
    if (timedOut) return { status: 'timeout', output };
    if (!started) return { status: 'sandbox_unavailable', output };
    return { status: code === 0 ? 'passed' : 'failed', output, locations, ...(complete && { failures: [...names] }) };
  } catch (error) {
    signal.throwIfAborted();
    return { status: 'sandbox_unavailable', output: String(error) };
  } finally { clearTimeout(timer); }
};

type BaselineResult = Omit<TimedResult, 'status'> & { status: TimedResult['status'] | 'baseline_unavailable' | 'missing_baseline_script' };
type Results = Map<Script, TimedResult>;
export type BaselineCache = Map<string, Map<string, BaselineResult>>;

export interface FinalCheckOptions {
  run?: CheckRunner;
  onScript?(script: Script, baseline: boolean): void;
  cache?: BaselineCache;
  isolatedNative?: boolean;
  budgetSeconds?: number;
  timeoutSeconds?: number;
}

export async function checkFinalDirectory(checkout: string, repo: string, head: string, signal: AbortSignal,
  withBaseline: (fn: (path: string) => Promise<void>) => Promise<void>,
  options: FinalCheckOptions = {}, targetManifest?: string): Promise<FinalCheck[]> {
  signal.throwIfAborted();
  const original = checkoutScripts(checkout);
  const changed = changedChecks(targetManifest === undefined ? {} : scriptsFromManifest(targetManifest), original);
  if (changed.length) return changed;
  const budget = options.budgetSeconds ?? defaultCheckBudgetSeconds;
  if (!Number.isInteger(budget) || budget < 1 || budget > 7200) throw new Error('invalid_check_budget');
  const perScript = options.timeoutSeconds ?? defaultScriptSeconds;
  if (!Number.isInteger(perScript) || perScript < 1 || perScript > 7200) throw new Error('invalid_script_timeout');
  const deadline = performance.now() + budget * 1000;
  const run = options.run ?? runFinalScript;
  let notifying = false;
  async function runThrough(path: string, scripts: Script[], expected?: Record<string, unknown>): Promise<Results> {
    if (!scripts.length) return new Map();
    if (options.isolatedNative) return withNativeCheckWorkspace(path, signal, copy => runScripts(copy, scripts, expected));
    return runScripts(path, scripts, expected);
  }
  async function runScripts(path: string, scripts: Script[], expected?: Record<string, unknown>) {
    const args = finalSandboxArgs(path, repo, options.isolatedNative);
    const results: Results = new Map();
    for (const script of scripts) {
      signal.throwIfAborted();
      // An earlier build can rewrite package.json in the disposable checkout.
      if (expected && changedChecks(expected, checkoutScripts(path)).length) throw new Error('check_definition_changed');
      if (options.onScript && performance.now() < deadline) {
        notifying = true;
        options.onScript(script, !expected);
        notifying = false;
      }
      const start = performance.now();
      const remaining = Math.floor(deadline - start);
      const result: ScriptResult = remaining <= 0 ? { status: 'budget_exhausted', output: '' } :
        await run(path, args, script, signal, Math.min(perScript * 1000, remaining));
      signal.throwIfAborted();
      results.set(script, { ...result, durationMs: Math.round(performance.now() - start) });
    }
    return results;
  }

  const candidate = await runThrough(checkout, order.filter(name => typeof original[name] === 'string'), original);
  const failed = [...candidate.keys()].filter(name => candidate.get(name)!.status === 'failed');
  const key = JSON.stringify([repo, head, !!options.isolatedNative]);
  const baseline = new Map(options.cache?.get(key));
  const missing = failed.filter(name => !baseline.has(name));
  if (missing.length && performance.now() < deadline) {
    try {
      await withBaseline(async path => {
        // Recreate build products in this one baseline checkout before testing.
        const all = finalScripts(path);
        const last = Math.max(...missing.map(name => all.indexOf(name)));
        const scripts = last >= 0 ? all.slice(0, last + 1) : [];
        for (const name of missing) {
          if (!scripts.includes(name)) baseline.set(name, { status: 'missing_baseline_script', output: '', durationMs: 0 });
        }
        const fresh = await runThrough(path, scripts);
        for (const [name, result] of fresh) baseline.set(name, result);
      });
      if (options.cache) {
        const reusable = new Map([...baseline].filter(([, r]) => r.status === 'passed' || r.status === 'failed' || r.status === 'missing_baseline_script'));
        if (!options.cache.has(key) && options.cache.size >= 32) options.cache.delete(options.cache.keys().next().value!);
        options.cache.set(key, reusable);
      }
    } catch (error) {
      signal.throwIfAborted();
      // A revoked authorization or failed receipt write must stop the attempt.
      if (notifying) throw error;
      for (const name of missing) baseline.set(name, { status: 'baseline_unavailable', output: String(error).slice(-2000), durationMs: 0 });
    }
  }
  return [...candidate].map(([script, result]): FinalCheck => {
    const locations = result.locations ?? [];
    if (script === 'test' && result.status === 'failed' && !locations.length)
      for (const line of result.output.slice(-2000).split('\n')) collectLocation(line, locations);
    const row = { script, durationMs: result.durationMs, output: result.output,
      ...(script === 'test' && result.status === 'failed' && result.failures?.length && { failureCount: result.failures.length }),
      ...(script === 'test' && result.status === 'failed' && locations.length && { locations: locations.slice(0, 3) }) };
    if (result.status === 'passed') return { ...row, status: 'passed', reason: 'success' };
    if (result.status !== 'failed') return { ...row, status: 'unverified', reason: result.status };
    const base = baseline.get(script);
    if (!base) return { ...row, status: 'unverified', reason: performance.now() >= deadline ? 'budget_exhausted' : 'missing_baseline_script' };
    if (base.status === 'missing_baseline_script') return { ...row, status: 'unverified', reason: base.status };
    const compared = { ...row, baselineOutput: base.output, baselineDurationMs: base.durationMs };
    if (base.status === 'passed') return { ...compared, status: 'regression', reason: 'baseline_passed' };
    if (base.status !== 'failed') return { ...compared, status: 'unverified', reason: base.status };
    if (!base.failures?.length || !result.failures?.length)
      return { ...compared, status: 'unverified', reason: 'inconclusive' };
    const existing = new Set(base.failures);
    const added = result.failures.filter(name => !existing.has(name));
    return added.length ? { ...compared, status: 'regression', reason: 'new_failures', newFailures: added.slice(0, 32) }
      : { ...compared, status: 'unverified', reason: 'existing_failure' };
  });
}
