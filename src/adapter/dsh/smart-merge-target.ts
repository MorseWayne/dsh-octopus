import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { isSmartMergeBranch, type LocalAgentWorktreeInfo, type WorktreeAgentMerge } from '../../core/local-agent-runs.ts';

const exec = promisify(execFile);
const origin = 'refs/remotes/origin/';
const symbolic = ['symbolic-ref', '--quiet', '--no-recurse', origin + 'HEAD'];
const list = (ref = 'refs/heads/') => ['for-each-ref', '--format=%(refname)%00%(objecttype)%00%(objectname)%00%(symref)', ref];
const options = { encoding: 'utf8', timeout: 5000, maxBuffer: 16 * 1024 * 1024,
  env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' } } as const;

function parse(local: string, remote: string) {
  const heads = new Map<string, string>();
  for (const row of local.split('\n')) {
    const [ref, type, oid, symref] = row.split('\0');
    const name = ref?.slice('refs/heads/'.length);
    if (ref?.startsWith('refs/heads/') && name && isSmartMergeBranch(name) && type === 'commit' && !symref && oid)
      heads.set(name, oid);
  }
  const cached = remote.startsWith(origin) ? remote.slice(origin.length).replace(/\r?\n$/, '') : '';
  const standard = ['main', 'master'].filter(name => heads.has(name));
  const preferred = heads.has(cached) ? cached : standard.length === 1 ? standard[0] : undefined;
  return { heads, preferred };
}

// Settlement is synchronous so the admission is durable in the same turn record.
export function automaticTarget(cwd: string) {
  const read = (args: string[]) => execFileSync('git', args, { ...options, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  let remote = '';
  try { remote = read(symbolic); }
  catch (error) { if ((error as { status?: number }).status !== 1) return; }
  return parse(read(list()), remote).preferred;
}

export async function localTargets(cwd: string) {
  const read = (args: string[]) => exec('git', args, { ...options, cwd }).then(r => r.stdout);
  const [local, remote] = await Promise.all([read(list()), read(symbolic).catch(error => {
    if (error.code === 1) return '';
    throw error;
  })]);
  return parse(local, remote);
}

export function targetRef(name: string) {
  if (!isSmartMergeBranch(name)) throw new Error('invalid_target');
  return 'refs/heads/' + name;
}

// Journals predating target-aware publication always wrote main.
export function recordedTarget(receipt: WorktreeAgentMerge) {
  const name = receipt.targetBranch ?? 'main';
  targetRef(name);
  for (const plan of [receipt.checkoutSync, receipt.revertSync])
    if (plan && (plan.targetBranch ?? 'main') !== name) throw new Error('target_changed');
  return name;
}

export async function targetHead(repo: string, name: string) {
  // A published journal never consults the current repository default.
  const { stdout } = await exec('git', list(targetRef(name)), { ...options, cwd: repo });
  const oid = parse(stdout, '').heads.get(name);
  if (!oid) throw new Error('target_changed');
  return oid;
}

export async function reviewTarget(info: LocalAgentWorktreeInfo) {
  const receipt = info.agentMerge;
  if (receipt && (receipt.commit || receipt.plannedCommit || receipt.targetSource === 'explicit')) {
    const name = recordedTarget(receipt);
    return { name, ref: targetRef(name), oid: await targetHead(info.repoRoot, name) };
  }
  const { heads, preferred } = await localTargets(info.repoRoot);
  const name = receipt ? recordedTarget(receipt) : preferred;
  if (!name) throw new Error('target_required');
  const oid = heads.get(name);
  if (!oid || preferred !== name)
    throw new Error('target_changed');
  return { name, ref: targetRef(name), oid };
}
